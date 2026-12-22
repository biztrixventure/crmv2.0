// ============================================================================
// SupportReports -- the management side of the retention desk. Mounted by
// AdminPanel (superadmin / readonly admin) and ComplianceShell.
//
//   Agent Report     per-agent numbers for a date range + how calls ended.
//   Call Log         every call in the range, with the agent's own story.
//                    Click a row to open the policy (read-only).
//   Agents & Clients which clients each support agent works. An agent with no
//                    client sees nothing, so this is where a new one is set up.
//   In Progress / Follow-ups / Saved / Not Saved / Tagged Closers
//                    the agents' own lists, for every agent (DESK_TABS). They
//                    are the desk's component (SupportWorkspace fixedView),
//                    read-only -- Client Policies already is its Cancelled +
//                    Active lists.
//
// There is no approval step here any more (mig 357): a support agent's Saved
// is final and never changes the sale, so there is nothing to approve.
//
// Every column sorts on click (in the browser -- these tables are whole, not
// paged). The server decides who may assign clients (routes/support.js);
// `me.can_assign` only hides the button that would be refused anyway.
// ============================================================================
import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Download, Save } from 'lucide-react';
import client from '../../api/client';
import { peekList, getList, setListOwner } from './listCache';
import { forgetPolicy } from './policyCache';
import { useAuth } from '../../contexts/AuthContext';
import { logClientExport } from '../../utils/exportSpec';
import PolicyScreen from './PolicyScreen';
import FirstMonthly from './FirstMonthly';
import ReportFiles from './ReportFiles';
import ClientPolicies from './ClientPolicies';
import WorkLog from './WorkLog';
import SupportWorkspace from './SupportWorkspace';
import FollowUpSetup from './FollowUpSetup';
import SupportColorStyle from './supportColors';
import SupportColorsEditor from './SupportColorsEditor';
import { SortTh, PickTh, useClientSort, useColumnFilters } from './sxSort';
import ChartsButton from './SxCharts';
import { dateTime, day, etDay, caseStatus, errText, toneClass } from './supportFormat';
import './support.css';

const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const monthStartIso = () => `${todayIso().slice(0, 8)}01`;

const TABS = [
  ['report', 'Agent Report'],
  ['calls', 'Support & Retention'],
  ['worklog', 'Work Log'],
  ['client_policies', 'Client Policies'],
  ['mine', 'In Progress'],
  ['followups', 'Follow-ups'],
  ['saved', 'Saved'],
  ['lost', 'Not Saved'],
  ['tagged', 'Tagged Closers'],
  ['first_monthly', 'First Monthly'],
  ['files', 'Report Files'],
  ['agents', 'Agents & Clients'],
];

// The agents' own lists, shown here for every agent. The key IS the desk's view key.
const DESK_TABS = ['mine', 'followups', 'saved', 'lost', 'tagged'];

// CSV cell: quote, double the quotes, and defuse a leading = + - @ so a
// spreadsheet never runs an agent's typed story as a formula.
const csvCell = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};
// Every export is written to the CRM's export log first (egress governance):
// these files carry customer names and the agents' call notes. false = the
// person's daily export cap refused it.
const downloadCsv = async (name, header, rows, filters) => {
  if (!(await logClientExport('support_retention', rows.length, filters || null))) return false;
  const text = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([`﻿${text}`], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
  return true;
};

const yn = (v) => (v ? 'Yes' : 'No');
const NO_ROWS = [];
// What the Agent Report charts: one chart per measure, one bar per agent.
const AGENT_CHARTS = [['calls', 'Calls'], ['saved', 'Saved'], ['lost', 'Not saved'], ['follow_up_calls', 'Follow-up calls'], ['fm_calls', '1st-monthly calls']];
const CALL_COLS = [
  ['when', 'Date / Time (ET)'], ['agent', 'Agent'], ['customer', 'Customer'], ['client', 'Client'], ['policy', 'Policy #'],
  ['notes', 'Inquiry'], ['cancel', 'Cancel request'], ['refund', 'Refund'], ['action', 'Action taken'],
  ['escalated', 'Escalated to closer'], ['outcome', 'Outcome'], ['status', 'Case'],
];

const AGENT_COLS = [
  ['name', 'Agent', false], ['calls', 'Calls', true], ['customers', 'Customers', true], ['opened', 'Started', true],
  ['in_progress', 'In progress', true], ['saved', 'Saved', true], ['lost', 'Not saved', true],
  ['tags', 'Closers tagged', true], ['save_rate', 'Save rate', true],
  // Support & Retention sheet + First Monthly sheet (mig 359)
  ['cancel_requests', 'Cancel requests', true], ['refunds', 'Refunds', true], ['guided', 'Guided', true],
  ['fm_calls', '1st monthly calls', true], ['fm_agreed', 'Agreed to pay', true], ['fm_closed', 'Monthly status set', true],
  // Written without a retention call (mig 365)
  ['policy_updates', 'Policy updates', true], ['comments', 'Comments', true],
  // Calls the agent made to the customer (mig 366)
  ['follow_up_calls', 'Follow-up calls', true],
];

export default function SupportReports() {
  // The kept lists belong to the person signed in; another person starts with none.
  const { user } = useAuth();
  if (setListOwner(user?.id)) forgetPolicy();
  const [me, setMe] = useState(null);
  const [meError, setMeError] = useState('');
  const [tab, setTab] = useState('report');
  const [range, setRange] = useState({ from: monthStartIso(), to: todayIso() });
  const [agentFilter, setAgentFilter] = useState('');
  const [report, setReport] = useState(null);
  const [agents, setAgents] = useState([]);
  const [allClients, setAllClients] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [openSale, setOpenSale] = useState(null);
  const logKeep = useRef({});     // the Work Log's dates / search / filters, same reason
  const fmKeep = useRef({});      // First Monthly's tab / dates / search, kept while a policy is open

  useEffect(() => {
    client.get('support/me')
      .then((r) => setMe(r.data))
      .catch((e) => setMeError(errText(e, 'Could not open support reports.')));
  }, []);

  const loadReport = useCallback(async () => {
    // What was read before shows at once; it is re-read behind the screen.
    const params = { date_from: range.from, date_to: range.to, agent_id: agentFilter || undefined };
    const held = peekList('support/reports', params);
    if (held) setReport(held);
    setReport(await getList('support/reports', params));
  }, [range.from, range.to, agentFilter]);
  const loadAgents = useCallback(async () => {
    const ha = peekList('support/agents'), hc = peekList('support/clients');
    if (ha) setAgents(ha.agents || []);
    if (hc) setAllClients(hc.clients || []);
    const [a, c] = await Promise.all([getList('support/agents'), getList('support/clients')]);
    setAgents(a.agents || []);
    setAllClients(c.clients || []);
  }, []);

  const load = useCallback(async () => {
    if (!me) return;
    setLoading(true); setError('');
    try {
      if (['colors', 'setup', 'worklog', 'first_monthly', 'delinquent', 'files', 'client_policies', ...DESK_TABS].includes(tab)) return;   // colours came with /me; the others load themselves
      if (tab === 'agents') await loadAgents();
      else await loadReport();
    } catch (e) {
      setError(errText(e, 'Could not load.'));
    } finally { setLoading(false); }
  }, [me, tab, loadAgents, loadReport]);

  useEffect(() => { load(); }, [load]);
  // The agent picker on the report needs the roster even before the Agents tab is opened.
  useEffect(() => { if (me) loadAgents().catch(() => {}); }, [me, loadAgents]);

  const agentRows = useClientSort(report?.agents || [], Object.fromEntries(AGENT_COLS.map(([k]) => [k, (r) => r[k]])));
  const outcomeRows = useClientSort(report?.outcomes || [], { label: (r) => r.label, count: (r) => r.count });
  const callCols = useColumnFilters(report?.calls || NO_ROWS, {
    when: (r) => { const d = etDay(r.called_at); return [d, day(d)]; },
    agent: (r) => r.agent_name, customer: (r) => r.customer_name, client: (r) => r.client_name,
    policy: (r) => r.reference_no, notes: (r) => [r.notes ? 'yes' : '', r.notes ? 'Has a note' : 'No note'],
    cancel: (r) => yn(r.cancel_request), refund: (r) => yn(r.refund_processed),
    action: (r) => [r.action_label, r.action_label || 'None'], escalated: (r) => yn(r.escalated),
    outcome: (r) => r.outcome_label, status: (r) => caseStatus(r.case_status).label,
  });
  const callRows = useClientSort(callCols.visible, {
    when: (r) => r.called_at, agent: (r) => r.agent_name, customer: (r) => r.customer_name, client: (r) => r.client_name,
    outcome: (r) => r.outcome_label, notes: (r) => r.notes, status: (r) => caseStatus(r.case_status).label,
    policy: (r) => r.reference_no, cancel: (r) => yn(r.cancel_request), refund: (r) => yn(r.refund_processed),
    action: (r) => r.action_label, escalated: (r) => yn(r.escalated),
  });

  if (meError) return <div className="sx" style={{ minHeight: 0 }}><div className="sx-body"><div className="sx-note bad">{meError}</div></div></div>;
  if (!me) return <div className="sx" style={{ minHeight: 0 }}><div className="sx-empty">Opening support reports...</div></div>;

  const exportCsv = async (...args) => {
    const ok = await downloadCsv(...args, { date_from: range.from, date_to: range.to, agent_id: agentFilter || null });
    if (!ok) setError('You have reached your export limit for today. Ask an admin if you need more.');
  };

  // An element, not a component: defined as a component in here it would be a
  // new type every render and the date boxes would lose focus on each change.
  const rangeBar = (
    <form className="sx-searchbar" onSubmit={(e) => { e.preventDefault(); load(); }}>
      <label htmlFor="sr-from">From:</label>
      <input id="sr-from" type="date" className="sx-input" style={{ width: 150 }} value={range.from} max={range.to}
        onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
      <label htmlFor="sr-to">To:</label>
      <input id="sr-to" type="date" className="sx-input" style={{ width: 150 }} value={range.to} min={range.from}
        onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
      <label htmlFor="sr-agent">Agent:</label>
      <select id="sr-agent" className="sx-select" value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)}>
        <option value="">All support agents</option>
        {agents.map((a) => <option key={a.user_id} value={a.user_id}>{a.name}</option>)}
      </select>
      <button type="submit" className="sx-btn" disabled={loading}><RefreshCw size={14} /> Refresh</button>
    </form>
  );
  const t = report?.totals;

  return (
    <div className="sx" style={{ minHeight: 420, border: '1px solid #a0a0a0' }}>
      <SupportColorStyle colors={me.colors} />
      <div className="sx-tabstrip" role="tablist" aria-label="Support reports">
        {[...TABS, ...(me.can_setup ? [['setup', 'Follow-up Setup']] : []), ...(me.can_colors ? [['colors', 'Colours']] : [])].map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className="sx-tab"
            onClick={() => { setTab(k); setOpenSale(null); }}>
            {label}
          </button>
        ))}
      </div>

      {openSale ? (
        <PolicyScreen key={openSale} saleId={openSale} outcomes={me.outcomes} actions={me.actions} noteKinds={me.note_kinds} mode="view"
          onBack={() => setOpenSale(null)} />
      ) : (
        <>
          {error && <div className="sx-body" style={{ paddingBottom: 0 }}><div className="sx-note bad">{error}</div></div>}

          {tab === 'report' && (
            <>
              {rangeBar}
              <div className="sx-body">
                {report && (
                  <>
                    <div className="sx-stats">
                      <div className="sx-stat"><b>{t.calls}</b>Calls made</div>
                      <div className="sx-stat"><b>{t.opened}</b>Customers started</div>
                      <div className="sx-stat"><b>{t.in_progress}</b>In progress now</div>
                      <div className="sx-stat"><b>{t.saved}</b>Saved</div>
                      <div className="sx-stat"><b>{t.lost}</b>Not saved</div>
                      <div className="sx-stat"><b>{t.tags}</b>Closers tagged</div>
                      <div className="sx-stat"><b>{t.save_rate == null ? '-' : `${t.save_rate}%`}</b>Save rate</div>
                      <div className="sx-stat"><b>{t.cancel_requests}</b>Cancel requests</div>
                      <div className="sx-stat"><b>{t.refunds}</b>Refunds processed</div>
                      <div className="sx-stat"><b>{t.fm_calls}</b>First-monthly calls</div>
                      <div className="sx-stat"><b>{t.fm_agreed}</b>Agreed to pay</div>
                      <div className="sx-stat"><b>{t.fm_closed}</b>Monthly status set</div>
                      <div className="sx-stat"><b>{t.policy_updates}</b>Policy updates</div>
                      <div className="sx-stat"><b>{t.follow_up_calls || 0}</b>Follow-up calls</div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginBottom: 6 }}>
                      <ChartsButton title="Agent Report" disabled={!report.agents.length}
                        charts={AGENT_CHARTS.map(([k, label]) => ({ title: `${label} by agent`, items: report.agents.map((a) => ({ key: a.user_id || a.agent_id || a.name, label: a.name || '(no name)', count: Number(a[k]) || 0 })) }))
                          .concat([{ title: 'How calls ended', items: (report.outcomes || []).map((o) => ({ key: o.key || o.label, label: o.label, count: Number(o.count) || 0 })) }])} />
                      <button type="button" className="sx-btn" disabled={!report.agents.length}
                        onClick={() => exportCsv(`support-agents_${report.range.date_from}_${report.range.date_to}.csv`,
                          AGENT_COLS.map(([, label]) => (label === 'Save rate' ? 'Save rate %' : label)),
                          agentRows.sorted.map((a) => AGENT_COLS.map(([k]) => a[k] ?? '')))}>
                        <Download size={14} /> Export
                      </button>
                    </div>
                    <div className="sx-gridwrap">
                      <table className="sx-grid">
                        <thead><tr>
                          {AGENT_COLS.map(([k, label, isNum]) => (
                            <SortTh key={k} label={label} k={k} num={isNum} sort={agentRows.sort} onSort={agentRows.setSort} />
                          ))}
                        </tr></thead>
                        <tbody>
                          {report.agents.length === 0 && <tr><td colSpan={AGENT_COLS.length}><div className="sx-empty">No support activity in this date range.</div></td></tr>}
                          {agentRows.sorted.map((a) => (
                            <tr key={a.agent_id}>
                              {AGENT_COLS.map(([k, , isNum]) => (
                                <td key={k} className={isNum ? 'num' : 'nowrap'}>
                                  {k === 'save_rate' ? (a.save_rate == null ? '-' : `${a.save_rate}%`) : a[k]}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="sx-hint" style={{ margin: '6px 0 12px' }}>
                      Save rate = saved out of (saved + not saved) in the range. In progress = open right now. Days are US Eastern.
                    </div>
                    {report.outcomes.length > 0 && (
                      <div className="sx-gridwrap" style={{ maxWidth: 420 }}>
                        <table className="sx-grid">
                          <thead><tr>
                            <SortTh label="How calls ended" k="label" sort={outcomeRows.sort} onSort={outcomeRows.setSort} />
                            <SortTh label="Calls" k="count" num sort={outcomeRows.sort} onSort={outcomeRows.setSort} />
                          </tr></thead>
                          <tbody>{outcomeRows.sorted.map((o) => (
                            <tr key={o.key} className={toneClass(me.outcomes, o.key)}><td>{o.label}</td><td className="num">{o.count}</td></tr>
                          ))}</tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}

          {tab === 'calls' && (
            <>
              {rangeBar}
              <div className="sx-body">
                {report && (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                      <span className="sx-hint">
                        {report.calls_total.toLocaleString()} call{report.calls_total === 1 ? '' : 's'}
                        {report.calls_total > report.calls.length ? `, newest ${report.calls.length} shown` : ''}. Click a row to open the policy. Click a column name to filter or sort.
                        {callCols.active.length > 0 && <> {callRows.sorted.length} match. <button type="button" className="sx-link" onClick={callCols.clear}>Clear all filters</button></>}
                      </span>
                      <span className="sx-spacer" />
                      <ChartsButton title="Support & Retention" disabled={!callRows.sorted.length} rows={callCols.visible} cell={callCols.cell}
                        dims={[['outcome', 'Outcome'], ['agent', 'Agent'], ['client', 'Client'], ['action', 'Action taken'], ['status', 'Case'], ['cancel', 'Cancellation request'], ['escalated', 'Escalated to the closer'], ['when', 'Day']]} />
                      <button type="button" className="sx-btn" disabled={!report.calls.length}
                        onClick={() => exportCsv(`support-calls_${report.range.date_from}_${report.range.date_to}.csv`,
                          ['Date/Time (ET)', 'Agent', 'Name', 'Client', 'Policy #', 'Inquiry', 'Cancellation request', 'Refund Processed', 'Action Taken', 'Escalated to the closer', 'Outcome', 'Follow-up', 'Case'],
                          callRows.sorted.map((c) => [dateTime(c.called_at), c.agent_name, c.customer_name, c.client_name, c.reference_no, c.notes, yn(c.cancel_request), yn(c.refund_processed), c.action_label || '', yn(c.escalated), c.outcome_label, dateTime(c.follow_up_at), caseStatus(c.case_status).label]))}>
                        <Download size={14} /> Export
                      </button>
                    </div>
                    <div className="sx-gridwrap" style={{ maxHeight: '62vh' }}>
                      <table className="sx-grid">
                        <thead><tr>
                          {CALL_COLS.map(([k, label]) => (
                            <PickTh key={k} label={label} k={k} sort={callRows.sort} onSort={callRows.setSort} {...callCols.pick(k)} />
                          ))}
                        </tr></thead>
                        <tbody>
                          {callRows.sorted.length === 0 && <tr><td colSpan={12}><div className="sx-empty">{callCols.active.length ? 'No call matches the filters.' : 'No calls in this date range.'}</div></td></tr>}
                          {callRows.sorted.map((c) => {
                            const cs = caseStatus(c.case_status);
                            const tone = toneClass(me.outcomes, c.outcome);
                            return (
                              <tr key={c.id} className={`${c.sale_id ? 'pick' : ''} ${tone}`.trim()} tabIndex={c.sale_id ? 0 : undefined}
                                onClick={() => c.sale_id && setOpenSale(c.sale_id)}
                                onKeyDown={(e) => { if (c.sale_id && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpenSale(c.sale_id); } }}>
                                <td className="nowrap">{dateTime(c.called_at)}</td>
                                <td className="nowrap">{c.agent_name}</td>
                                <td className="nowrap">{c.customer_name}</td>
                                <td className="nowrap">{c.client_name}</td>
                                <td className="nowrap">{c.reference_no}</td>
                                <td className="story">{c.notes}</td>
                                <td className="nowrap">{yn(c.cancel_request)}</td>
                                <td className="nowrap">{yn(c.refund_processed)}</td>
                                <td className="nowrap">{c.action_label}</td>
                                <td className="nowrap">{yn(c.escalated)}</td>
                                <td className="nowrap">{c.outcome_label}</td>
                                <td className="nowrap">{cs.label && <span className={`sx-pill ${cs.pill}`}>{cs.label}</span>}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>
            </>
          )}

          {tab === 'client_policies' && <ClientPolicies me={me} onOpenSale={setOpenSale} />}

          {DESK_TABS.includes(tab) && <SupportWorkspace key={tab} fixedView={tab} me={me} />}

          {tab === 'first_monthly' && (
            <FirstMonthly me={me} canWork={false} keep={fmKeep.current} onOpenSale={setOpenSale} onExport={exportCsv} />
          )}

          {tab === 'worklog' && <WorkLog everyone keep={logKeep.current} onOpenSale={setOpenSale} onExport={exportCsv} />}


          {tab === 'setup' && me.can_setup && (
            <FollowUpSetup me={me}
              onSaved={(follow_ups) => setMe((m) => ({ ...m, first_monthly: { ...m.first_monthly, follow_ups } }))} />
          )}

          {tab === 'files' && <ReportFiles canUpload={!!me.can_upload} />}

          {tab === 'colors' && me.can_colors && (
            <SupportColorsEditor me={me} onSaved={(colors) => setMe((m) => ({ ...m, colors }))} />
          )}

          {tab === 'agents' && (
            <div className="sx-body">
              <div className="sx-hint" style={{ marginBottom: 8 }}>
                A support agent only sees the policies of the clients ticked here. Create the agent first in User Management with the <b>Support Agent</b> role, then tick their clients.
              </div>
              {!loading && agents.length === 0 && (
                <div className="sx-empty">No support agents yet. Create a user with the Support Agent role and they will appear here.</div>
              )}
              {agents.map((a) => (
                <AgentClients key={a.user_id} agent={a} allClients={allClients} canEdit={me.can_assign} onSaved={loadAgents} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function AgentClients({ agent, allClients, canEdit, onSaved }) {
  const [picked, setPicked] = useState(() => new Set(agent.clients));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  useEffect(() => { setPicked(new Set(agent.clients)); }, [agent.clients]);

  const dirty = picked.size !== agent.clients.length || agent.clients.some((c) => !picked.has(c));
  const toggle = (c) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(c)) next.delete(c); else next.add(c);
    return next;
  });
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await client.put(`support/agents/${agent.user_id}/clients`, { clients: [...picked] });
      setMsg({ ok: true, text: 'Saved.' });
      await onSaved();
    } catch (e) {
      setMsg({ ok: false, text: errText(e, 'Could not save.') });
    } finally { setBusy(false); }
  };

  return (
    <fieldset className="sx-group" style={{ marginBottom: 10 }}>
      <legend>{agent.name}{agent.company ? ` - ${agent.company}` : ''}</legend>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 18px', padding: '4px 0 8px' }}>
        {allClients.map((c) => (
          <label key={c} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 150 }}>
            <input type="checkbox" checked={picked.has(c)} disabled={!canEdit || busy} onChange={() => toggle(c)} />
            {c}
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        {canEdit && (
          <button type="button" className="sx-btn" onClick={save} disabled={!dirty || busy}>
            <Save size={14} /> {busy ? 'Saving...' : 'Save clients'}
          </button>
        )}
        <span className="sx-hint">{picked.size === 0 ? 'No clients: this agent sees nothing.' : `${picked.size} client${picked.size === 1 ? '' : 's'}`}</span>
        {msg && <span role="status" style={{ color: msg.ok ? '#1a6b1a' : '#b03a3a' }}>{msg.text}</span>}
      </div>
    </fieldset>
  );
}
