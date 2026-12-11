import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Users, Plus, Pencil, Trash2, Save, X, Crown, UserPlus, BarChart3, Target,
  RefreshCw, TrendingUp, Phone, DollarSign,
} from 'lucide-react';
import client from '../../../api/client';
import { useAuth } from '../../../contexts/AuthContext';
import TeamAnalytics from './TeamAnalytics';
import QuotaPanel from '../../Teams/QuotaPanel';
import ThemedSelect from '../../UI/Select';
import ThemedDate from '../../UI/ThemedDate';
import { Panel, SectionHeader, Loading, EmptyState, Field, accent } from '../../UI/kit';

// ── Team structure + reporting ──────────────────────────────────────────────
// Additive org layer: create teams per company, assign members, set goals, and
// view live team progress.
//
// TWO MODES, because this is now also a TEAM LEAD's surface.
//
// Managers (superadmin / company_admin / operations_manager) get the whole
// company: create, delete, re-parent, appoint leads.
//
// A team LEAD gets only the team they lead. That mode exists because deleting
// MyTeam.jsx -- the right call, it duplicated this panel -- took away the only
// UI a lead had, while the server went on granting them the rights:
// PUT /teams/:id accepts a lead's edit when `lead_can_edit` is set, and
// POST/DELETE /teams/:id/members accept a lead unconditionally. All six active
// teams in production have a lead AND lead_can_edit=true, so six people held
// rights they could no longer exercise anywhere.
//
// The server is the boundary, not this file: lead_user_id, parent_team_id,
// is_active and lead_can_edit are all written inside `if (canManage)` in
// routes/teams.js, so a lead cannot appoint themselves or widen their own
// grant. Lead mode hides those controls so the form never offers something the
// API would silently drop.

const TEAM_TYPES = [
  { k: 'general',  label: 'General' },
  { k: 'fronter',  label: 'Fronter team' },
  { k: 'closer',   label: 'Closer team' },
  { k: 'mixed',    label: 'Mixed' },
];
const TYPE_COLOR = { fronter: '#2563eb', closer: '#16a34a', mixed: '#9333ea', general: '#6b7280' };
const box = { backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' };

export default function TeamManager() {
  const { user } = useAuth();
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState('');
  const [teams, setTeams] = useState([]);
  const [members, setMembers] = useState([]);   // company roster
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [editTeam, setEditTeam] = useState(null);   // team obj or {} for new
  const [reportTeam, setReportTeam] = useState(null);

  useEffect(() => {
    client.get('companies').then(r => {
      const cos = (Array.isArray(r.data) ? r.data : r.data?.companies || []).map(c => ({ id: c.id, name: c.name })).filter(c => c.id);
      setCompanies(cos);
      setCompanyId(prev => prev || user?.company_id || cos[0]?.id || '');
    }).catch(() => setCompanies([]));
  }, [user?.company_id]);

  const load = useCallback(async () => {
    if (!companyId) return;
    setLoading(true); setErr('');
    try {
      const [t, m] = await Promise.all([
        client.get('teams', { params: { company_id: companyId } }),
        client.get('teams/company-members', { params: { company_id: companyId } }),
      ]);
      setTeams(t.data.teams || []);
      setMembers(m.data.members || []);
    } catch (e) { setErr(e.response?.data?.error || 'Failed to load teams'); }
    finally { setLoading(false); }
  }, [companyId]);
  useEffect(() => { load(); }, [load]);

  const unassigned = useMemo(() => members.filter(m => !m.team_id), [members]);

  // Mirrors MANAGER_LEVELS in routes/teams.js -- the roles canManageCompany()
  // accepts. Anyone else reaching this panel is here as a team lead.
  const canManageTeams = ['superadmin', 'company_admin', 'operations_manager'].includes(user?.role);
  const ledTeamIds = useMemo(
    () => new Set(teams.filter(t => t.lead_user_id === user?.id).map(t => t.id)),
    [teams, user?.id],
  );
  // A readonly admin sees what a superadmin sees -- the whole tree and the
  // company picker -- with no editing (canManageTeams stays false for them).
  // They lead no team, so lead mode drew them an empty panel.
  const leadMode = !canManageTeams && user?.role !== 'readonly_admin';
  // A lead may edit their own team only where the manager granted it. Computed
  // per team, not per user: one person can lead two teams with different grants.
  const mayEdit = (t) => canManageTeams || (ledTeamIds.has(t.id) && t.lead_can_edit);

  const childrenOf = (id) => teams.filter(t => t.parent_team_id === id);
  // In lead mode the tree starts at the team they lead, not at the company's
  // top level -- otherwise the lead of a NESTED team would see nothing, their
  // team not being a root.
  const roots = leadMode
    ? teams.filter(t => ledTeamIds.has(t.id))
    : teams.filter(t => !t.parent_team_id);

  const saveTeam = async (form) => {
    try {
      if (form.id) await client.put(`teams/${form.id}`, form);
      else await client.post('teams', { ...form, company_id: companyId });
      setEditTeam(null); load();
    } catch (e) { setErr(e.response?.data?.error || 'Save failed'); }
  };
  const delTeam = async (t) => {
    if (!window.confirm(`Delete team "${t.name}"? Members become unassigned.`)) return;
    try { await client.delete(`teams/${t.id}`); load(); } catch (e) { setErr(e.response?.data?.error || 'Delete failed'); }
  };
  const addMember = async (teamId, userId) => { try { await client.post(`teams/${teamId}/members`, { user_id: userId }); load(); } catch (e) { setErr(e.response?.data?.error || 'Add failed'); } };
  const removeMember = async (teamId, userId) => { try { await client.delete(`teams/${teamId}/members/${userId}`); load(); } catch (e) { setErr(e.response?.data?.error || 'Remove failed'); } };

  const TeamCard = ({ t, depth = 0 }) => (
    <div style={{ marginLeft: depth * 20 }}>
      <div className="rounded-2xl p-4 mb-2" style={{
        ...box,
        borderLeft: `4px solid ${t.color || TYPE_COLOR[t.team_type] || '#6b7280'}`,
        // The card whose analytics are on screen is marked, so on a long list it
        // is obvious which team the report above belongs to.
        ...(reportTeam?.id === t.id
          ? { boxShadow: `0 0 0 2px ${accent('primary').fg}`, background: accent('primary').soft }
          : null),
      }}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Users size={16} style={{ color: t.color || TYPE_COLOR[t.team_type] }} />
              <span className="font-bold text-sm" style={{ color: 'var(--color-text)' }}>{t.name}</span>
              <span className="text-[11px] sm:text-[10px] uppercase font-bold px-1.5 py-0.5 rounded" style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)' }}>{t.team_type}</span>
              <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>{t.member_count} member{t.member_count === 1 ? '' : 's'}</span>
            </div>
            {t.lead_name && <p className="text-[11px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--color-text-secondary)' }}><Crown size={11} style={{ color: '#d97706' }} /> Lead: {t.lead_name}</p>}
            {(t.goal_monthly_sales || t.goal_monthly_transfers) && (
              <p className="text-[11px] mt-0.5 flex items-center gap-1" style={{ color: 'var(--color-text-tertiary)' }}><Target size={11} /> Goal: {t.goal_monthly_sales ? `${t.goal_monthly_sales} sales` : ''}{t.goal_monthly_sales && t.goal_monthly_transfers ? ' · ' : ''}{t.goal_monthly_transfers ? `${t.goal_monthly_transfers} transfers` : ''}/mo</p>
            )}
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            {/* Toggle, not open: the report is on the page now, so tapping the
                same team again closes it instead of doing nothing. */}
            <button onClick={() => setReportTeam(cur => (cur?.id === t.id ? null : t))}
              title={reportTeam?.id === t.id ? 'Hide analytics' : 'Team analytics'}
              className="p-1.5 rounded-lg"
              style={reportTeam?.id === t.id
                ? { border: '1px solid transparent', background: accent('primary').fg, color: '#fff' }
                : { border: '1px solid var(--color-border)', color: 'var(--color-primary-600)' }}><BarChart3 size={14} /></button>
            {mayEdit(t) && (
              <button onClick={() => setEditTeam(t)} title="Edit" className="p-1.5 rounded-lg" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}><Pencil size={14} /></button>
            )}
            {/* Deleting a team is structural -- manager only, and the server
                refuses it for a lead in any case. */}
            {canManageTeams && (
              <button onClick={() => delTeam(t)} title="Delete" className="p-1.5 rounded-lg" style={{ border: '1px solid var(--color-border)', color: '#ef4444' }}><Trash2 size={14} /></button>
            )}
          </div>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(t.members || []).map(m => (
            <span key={m.user_id} className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-lg" style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text)' }}>
              {m.role_in_team === 'lead' && <Crown size={10} style={{ color: '#d97706' }} />}{m.name}
              <button onClick={() => removeMember(t.id, m.user_id)} className="hover:opacity-60"><X size={11} /></button>
            </span>
          ))}
          <AddMemberInline unassigned={unassigned} onAdd={(uid) => addMember(t.id, uid)} />
        </div>
      </div>
      {childrenOf(t.id).map(c => <TeamCard key={c.id} t={c} depth={depth + 1} />)}
    </div>
  );

  return (
    <div className="space-y-4 animate-fade-in w-full">
      <SectionHeader
        level="page"
        icon={Users}
        title={leadMode ? 'My Team' : 'Teams'}
        subtitle={leadMode
          ? 'Your team: members, goals and live progress.'
          : 'Org structure, members, goals and live progress — per company.'}
        actions={
          <>
            {/* A lead has one company and one team; a company switcher would
                only offer them rows they cannot act on. */}
            {!leadMode && companies.length > 1 && (
              <ThemedSelect value={companyId} onChange={e => setCompanyId(e.target.value)} className="input min-w-[200px]">
                {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </ThemedSelect>
            )}
            <button onClick={load} title="Refresh" className="p-2 rounded-lg"
              style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}><RefreshCw size={15} /></button>
            {canManageTeams && (
              <button onClick={() => setEditTeam({})} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold text-white"
                style={{ background: 'var(--color-primary-600)' }}><Plus size={14} /> New team</button>
            )}
          </>
        }
      />

      {err && <div className="rounded-xl p-3 text-xs" style={{ backgroundColor: 'var(--color-error-50)', color: 'var(--color-error-700)', border: '1px solid var(--color-error-200)' }}>{err}</div>}

      {/* Analytics open INLINE, on this page, not in a dialog. A modal capped the
          charts at its own width, forced a scroll inside a scroll on a phone, and
          hid the team list you need in order to compare teams. Inline lets the
          report use the full column and keeps the roster visible underneath. */}
      {reportTeam && (
        <TeamReport
          team={reportTeam}
          teams={teams}
          onPick={(t) => setReportTeam(t)}
          onClose={() => setReportTeam(null)}
        />
      )}

      {loading ? <Loading variant="cards" cards={3} label="Loading teams…" /> : (
        <>
          {roots.length === 0 ? (
            <EmptyState icon={Users}
              title={leadMode ? 'You do not lead a team yet' : 'No teams yet for this company'}
              hint={leadMode
                ? 'A company manager appoints team leads. Ask them to point a team at you.'
                : 'Click New team to start.'} />
          ) : roots.map(t => <TeamCard key={t.id} t={t} />)}

          {/* Unassigned is a company-wide roster view. A lead still needs it --
              it is what AddMemberInline draws from -- so it stays in both modes,
              and the server does allow a lead to add to their own team. */}
          <div className="rounded-2xl p-4" style={box}>
            <p className="text-[11px] font-bold uppercase tracking-widest mb-2" style={{ color: 'var(--color-text-tertiary)' }}>Unassigned ({unassigned.length})</p>
            {unassigned.length === 0 ? <p className="text-xs italic" style={{ color: 'var(--color-text-tertiary)' }}>Everyone in this company is on a team.</p> : (
              <div className="flex flex-wrap gap-1.5">
                {unassigned.map(m => (
                  <span key={m.user_id} className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded-lg" style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)' }}>
                    {m.name}<span className="opacity-60">· {(m.role || '').replace(/_/g, ' ')}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {editTeam && <TeamModal team={editTeam} teams={teams} members={members} canManageTeams={canManageTeams} onSave={saveTeam} onClose={() => setEditTeam(null)} />}
    </div>
  );
}

function AddMemberInline({ unassigned, onAdd }) {
  const [open, setOpen] = useState(false);
  if (!unassigned.length) return null;
  return (
    <span className="relative">
      <button onClick={() => setOpen(o => !o)} className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-lg border" style={{ borderColor: 'var(--color-border)', color: 'var(--color-primary-600)' }}><UserPlus size={11} /> Add</button>
      {open && (
        <div className="absolute z-30 mt-1 left-0 w-56 max-h-52 overflow-auto rounded-xl py-1" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-lg,0 8px 24px rgba(0,0,0,.15))' }}>
          {unassigned.map(m => (
            <button key={m.user_id} onClick={() => { onAdd(m.user_id); setOpen(false); }} className="w-full text-left px-3 py-1.5 text-xs hover:bg-bg-secondary">
              {m.name} <span className="opacity-60">· {(m.role || '').replace(/_/g, ' ')}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

function TeamModal({ team, teams, members, canManageTeams = true, onSave, onClose }) {
  const [f, setF] = useState({
    id: team.id, name: team.name || '', description: team.description || '', team_type: team.team_type || 'general',
    lead_user_id: team.lead_user_id || '', parent_team_id: team.parent_team_id || '',
    goal_monthly_sales: team.goal_monthly_sales ?? '', goal_monthly_transfers: team.goal_monthly_transfers ?? '', color: team.color || '',
    lead_can_edit: !!team.lead_can_edit,
  });
  const set = (k, v) => setF(s => ({ ...s, [k]: v }));
  const inp = { backgroundColor: 'var(--color-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text)', borderRadius: 8, padding: '6px 10px', fontSize: 13, width: '100%' };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="rounded-2xl p-5 w-full max-w-md space-y-3" style={{ backgroundColor: 'var(--color-surface)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between"><h3 className="font-bold" style={{ color: 'var(--color-text)' }}>{f.id ? 'Edit team' : 'New team'}</h3><button onClick={onClose}><X size={18} /></button></div>
        <Field label="Name"><input value={f.name} onChange={e => set('name', e.target.value)} style={inp} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Type"><ThemedSelect value={f.team_type} onChange={e => set('team_type', e.target.value)} className="w-full">{TEAM_TYPES.map(t => <option key={t.k} value={t.k}>{t.label}</option>)}</ThemedSelect></Field>
          <Field label="Color"><input type="color" value={f.color || TYPE_COLOR[f.team_type]} onChange={e => set('color', e.target.value)} style={{ ...inp, padding: 2, height: 34 }} /></Field>
        </div>
        {/* Lead, parent and the lead_can_edit grant are structural: PUT
            /teams/:id writes them only inside `if (canManage)`. Offering them
            to a lead would promise edits the API drops without complaint. */}
        {canManageTeams && (
          <>
            <Field label="Team lead"><ThemedSelect value={f.lead_user_id} onChange={e => set('lead_user_id', e.target.value)} className="w-full" placeholder="— none —"><option value="">— none —</option>{members.map(m => <option key={m.user_id} value={m.user_id}>{m.name} ({(m.role || '').replace(/_/g, ' ')})</option>)}</ThemedSelect></Field>
            <Field label="Parent team (nesting)"><ThemedSelect value={f.parent_team_id} onChange={e => set('parent_team_id', e.target.value)} className="w-full" placeholder="— top level —"><option value="">— top level —</option>{teams.filter(t => t.id !== f.id).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</ThemedSelect></Field>
          </>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Field label="Monthly sales goal"><input type="number" min="0" value={f.goal_monthly_sales} onChange={e => set('goal_monthly_sales', e.target.value)} placeholder="—" style={inp} /></Field>
          <Field label="Monthly transfers goal"><input type="number" min="0" value={f.goal_monthly_transfers} onChange={e => set('goal_monthly_transfers', e.target.value)} placeholder="—" style={inp} /></Field>
        </div>
        {canManageTeams && (
          <label className="flex items-start gap-2 text-xs cursor-pointer pt-1" style={{ color: 'var(--color-text-secondary)' }}>
            <input type="checkbox" className="mt-0.5" checked={!!f.lead_can_edit} onChange={e => set('lead_can_edit', e.target.checked)} />
            <span>Let the <b>team lead</b> edit this team (name, color, goals). Off = only company managers can edit it.</span>
          </label>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="px-3 py-2 rounded-lg text-sm font-semibold border" style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>Cancel</button>
          <button onClick={() => f.name && onSave(f)} disabled={!f.name} className="px-3 py-2 rounded-lg text-sm font-bold text-white inline-flex items-center gap-1.5 disabled:opacity-40" style={{ background: 'var(--gradient-sidebar)' }}><Save size={13} /> Save</button>
        </div>
      </div>
    </div>
  );
}

function TeamReport({ team, teams, onPick, onClose }) {
  const boxRef = useRef(null);
  const [rep, setRep] = useState(null);
  const [qErr, setQErr] = useState('');            // quota panel errors (its own window, own failures)
  const [range, setRange] = useState(30);          // 7 | 30 | 90 | 'custom'
  const [cFrom, setCFrom] = useState('');
  const [cTo, setCTo] = useState('');
  useEffect(() => {
    let from, to;
    if (range === 'custom') {
      if (!cFrom || !cTo) return;                  // wait for both dates (single day = same date twice)
      from = cFrom; to = cTo;
    } else {
      to = new Date().toISOString().slice(0, 10);
      from = new Date(Date.now() - range * 864e5).toISOString().slice(0, 10);
    }
    setRep(null);
    client.get(`teams/${team.id}/report`, { params: { from, to } }).then(r => setRep(r.data)).catch(() => setRep({ error: true }));
  }, [team.id, range, cFrom, cTo]);
  // Bring the panel into view when it opens or the team changes — on a phone it
  // renders above the fold of a long list and would otherwise be missed.
  useEffect(() => { boxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [team.id]);

  // The ref lives on a plain wrapper, not on Panel: Panel is not a forwardRef
  // component, so a ref handed to it would silently never attach and the scroll
  // above would quietly do nothing.
  return (
    <div ref={boxRef} style={{ scrollMarginTop: 12 }}>
    <Panel className="space-y-4">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="min-w-0">
          <h3 className="m-0 font-bold flex items-center gap-2 text-sm sm:text-base" style={{ color: 'var(--color-text)' }}>
            <BarChart3 size={16} className="flex-shrink-0" /> <span className="truncate">{team.name}</span>
            <span className="hidden sm:inline" style={{ color: 'var(--color-text-tertiary)' }}>— analytics</span>
          </h3>
        </div>
        {/* Everything wraps: at 390 the switcher, the range and the close button
            stack instead of overflowing the panel. */}
        <div className="flex items-center gap-2 flex-wrap justify-end">
          {/* Switch team without leaving the report. A superadmin comparing four
              teams was previously closing and reopening a dialog each time. */}
          {(teams || []).length > 1 && (
            <ThemedSelect value={team.id} onChange={e => onPick?.((teams || []).find(t => t.id === e.target.value))}
              variant="pill" style={{ fontSize: 12, minWidth: 150 }} title="Switch team">
              {(teams || []).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </ThemedSelect>
          )}
          <ThemedSelect value={range} onChange={e => setRange(e.target.value === 'custom' ? 'custom' : +e.target.value)} variant="pill" style={{ fontSize: 12 }}>
            <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option>
            <option value="custom">Custom / single day…</option>
          </ThemedSelect>
          {range === 'custom' && (
            <>
              <ThemedDate value={cFrom} max={cTo || undefined} onChange={e => setCFrom(e.target.value)} title="From (same date twice = one day)" placeholder="From" style={{ fontSize: 12, minWidth: 130 }} />
              <ThemedDate value={cTo} min={cFrom || undefined} onChange={e => setCTo(e.target.value)} title="To" placeholder="To" style={{ fontSize: 12, minWidth: 130 }} />
            </>
          )}
          <button onClick={onClose} title="Close analytics" className="p-1.5 rounded-lg"
            style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}><X size={15} /></button>
        </div>
      </div>

      {qErr && <div className="rounded-xl p-3 text-xs" style={{ backgroundColor: accent('danger').soft, color: accent('danger').fg }}>{qErr}</div>}

      {/* Quotas sit ABOVE the analytics: the target is the question the report
          answers, so reading "1,500 by the 31st" first makes the numbers below
          it mean something. Independent of the date filter — a quota owns its
          own window. */}
      <QuotaPanel teamId={team.id} onError={setQErr} compact />

      {!rep ? <Loading variant="rows" rows={5} label="Loading report…" />
        : rep.error ? <p className="text-sm text-center py-6 m-0" style={{ color: accent('danger').fg }}>Failed to load report.</p>
        : <TeamAnalytics report={rep} team={rep.team || team} />}
    </Panel>
    </div>
  );
}

// (the local Field helper is gone — kit/Field is the same label+control wrapper)

// Small dependency-free daily trend: grouped bars (transfers = blue, sales =
// green) per day over the selected range. Shows how the team is working over time.
export function TrendChart({ data }) {
  const rows = Array.isArray(data) ? data : [];
  if (!rows.length) return <p className="text-[11px] italic" style={{ color: 'var(--color-text-tertiary)' }}>No activity in this range to chart.</p>;
  const max = Math.max(1, ...rows.map(r => Math.max(r.transfers || 0, r.sales || 0)));
  const W = Math.max(rows.length * 16, 200), H = 90, pad = 4;
  const bw = (W - pad * 2) / rows.length;   // per-day slot
  const y = (v) => H - pad - (v / max) * (H - pad * 2);
  return (
    <div className="rounded-xl p-3" style={box}>
      <div className="flex items-center justify-between mb-1">
        <p className="text-[11px] font-bold uppercase tracking-widest" style={{ color: 'var(--color-text-tertiary)' }}>Daily trend</p>
        <div className="flex items-center gap-3 text-[11px] sm:text-[10px]" style={{ color: 'var(--color-text-secondary)' }}>
          <span className="inline-flex items-center gap-1"><span style={{ width: 8, height: 8, background: '#2563eb', display: 'inline-block', borderRadius: 2 }} /> Transfers</span>
          <span className="inline-flex items-center gap-1"><span style={{ width: 8, height: 8, background: '#16a34a', display: 'inline-block', borderRadius: 2 }} /> Sales</span>
        </div>
      </div>
      <div className="overflow-x-auto">
        <svg width={W} height={H} style={{ display: 'block' }}>
          {rows.map((r, i) => {
            const x = pad + i * bw;
            const w = Math.max(2, bw / 2 - 1);
            return (
              <g key={r.date}>
                <rect x={x} y={y(r.transfers || 0)} width={w} height={H - pad - y(r.transfers || 0)} fill="#2563eb" rx="1">
                  <title>{`${r.date}: ${r.transfers || 0} transfers`}</title>
                </rect>
                <rect x={x + w + 1} y={y(r.sales || 0)} width={w} height={H - pad - y(r.sales || 0)} fill="#16a34a" rx="1">
                  <title>{`${r.date}: ${r.sales || 0} sales`}</title>
                </rect>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
