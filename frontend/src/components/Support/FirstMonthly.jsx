// ============================================================================
// FirstMonthly -- the "First Monthly call" sheet, kept by the CRM (mig 359).
//
// A new policy's first monthly payment is where most customers drop. Support
// calls each one a few times before it and then records what happened to the
// payment. HOW MANY follow-ups there are is the support admin's setting
// (Support Reports -> Follow-up Setup, mig 365); the columns here come from the
// server's answer, never from a list in this file.
//
// Tabs: Due today (a call or the status is owed TODAY -- the server decides,
// utils/firstMonthly.js stepStates) and Approved / Declined / Other / All by
// the 1st Monthly Status. A declined status on an ACTIVE policy is a customer
// to call: it is on Declined. Once the policy is CANCELLED it leaves Declined
// (nobody should call about it) and is listed on the Delinquent tab instead.
//
// The 1st Monthly Status box prints the day the status was last set or changed
// under the status itself.
//
// The date filter (one calendar, SxDateRange) bounds the POLICY date. With no
// dates picked ("All dates") every first-monthly policy is listed; only "Due
// today" keeps the working window (first monthlies a week ago to a week ahead).
//
// EVERY column header filters: clicking it lists the values in that column on
// the open tab, and picking one keeps only those policies (several columns can
// be filtered at once). It filters what is already loaded -- the server has
// sent the whole tab -- so the counts on the tab buttons do not move.
//
// "Follow-up calls" counts the calls an agent MADE to the customer and logged
// with the Follow-up call button (mig 366). They are not retention calls: no
// case is opened. The same lines show in the policy History.
//
// An agent can also move a policy's 1st monthly date from here: that changes
// the sale itself (see MonthlyDateDialog).
//
// The filters live in `keep` (an object the parent holds), because this
// component is unmounted while a policy is open: coming back to the list must
// find the tab, dates and search as they were left.
//
// One component, two homes: the agent's desk (canWork) and Support Reports
// (read-only, with Export).
// ============================================================================
import { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { useRowWindow } from './useRowWindow';
import { warm } from './policyCache';
import { peekList, getList } from './listCache';
import { RefreshCw, Search, Download, PhoneCall, PhoneOutgoing, MessageSquarePlus, FilePen } from 'lucide-react';
import client from '../../api/client';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import StepDialog from './StepDialog';
import NoteDialog from './NoteDialog';
import MonthlyDateDialog from './MonthlyDateDialog';
import SxDateRange from './SxDateRange';
import { PickTh, useClientSort, useColumnFilters } from './sxSort';
import ChartsButton from './SxCharts';
import { day, dateTime, dayOfStamp, saleStatus, errText } from './supportFormat';
import { fmTone } from './fmTone';
import { todayET } from '../../utils/timezone';
import Delinquent from './Delinquent';

// The STATUS tabs -- Approved, Declined, Other, Cancelled / closed, No status
// yet -- hold every policy exactly once, so their counts add up to All. "Due
// today" and "Charged by support" are views ACROSS them (a policy there is
// also on its status tab), and Charged by support is last in the strip.
const VIEWS = [['due', 'Due today'], ['approved', 'Approved'], ['declined', 'Declined'], ['other', 'Other'],
  ['closed', 'Cancelled / closed'], ['none', 'No status yet'], ['all', 'All']];
const LAST_VIEWS = [['charged', 'Charged by support']];
// The one status tab a policy is on. A row with no tab of its own (`group`
// null) either has no 1st Monthly Status yet, or has one that is off the call
// lists: the status "Cancelled", a retired status, or a decline on a
// cancelled policy.
const statusTab = (r) => r.group || (r.steps?.final?.result ? 'closed' : 'none');
const EMPTY = {
  due: 'Nothing is due today. Open "All" to see every policy in the list.',
  approved: 'No first monthly here is approved yet.',
  declined: 'No first monthly here is declined.',
  other: 'No first monthly here has the status "Other".',
  closed: 'No policy here has the status "Cancelled" or a retired status, and no cancelled policy here has a declined payment.',
  none: 'Every policy here has a 1st Monthly Status.',
  charged: 'No payment here is marked as charged by support. Tick the "Charged by support" box on a policy and it appears here.',
  all: 'No policies in this date range.',
};
const DELINQUENT = 'delinquent';
const LIVE_TYPES = ['support_first_monthly_due'];
const NO_ROWS = [];

// What a cell says for a step that has NOT been logged.
const WAITING = {
  na: 'N/A',
  upcoming: (s) => (s.due ? `from ${day(s.due)}` : ''),
  due: 'Due now',
  missed: 'Missed',
};
// A policy whose status nobody has set yet still needs a line in the filter.
const statusCell = (r) => (r.steps.final?.state === 'done' && r.steps.final.result
  ? [r.steps.final.result, r.steps.final.result_label || r.steps.final.result]
  : ['', 'No status yet']);
const cellText = (s) => {
  if (s.state === 'done') return s.result_label || 'Done';
  const w = WAITING[s.state];
  return typeof w === 'function' ? w(s) : (w || '');
};

// Days between the POLICY date (the sale date) and what happened to the payment.
//   approved: the day the status became Approved minus the policy date
//             (how long after the sale the payment was charged);
//   declined: today minus the policy date (how long the policy has gone unpaid).
// "Cancelled" and "Other" say nothing about a charge, so they count nothing.
const NO_DAYS = ['refund_request', 'other'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayGap = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
const FM_URL = 'support/first-monthly';
// A bare YYYY-MM-DD moved by whole days (UTC maths on a date, no clock).
const shiftDay = (d, n) => (ISO_DAY.test(d || '') ? new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10) : '');
const plural = (n) => `${n} day${n === 1 ? '' : 's'}`;
const daysInfo = (r, today) => {
  const s = r.steps?.final;
  const from = String(r.sale_date || '').slice(0, 10);          // the policy date
  if (!s || s.state !== 'done' || !ISO_DAY.test(from) || NO_DAYS.includes(s.result)) return null;
  const tone = fmTone(s.result);
  if (tone === 'fm-paid') {
    const on = etDay(s.done_at);
    if (!on) return null;
    const n = Math.max(0, dayGap(on, from));
    return { n, tone, text: n > 0 ? `Charged after ${plural(n)}` : 'Charged on the policy date' };
  }
  if (tone === 'fm-declined') {
    const n = Math.max(0, dayGap(today, from));
    return { n, tone, text: n > 0 ? `Unpaid for ${plural(n)}` : 'Declined on the policy date' };
  }
  return null;
};

// A timestamp's day in US Eastern, as YYYY-MM-DD (what the date filter compares).
const etDay = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '';
};

// Delinquent is a view of First Monthly (it IS the declined first monthlies of
// cancelled policies), so it sits in the same strip instead of being a tab of
// its own. It keeps its own component and its own endpoint; this wrapper only
// decides which of the two is on screen, and holds the tab so both can show it.
export default function FirstMonthly(props) {
  const { keep } = props;
  const [view, setView] = useState((keep && keep.view) || 'due');
  if (keep) keep.view = view;
  if (view !== DELINQUENT) return <FirstMonthlyList {...props} view={view} setView={setView} />;
  return (
    <>
      <div className="sx-searchbar">
        {VIEWS.map(([k, label]) => (
          <button key={k} type="button" className="sx-btn" aria-pressed={false} onClick={() => setView(k)}>
            {k === 'due' && <PhoneCall size={14} />} {label}
          </button>
        ))}
        <button type="button" className="sx-btn sx-btn-go" aria-pressed>Delinquent</button>
        {LAST_VIEWS.map(([k, label]) => (
          <button key={k} type="button" className="sx-btn" aria-pressed={false} onClick={() => setView(k)}>{label}</button>
        ))}
      </div>
      <Delinquent me={props.me} canWork={props.canWork} onOpenSale={props.onOpenSale} onExport={props.onExport} />
    </>
  );
}

function FirstMonthlyList({ me, canWork = false, onOpenSale, onExport, keep, view, setView }) {
  const kept = keep || {};
  const [range, setRange] = useState(kept.range || { from: '', to: '' });   // '' = no policy-date filter
  // The day the 1st Monthly Status was last changed. Filters the loaded tab.
  const [statusRange, setStatusRange] = useState(kept.statusRange || { from: '', to: '' });
  const [searchInput, setSearchInput] = useState(kept.search || '');
  const [search, setSearch] = useState(kept.search || '');
  // ONE read feeds every tab: the server sends the whole list and each row
  // says which tabs it is on, so changing tab asks nothing. What was read
  // before shows at once (listCache) and is re-read behind the screen.
  const params = useMemo(() => ({ view: 'all', date_from: range.from || undefined, date_to: range.to || undefined, search: search || undefined }),
    [range.from, range.to, search]);
  const [data, setData] = useState(() => peekList(FM_URL, params) || null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState(null);                        // the step being logged
  const [noteFor, setNoteFor] = useState(null);                  // { saleId, customer, kind }
  const [dateFor, setDateFor] = useState(null);                  // the policy whose 1st monthly date is being moved
  const reqId = useRef(0);

  // Written during render, not in an effect: an effect's write can be lost when
  // the parent unmounts this list in the same commit that opens a policy.
  if (keep) { keep.view = view; keep.range = range; keep.search = search; keep.statusRange = statusRange; }

  const fmCfg = me.first_monthly || { follow_ups: [], results: [], statuses: [] };
  const followUps = data?.follow_ups || fmCfg.follow_ups || [];
  const stepKeys = [...followUps.map((f) => f.step), 'final'];
  const stepLabel = (k) => (k === 'final' ? '1st Monthly Status' : (followUps.find((f) => f.step === k)?.label || k));

  const load = useCallback(async () => {
    const id = ++reqId.current;
    const held = peekList(FM_URL, params);
    if (held) setData(held);
    setLoading(true); setError('');
    try {
      const d = await getList(FM_URL, params);
      if (id === reqId.current) setData(d);
    } catch (e) {
      if (id === reqId.current) { if (!held) setData(null); setError(errText(e, 'Could not load the first-monthly list.')); }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, [params]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(LIVE_TYPES, load, { enabled: !edit && !noteFor && !dateFor });

  // A row answers for the follow-ups the SERVER listed; a step it did not send
  // (the setting changed between two loads) reads as an empty cell.
  const stepOf = (r, k) => r.steps[k] || { state: 'na' };

  // One filter per column, all from the same loaded list, so the lists offered
  // and the rows left always agree.
  // Status date: a policy with no status yet has no such day, so it drops out.
  const byStatusDay = !!(statusRange.from || statusRange.to);
  const onTab = useMemo(() => {
    const all = data?.policies || NO_ROWS;
    if (view === 'all') return all;
    if (view === 'charged') return all.filter((r) => r.payment_charged);
    if (view !== 'due') return all.filter((r) => statusTab(r) === view);
    // "Due today": the server marks the rows (`due`). An answer without the
    // mark is judged by the same rule: a step is due, and -- when no policy
    // dates are picked -- the monthly date is within a week of today.
    const t = data?.today || '';
    const lo = shiftDay(t, -7), hi = shiftDay(t, 7);
    const windowed = !data?.range;
    return all.filter((r) => (typeof r.due === 'boolean' ? r.due
      : r.needs_action && (!windowed || (String(r.monthly_date) >= lo && String(r.monthly_date) <= hi))));
  }, [data, view]);
  const loaded = useMemo(() => {
    const all = onTab;
    if (!byStatusDay) return all;
    return all.filter((r) => {
      const s = r.steps?.final;
      const d = s?.state === 'done' ? etDay(s.done_at) : '';
      return !!d && (!statusRange.from || d >= statusRange.from) && (!statusRange.to || d <= statusRange.to);
    });
  }, [onTab, byStatusDay, statusRange.from, statusRange.to]);
  const COLS = [
    ['policy_date', 'Policy date'], ['monthly', '1st Monthly date'], ['phone', 'CLI'], ['customer', 'Customer'],
    ['client', 'Client'], ['policy', 'Policy #'], ['status', 'Status'],
    ...followUps.map((f) => [f.step, f.label]),
    ['final', '1st Monthly Status'], ['charged', 'Charged by support'], ['days', 'Days'], ['calls', 'Follow-up calls'], ['notes', 'Comments'],
  ];
  const today = todayET();
  const colLabel = Object.fromEntries(COLS);
  const cols = useColumnFilters(loaded, {
    policy_date: (r) => [r.sale_date, day(r.sale_date)], monthly: (r) => [r.monthly_date, day(r.monthly_date)],
    phone: (r) => r.customer_phone, customer: (r) => r.customer_name, client: (r) => r.client_name,
    policy: (r) => r.policy_number || r.reference_no,
    status: (r) => (saleStatus(r.status).tone === 'cancelled' ? 'Cancelled' : 'Open'),
    ...Object.fromEntries(followUps.map((f) => [f.step, (r) => cellText(stepOf(r, f.step))])),
    final: statusCell,
    charged: (r) => [r.payment_charged ? 'yes' : '', r.payment_charged ? 'Charged by support' : 'Not marked'],
    days: (r) => { const d = daysInfo(r, today); return [d ? d.text : '', d ? d.text : 'Nothing to count']; },
    calls: (r) => [r.follow_up_calls || 0, r.follow_up_calls ? String(r.follow_up_calls) : 'None yet'],
    notes: (r) => [r.notes?.last ? 'yes' : '', r.notes?.last ? 'Has a comment' : 'No comment'],
  }, kept.filters);
  if (keep) keep.filters = cols.filters;
  const visible = cols.visible;

  const rows = useClientSort(visible, {
    policy_date: (r) => r.sale_date, monthly: (r) => r.monthly_date, phone: (r) => r.customer_phone,
    customer: (r) => r.customer_name, client: (r) => r.client_name, policy: (r) => r.policy_number || r.reference_no,
    status: (r) => saleStatus(r.status).label,
    ...Object.fromEntries(stepKeys.map((k) => [k, (r) => cellText(stepOf(r, k))])),
    charged: (r) => (r.payment_charged ? 1 : 0),
    days: (r) => { const d = daysInfo(r, today); return d ? d.n : null; },
    calls: (r) => r.follow_up_calls || 0, notes: (r) => r.notes?.last?.note,
  });
  const th = { sort: rows.sort, onSort: rows.setSort };

  // Only the first rows are DRAWN, more as the reader scrolls (useRowWindow).
  // Everything else -- counts, filters, charts, export -- uses rows.sorted.
  const win = useRowWindow(rows.sorted,
    JSON.stringify([view, search, range, statusRange, cols.filters, rows.sort]), kept.limit);
  if (keep) keep.limit = win.limit;
  // Back from a policy: the list is where it was left.
  const gridRef = useRef(null);
  const putBack = useRef(kept.scroll || 0);
  useLayoutEffect(() => {
    if (putBack.current && gridRef.current && win.rows.length) {
      gridRef.current.scrollTop = putBack.current;
      putBack.current = 0;
    }
  }, [win.rows.length]);

  const openStep = (row, step) => {
    const s = stepOf(row, step);
    setEdit({
      saleId: row.id, step, stepLabel: stepLabel(step), customer: row.customer_name, phone: row.customer_phone,
      policy: row.policy_number || row.reference_no, monthlyDate: row.monthly_date, result: s.result, note: s.note,
    });
  };

  // "Payment charged by support": the agent ticks it on the row. Its own tab
  // lists every ticked policy; a SAVED one shows as Y to compliance.
  const [charging, setCharging] = useState('');
  const setCharged = async (row, charged) => {
    setCharging(row.id); setError('');
    try {
      await client.post(`support/first-monthly/${row.id}/charged`, { charged });
      await load();
    } catch (e) { setError(errText(e, 'The charged mark was not saved. Try again.')); }
    finally { setCharging(''); }
  };

  const fuKeys = followUps.map((f) => f.step);
  const exportRows = () => onExport(
    (range.from || range.to) ? `first-monthly_${view}_${data.window.date_from}_${data.window.date_to}.csv` : `first-monthly_${view}_all-dates.csv`,
    ['Policy date', '1st Monthly date', 'CLI', 'Customer', 'Client', 'Policy #', 'Status',
      ...fuKeys.flatMap((k) => [stepLabel(k), `${stepLabel(k)} by`]),
      '1st Monthly date Status', 'Status changed on', 'Charged by support', 'Charged marked by', 'Days', 'Status by', 'Status from', 'Follow-up calls', 'Last follow-up call', 'Notes', 'Comments'],
    rows.sorted.map((r) => [
      day(r.sale_date), day(r.monthly_date), r.customer_phone, r.customer_name, r.client_name,
      r.policy_number || r.reference_no, saleStatus(r.status).label,
      ...fuKeys.flatMap((k) => [cellText(stepOf(r, k)), stepOf(r, k).agent_name || '']),
      cellText(r.steps.final), r.steps.final.state === 'done' ? dayOfStamp(r.steps.final.done_at) : '',
      r.payment_charged ? 'Yes' : 'No', r.payment_charged ? `${r.payment_charged.by_name || ''} ${dayOfStamp(r.payment_charged.at)}`.trim() : '',
      daysInfo(r, today)?.text || '', r.steps.final.agent_name || '',
      r.steps.final.state === 'done' ? (r.steps.final.source === 'file' ? 'Uploaded report' : 'Agent') : '',
      r.follow_up_calls || 0,
      r.last_follow_up ? `${dateTime(r.last_follow_up.created_at)} ${r.last_follow_up.agent_name || ''}: ${r.last_follow_up.note}` : '',
      stepKeys.map((k) => (stepOf(r, k).note ? `${stepLabel(k)}: ${stepOf(r, k).note}` : '')).filter(Boolean).join(' | '),
      r.notes?.last ? `${r.notes.last.kind_label}: ${r.notes.last.note}` : '',
    ]),
  );

  const filtered = !!(range.from || range.to);
  const colCount = COLS.length;

  // The server counts the tabs it knows; the two it does not are counted here
  // from the same whole list, by the rule that puts a row on them.
  const tabCount = (k) => {
    if (!data?.counts) return null;
    if (data.counts[k] != null) return data.counts[k];
    return (data.policies || NO_ROWS).filter((r) => statusTab(r) === k).length;
  };
  const tabButton = ([k, label]) => (
    // A value picked on one tab is usually not on the next one, so a new tab starts unfiltered.
    <button key={k} type="button" className={`sx-btn ${view === k ? 'sx-btn-go' : ''}`} aria-pressed={view === k}
      onClick={() => { if (k !== view) cols.clear(); setView(k); }}>
      {k === 'due' && <PhoneCall size={14} />} {label}{tabCount(k) != null ? ` (${tabCount(k)})` : ''}
    </button>
  );

  return (
    <>
      <form className="sx-searchbar" onSubmit={(e) => { e.preventDefault(); setSearch(searchInput.trim()); }}>
        {VIEWS.map(tabButton)}
        <button type="button" className="sx-btn" aria-pressed={false} onClick={() => setView(DELINQUENT)}
          title="Policy cancelled and first monthly payment not received">Delinquent</button>
        {LAST_VIEWS.map(tabButton)}
        <SxDateRange value={range} onChange={setRange} label="Policy date" emptyLabel="All dates" />
        <SxDateRange value={statusRange} onChange={setStatusRange} label="Status date" emptyLabel="All dates" />
        <label htmlFor="fm-search">Search:</label>
        <input id="fm-search" className="sx-input" style={{ width: 180 }} value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Phone, name or policy #" />
        <button type="submit" className="sx-btn" disabled={loading}><Search size={14} /> Search</button>
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <ChartsButton title="First Monthly" disabled={!rows.sorted.length} rows={visible} cell={cols.cell}
          dims={[['final', '1st Monthly Status'], ['client', 'Client'], ['status', 'Policy status'], ['monthly', '1st Monthly date'], ['policy_date', 'Policy date'], ['calls', 'Follow-up calls']]} />
        {onExport && data && (
          <button type="button" className="sx-btn" disabled={!rows.sorted.length} onClick={exportRows}><Download size={14} /> Export</button>
        )}
      </form>

      <div className="sx-body" style={{ paddingTop: 8 }}>
        {error && <div className="sx-note bad">{error}</div>}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          {filtered
            ? 'Showing policies sold in the dates you picked.'
            : 'All dates: every first-monthly policy. Due today is first monthlies from a week ago to a week ahead.'}
          {' '}Follow-ups: {followUps.map((f) => f.when).join(', ') || 'none'}. If the customer agrees, the later calls show N/A. An N/A box can still be clicked and set.
          {canWork ? ' Click a box to log or change it.' : ''}
          {' '}A declined status on an active policy is on Declined: call them. If the policy is cancelled it is not on Due today or
          Declined; it moves to Delinquent (the button beside All). The date under a 1st Monthly Status is the day it was last changed.
          {' '}<b>(file)</b> = from the uploaded payment report.
          {' '}<b>Days</b>: counted from the policy date. For a declined payment, how many days the policy has gone unpaid (policy date to today); for an approved one, how many days after the policy date it was charged (the day the status became Approved).
          {' '}<b>Counts</b>: Approved + Declined + Other + Cancelled / closed + No status yet = All. Due today and Charged by support show policies that are also on one of those tabs.
          {' '}<b>Cancelled / closed</b>: the status "Cancelled", a retired status, or a declined payment on a cancelled policy.
          {' '}<b>Charged by support</b>: tick it when support has charged the payment; every ticked policy is on the Charged by support tab.
          {' '}Click any column name to filter or sort by it. <b>Follow-up calls</b> = calls you made to the customer.
        </div>
        {byStatusDay && (
          <div className="sx-note" style={{ marginBottom: 6 }}>
            Status date: {loaded.length.toLocaleString()} of {onTab.length.toLocaleString()} on this tab had their 1st Monthly Status
            changed in the dates you picked. The numbers on the tabs count every policy.{' '}
            <button type="button" className="sx-link" onClick={() => setStatusRange({ from: '', to: '' })}>Clear status date</button>
          </div>
        )}
        {cols.active.length > 0 && (
          <div className="sx-note" style={{ marginBottom: 6 }}>
            Filtered by {cols.active.map((k) => colLabel[k] || k).join(', ')}: {visible.length.toLocaleString()} of {loaded.length.toLocaleString()} on this tab.{' '}
            <button type="button" className="sx-link" onClick={cols.clear}>Clear all filters</button>
          </div>
        )}
        <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 300px)' }} ref={gridRef}
          onScroll={(e) => { if (keep) keep.scroll = e.currentTarget.scrollTop; }}>
          <table className="sx-grid">
            <thead>
              <tr>
                {COLS.map(([k, label]) => (
                  <PickTh key={k} label={label} k={k} {...th} {...cols.pick(k)} num={k === 'calls'}
                    allLabel={k === 'final' ? 'All statuses' : 'All'} />
                ))}
              </tr>
            </thead>
            <tbody>
              {!loading && rows.sorted.length === 0 && (
                <tr><td colSpan={colCount}><div className="sx-empty">{cols.active.length && loaded.length ? 'No policy on this tab matches the filters.' : EMPTY[view]}</div></td></tr>
              )}
              {win.rows.map((r) => {
                const st = saleStatus(r.status);
                return (
                  <tr key={r.id}>
                    <td className="nowrap">{day(r.sale_date)}</td>
                    <td className="nowrap">
                      {canWork && st.tone !== 'cancelled'
                        ? (
                          <button type="button" className="fm-btn" title="Change the 1st monthly date of this policy"
                            onClick={() => setDateFor({
                              saleId: r.id, customer: r.customer_name, policy: r.policy_number || r.reference_no,
                              saleDate: r.sale_date, monthlyDate: r.monthly_date,
                            })}><b>{day(r.monthly_date)}</b></button>
                        )
                        : <b>{day(r.monthly_date)}</b>}
                    </td>
                    <td className="nowrap">{r.customer_phone}</td>
                    <td className="nowrap">
                      {onOpenSale
                        ? <button type="button" className="sx-link" {...warm(r.id)} onClick={() => onOpenSale(r.id)}>{r.customer_name || '(no name)'}</button>
                        : (r.customer_name || '(no name)')}
                    </td>
                    <td className="nowrap">{r.client_name}</td>
                    <td className="nowrap">{r.policy_number || r.reference_no}</td>
                    <td className="nowrap">{st.tone === 'cancelled' ? 'Cancelled' : 'Open'}</td>
                    {stepKeys.map((k) => {
                      const s = stepOf(r, k);
                      const fromFile = s.state === 'done' && s.source === 'file';
                      const tip = s.state === 'done'
                        ? [fromFile ? 'From the uploaded report' : s.agent_name, dateTime(s.done_at), s.note].filter(Boolean).join(' - ')
                        : (s.due ? `${stepLabel(k)}: ${day(s.due)}` : '');
                      // Every box can be logged or corrected by an agent at any time --
                      // an N/A one too. N/A only means "nothing is DUE here" (the
                      // customer already agreed, or the policy is cancelled); the agent
                      // may still have a result to record, and the server never refused it.
                      const editable = canWork;
                      return (
                        <td key={k} className={`fm-cell fm-${s.state} ${k === 'final' && s.state === 'done' ? fmTone(s.result) : ''}`} title={tip}>
                          {editable
                            ? <button type="button" className="fm-btn" onClick={() => openStep(r, k)}>{cellText(s)}</button>
                            : cellText(s)}
                          {fromFile && <span className="fm-file"> (file)</span>}
                          {k === 'final' && s.state === 'done' && s.done_at && (
                            <div className="fm-file" title="The day this status was last set or changed">{dayOfStamp(s.done_at)}</div>
                          )}
                        </td>
                      );
                    })}
                    <td className={`nowrap ${r.payment_charged ? 'fm-paid' : ''}`}
                      title={r.payment_charged ? ['Charged by support', r.payment_charged.by_name, dateTime(r.payment_charged.at)].filter(Boolean).join(' - ') : 'Tick when support has charged this payment'}>
                      {canWork
                        ? (
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                            <input type="checkbox" checked={!!r.payment_charged} disabled={charging === r.id}
                              onChange={(e) => setCharged(r, e.target.checked)} />
                            {r.payment_charged ? 'Charged' : ''}
                          </label>
                        )
                        : (r.payment_charged ? 'Charged' : '')}
                    </td>
                    {(() => {
                      const d = daysInfo(r, today);
                      return (
                        <td className={`nowrap ${d?.tone || ''}`}
                          title={d ? (d.tone === 'fm-paid' ? 'From the policy date to the day the status became Approved' : 'From the policy date to today') : ''}>
                          {d ? d.text : ''}
                        </td>
                      );
                    })()}
                    <td className="num nowrap" title={r.last_follow_up ? ['Last follow-up call', r.last_follow_up.agent_name, dateTime(r.last_follow_up.created_at), r.last_follow_up.note].filter(Boolean).join(' - ') : 'No follow-up call logged yet'}>
                      <b>{r.follow_up_calls || 0}</b>
                      {canWork && st.tone !== 'cancelled' && (
                        <button type="button" className="sx-tool" style={{ marginLeft: 6 }} title="Log a call you made to this customer"
                          onClick={() => setNoteFor({ saleId: r.id, customer: r.customer_name, kind: 'follow_up_call' })}><PhoneOutgoing size={14} /> Log</button>
                      )}
                    </td>
                    <td className="fm-notes" title={r.notes?.last ? [r.notes.last.kind_label, r.notes.last.agent_name, dateTime(r.notes.last.created_at), r.notes.last.note].filter(Boolean).join(' - ') : ''}>
                      {r.notes?.last && (
                        <span className="fm-notes-text">
                          {r.notes.last.kind === 'policy_update' && <b>Update: </b>}{r.notes.last.kind === 'follow_up_call' && <b>Follow-up: </b>}{r.notes.last.note}
                          {r.notes.count > 1 && <span className="fm-file"> (+{r.notes.count - 1})</span>}
                        </span>
                      )}
                      {canWork && (
                        <span className="fm-notes-btns">
                          <button type="button" className="sx-tool" title="Add a comment (no call is logged)"
                            onClick={() => setNoteFor({ saleId: r.id, customer: r.customer_name, kind: 'comment' })}><MessageSquarePlus size={14} /> Comment</button>
                          <button type="button" className="sx-tool" title="The customer called to update the policy"
                            onClick={() => setNoteFor({ saleId: r.id, customer: r.customer_name, kind: 'policy_update' })}><FilePen size={14} /> Policy update</button>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {win.hasMore && (
                <tr key={`more-${win.limit}`} ref={win.sentinel}>
                  <td colSpan={colCount}>
                    <button type="button" className="sx-link" onClick={win.more}>
                      Show more ({win.left.toLocaleString()} more below)
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="sx-hint" style={{ marginTop: 6 }}>
          {loading && !data ? 'Loading...' : `${rows.sorted.length.toLocaleString()} shown.`} Days are US Eastern. Hover a box to see who logged it and their note.
        </div>
      </div>

      {edit && (
        <StepDialog target={edit} fmCfg={fmCfg} onClose={() => setEdit(null)}
          onSaved={async () => { setEdit(null); await load(); }} />
      )}
      {noteFor && (
        <NoteDialog target={noteFor} kinds={me.note_kinds} onClose={() => setNoteFor(null)}
          onSaved={async () => { setNoteFor(null); await load(); }} />
      )}
      {dateFor && (
        <MonthlyDateDialog target={dateFor} onClose={() => setDateFor(null)}
          onSaved={async () => { setDateFor(null); await load(); }} />
      )}
    </>
  );
}
