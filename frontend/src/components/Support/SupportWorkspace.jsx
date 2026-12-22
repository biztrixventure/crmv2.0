// ============================================================================
// SupportWorkspace -- the support agent's desk.
//
// One row of square tabs across the top, the way the old program had them:
//   Cancelled    every cancelled policy of the agent's clients (the main list)
//   Active       policies still in force -- call them before they cancel
//   In Progress  customers I am working
//   Follow-ups   cases with a call-back time, soonest first
//   Saved / Not Saved
//   Tagged Closers  the closers I tagged and what each one answered
//   My Stats     my own numbers for a date range
//
// Every column header FILTERS and sorts (click the column name).
//   - Cancelled / Active are paged, so the SERVER filters and sorts them
//     (usePolicyFilters -> f=, /support/policies/facets). Sorting only the 50
//     rows on screen would lie about the order. The one exception is the
//     Retention column's SORT, which is not a column of the sale and so sorts
//     the page that is showing.
//   - In Progress / Follow-ups / Saved / Not Saved are loaded WHOLE (an agent's
//     own cases are few), so they filter and sort in the browser, every column
//     included -- the phone and the monthly date come from the joined sale and
//     the server could never have filtered on them.
//
// Rows are tinted by how the customer's LAST call ended (the outcome picked in
// Log Call), so a list reads at a glance -- the legend above each grid says
// which colour is which.
//
// Clicking a row opens the PolicyScreen; its toolbar steps "Policy 3 of 50"
// through the list that was on screen. The server decides what each list
// holds (routes/support.js) -- this component only asks.
//
// Support Reports mounts the SAME lists for the admin (`fixedView` + `me`): one
// list with no tab strip, read-only, and an Agent column because the server
// hands a viewer every agent's cases. Nothing is re-implemented there.
// ============================================================================
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { Search, RefreshCw, ChevronLeft, ChevronRight } from 'lucide-react';
import client from '../../api/client';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import PolicyScreen from './PolicyScreen';
import { warm, prefetchPolicy, forgetPolicy } from './policyCache';
import { peekList, getList, putList, warmList, setListOwner } from './listCache';
import { useAuth } from '../../contexts/AuthContext';
import FirstMonthly from './FirstMonthly';
import TaggedClosers from './TaggedClosers';
import WorkLog from './WorkLog';
import SupportColorStyle from './supportColors';
import CancelPolicyDialog from './CancelPolicyDialog';
import { SortTh, PickTh, useClientSort, useColumnFilters, usePolicyFilters, NONE } from './sxSort';
import ChartsButton from './SxCharts';
import {
  money, day, dateTime, saleStatus, caseStatus, vehicle, errText, outcomeOf, toneClass, caseRowTone, monthlyDate, etDay,
} from './supportFormat';
import './support.css';

const VIEWS = [
  { key: 'cancelled', label: 'Cancelled',   kind: 'policies' },
  { key: 'active',    label: 'Active',      kind: 'policies' },
  { key: 'first_monthly', label: 'First Monthly', kind: 'fm' },
  { key: 'mine',      label: 'In Progress', kind: 'cases' },
  { key: 'followups', label: 'Follow-ups',  kind: 'cases' },
  { key: 'saved',     label: 'Saved',       kind: 'cases' },
  { key: 'lost',      label: 'Not Saved',   kind: 'cases' },
  { key: 'tagged',    label: 'Tagged Closers', kind: 'tags' },
  { key: 'worklog',   label: 'Work Log',    kind: 'log' },
  { key: 'stats',     label: 'My Stats',    kind: 'stats' },
];
const PAGE = 50;
const LIVE_TYPES = ['support_followup_due', 'support_tag_done'];

// Sorting in the browser. Policies: only Retention (it comes from the joined
// case, so the server cannot order by it -- it sorts the page that is showing).
// Cases: every column, because the whole list is loaded.
const mdOf = (r) => (r.sale?.monthly_date && r.sale.monthly_date !== '-' ? r.sale.monthly_date : '');
const PAGE_SORT = {
  policies: { retention: (r) => (r.case ? caseStatus(r.case.status).label : '') },
  cases: {
    agent: (r) => r.agent_name || '',
    customer: (r) => r.customer_name || r.sale?.customer_name || '',
    phone: (r) => r.sale?.customer_phone || '',
    client: (r) => r.client_name || '',
    policy: (r) => r.reference_no || '',
    status: (r) => caseStatus(r.status).label,
    outcome: (r) => r.last_outcome || '',
    calls: (r) => r.call_count || 0,
    last_call: (r) => r.last_call_at || '',
    follow_up: (r) => r.next_follow_up_at || '',
    updated: (r) => r.updated_at || '',
    monthly_date: mdOf,
    policy_status: (r) => (r.sale ? saleStatus(r.sale.status).label : ''),
    charged: (r) => [r.payment_charged ? 'yes' : '', r.payment_charged ? 'Charged by support' : 'Not marked'],
  },
};
// What each case column is FILTERED by ([key, label] where they differ).
const dayCell = (v) => { const d = etDay(v); return [d, day(d)]; };
const caseFilters = (outcomes) => ({
  agent: (r) => r.agent_name,
  customer: (r) => r.customer_name || r.sale?.customer_name,
  phone: (r) => r.sale?.customer_phone,
  client: (r) => r.client_name,
  policy: (r) => r.reference_no,
  status: (r) => caseStatus(r.status).label,
  outcome: (r) => [r.last_outcome, outcomeOf(outcomes, r.last_outcome)?.label || r.last_outcome],
  calls: (r) => [r.call_count || 0, String(r.call_count || 0)],
  last_call: (r) => dayCell(r.last_call_at),
  follow_up: (r) => (r.next_follow_up_at ? dayCell(r.next_follow_up_at) : ['', 'No follow-up']),
  updated: (r) => dayCell(r.updated_at),
  monthly_date: (r) => [mdOf(r), monthlyDate(mdOf(r))],
  policy_status: (r) => (r.sale ? saleStatus(r.sale.status).label : 'Removed'),
  charged: (r) => [r.payment_charged ? 'yes' : '', r.payment_charged ? 'Charged by support' : 'Not marked'],
});
// The wording of a value the server listed for a policy column (it sends keys).
// Exported: Client Policies filters the same grid.
export const policyFacetLabel = (k, key) => {
  if (key === NONE) return k === 'retention' ? 'Not worked yet' : undefined;
  if (k === 'effective' || k === 'cancelled') return day(key);
  if (k === 'monthly_date') return monthlyDate(key) || key;
  if (k === 'monthly') return money(key);
  if (k === 'status') return key === 'active' ? 'Active' : 'Cancelled';
  if (k === 'retention') return caseStatus(key).label || key;
  return undefined;
};
const NO_ROWS = [];
const CASE_PAGE = 200;                                // the server's ceiling for one request

// A case list is read WHOLE (it is filtered and sorted in the browser), in
// requests of 200. The loop advances by the rows RECEIVED, never by the size
// asked for. The drained list is kept under its own name in listCache.
const CASES_ALL = 'support/cases#whole';
// A read started by pointing at the tab is taken over by the click, once. Two
// ordinary reads are never shared: a reload after a change must not be handed
// a read that began before it.
const warming = new Map();                            // key -> the read on its way
function drainCases(params, warm = false) {
  const key = JSON.stringify(params);
  if (warming.has(key)) {
    const p = warming.get(key);
    if (!warm) warming.delete(key);
    return p;
  }
  const run = (async () => {
    const all = [];
    for (let p = 1; p <= 25; p++) {
      const r = await client.get('support/cases', { params: { ...params, page: p, limit: CASE_PAGE } });
      const got = r.data.cases || [];
      all.push(...got);
      if (!got.length || got.length < (r.data.limit || CASE_PAGE) || all.length >= (r.data.total || 0)) break;
    }
    const data = { rows: all };
    putList(CASES_ALL, params, data);
    return data;
  })();
  if (warm) {
    warming.set(key, run);
    run.catch(() => {}).finally(() => { if (warming.get(key) === run) warming.delete(key); });
  }
  return run;
}

const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const monthStartIso = () => `${todayIso().slice(0, 8)}01`;

export function Legend({ outcomes, colors }) {
  return (
    <div className="sx-legend" aria-label="Row colours">
      <span className="sx-swatch"><i className="cs-saved" />Saved</span>
      <span className="sx-swatch"><i className="cs-open" />In Progress</span>
      <span>Last call:</span>
      {outcomes.filter((o) => colors?.outcomes?.[o.key]).map((o) => (
        <span key={o.key} className="sx-swatch"><i className={`sx-oc-${o.key}`} />{o.label}</span>
      ))}
    </div>
  );
}

export default function SupportWorkspace({ fixedView = null, me: meProp = null }) {
  const embedded = !!fixedView;
  // The kept lists belong to the person signed in; another person starts with none.
  const { user } = useAuth();
  if (setListOwner(user?.id)) forgetPolicy();
  const [me, setMe] = useState(meProp);
  const [meError, setMeError] = useState('');
  const [view, setView] = useState(fixedView || 'cancelled');
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState(null);             // { key, dir } or null = the list's own order
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [clientFilter, setClientFilter] = useState('');
  // The open policy is remembered by SALE ID, not by row number: logging a call
  // reloads the list, and a row that leaves it (a case just marked Saved) must
  // not swap the screen to whichever row took its place.
  const [openId, setOpenId] = useState(null);         // opened from the list
  const [openSale, setOpenSale] = useState(null);     // opened from the Policies tab (may not be in the list)
  const [stats, setStats] = useState(null);
  const [range, setRange] = useState({ from: monthStartIso(), to: todayIso() });
  const reqId = useRef(0);
  // First Monthly unmounts while a policy is open; its tab, dates and search
  // wait here so the list comes back as it was left.
  const fmKeep = useRef({});
  const logKeep = useRef({});                         // same, for the Work Log
  const tagKeep = useRef({});                         // same, for Tagged Closers
  const [cancelFor, setCancelFor] = useState(null);   // the active policy being cancelled

  const kind = VIEWS.find((v) => v.key === view)?.kind;
  const pageSorter = sort ? PAGE_SORT[kind]?.[sort.key] : null;
  const serverSort = sort && !pageSorter ? sort : null;
  // Header filters. Policies: the server's. Cases: the browser's, on the whole list.
  const pf = usePolicyFilters(
    () => ({ view, search: search || undefined, client: clientFilter || undefined }), policyFacetLabel);
  const cf = useColumnFilters(kind === 'cases' ? rows : NO_ROWS, caseFilters(me?.outcomes));

  useEffect(() => {
    if (meProp) return;                                // Support Reports already asked
    client.get('support/me')
      .then((r) => setMe(r.data))
      .catch((e) => setMeError(errText(e, 'Could not open the support desk.')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What this tab asks the server for: [list, params]. null = the tab loads itself.
  const req = useMemo(() => {
    if (kind === 'stats') return ['support/reports', { date_from: range.from, date_to: range.to }];
    if (kind === 'policies') {
      return ['support/policies', {
        view, page, limit: PAGE, search: search || undefined, client: clientFilter || undefined, f: pf.param,
        ...(serverSort ? { sort: serverSort.key, dir: serverSort.dir } : {}),
      }];
    }
    if (kind === 'cases') return [CASES_ALL, { view, all: embedded ? 1 : undefined }];
    return null;
    // serverSort is derived from sort; its key + dir are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, view, page, search, clientFilter, range.from, range.to, serverSort?.key, serverSort?.dir, embedded, pf.param]);
  const reqKey = req ? JSON.stringify(req) : '';

  const show = useCallback((k, d) => {
    if (k === 'stats') setStats(d);
    else if (k === 'policies') { setRows(d.policies || []); setTotal(d.total || 0); }
    else { setRows(d.rows || []); setTotal((d.rows || []).length); }
  }, []);

  // A tab read before shows what it held BEFORE the first paint (no blank
  // list, no wait); `load` below then reads it again behind the screen.
  useLayoutEffect(() => {
    if (!req) return;
    const held = peekList(req[0], req[1]);
    if (held) show(kind, held);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqKey]);

  const load = useCallback(async () => {
    if (!me || !req) return;
    const id = ++reqId.current;
    setLoading(true); setError('');
    try {
      const d = kind === 'cases' ? await drainCases(req[1]) : await getList(req[0], req[1]);
      if (id === reqId.current) show(kind, d);
    } catch (e) {
      if (id === reqId.current) {
        // A failed re-read keeps what is on screen; only an empty tab says so alone.
        if (!peekList(req[0], req[1])) { if (kind === 'stats') setStats(null); else { setRows([]); setTotal(0); } }
        setError(errText(e, 'Could not load the list.'));
      }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, reqKey, show]);

  useEffect(() => { load(); }, [load]);

  // Pointing at a tab asks for its list before the click.
  const warmTab = (v) => {
    if (!me || v.key === view) return;
    if (v.kind === 'policies') warmList('support/policies', { view: v.key, page: 1, limit: PAGE, search: search || undefined, client: clientFilter || undefined });
    else if (v.kind === 'cases') { const p = { view: v.key, all: embedded ? 1 : undefined }; if (!peekList(CASES_ALL, p)) drainCases(p, true).catch(() => {}); }
    else if (v.kind === 'fm') warmList('support/first-monthly', { view: 'all' });
    else if (v.kind === 'tags') warmList('support/tags/sent', { all: embedded ? 1 : undefined });
    else if (v.kind === 'stats') warmList('support/reports', { date_from: range.from, date_to: range.to });
  };
  // First Monthly is the heaviest list and the one worked all day: it is read
  // a moment after the desk opens, so its first click does not wait either.
  useEffect(() => {
    if (!me || embedded) return undefined;
    const t = setTimeout(() => warmList('support/first-monthly', { view: 'all' }), 1500);
    return () => clearTimeout(t);
  }, [me, embedded]);
  // A new filter starts on its first page.
  useEffect(() => { setPage(1); }, [pf.param]);
  // A follow-up coming due, or a closer finishing a tag, arrives as a
  // notification: refresh the list that is showing (never a hidden tab, and
  // not while a policy is open on top of it -- that screen reloads itself).
  useLiveRefresh(LIVE_TYPES, load, { enabled: !openId && !openSale });

  const pickView = (k) => { pf.clear(); cf.clear(); setView(k); setPage(1); setSort(null); setRows([]); setTotal(0); setOpenId(null); setOpenSale(null); };
  const runSearch = (e) => { e.preventDefault(); setPage(1); setSearch(searchInput.trim()); };
  const changeSort = (next) => { setSort(next); setPage(1); };

  // Page-sorted columns (see PAGE_SORT). Blanks always sink to the bottom.
  const base = kind === 'cases' ? cf.visible : rows;
  const shown = useMemo(() => {
    if (!pageSorter) return base;
    const sign = sort.dir === 'desc' ? -1 : 1;
    return [...base].sort((a, b) => {
      const x = pageSorter(a), y = pageSorter(b);
      if (!x && !y) return 0;
      if (!x) return 1;
      if (!y) return -1;
      return sign * String(x).localeCompare(String(y), undefined, { numeric: true });
    });
  }, [base, sort, pageSorter]);

  const saleIdOf = (r) => (kind === 'cases' ? r.sale_id : r.id);
  const openIdx = openId ? shown.findIndex((r) => saleIdOf(r) === openId) : -1;
  const shownSale = openSale || openId;
  const openAt = (i) => setOpenId(saleIdOf(shown[i]) || null);
  // While one policy is open, the next one in the list is fetched ahead, so
  // stepping through "Policy 3 of 50" does not wait either.
  const nextId = openId && openIdx >= 0 && shown[openIdx + 1] ? saleIdOf(shown[openIdx + 1]) : null;
  useEffect(() => { if (nextId) prefetchPolicy(nextId); }, [nextId]);

  // Inside Support Reports the desk's root (.sx) is already there.
  const rootClass = embedded ? 'sx-embed' : 'sx';
  if (meError) return <div className={rootClass}><div className="sx-body"><div className="sx-note bad">{meError}</div></div></div>;
  if (!me) return <div className={rootClass}><div className="sx-empty">Opening the support desk...</div></div>;

  const noClients = !embedded && Array.isArray(me.clients) && me.clients.length === 0;
  const whole = kind === 'cases';                       // loaded whole: no pages
  const shownTotal = whole ? shown.length : total;
  const pages = whole ? 1 : Math.max(1, Math.ceil(total / PAGE));
  const filterOn = whole ? cf.active.length > 0 : pf.active.length > 0;

  return (
    <div className={rootClass}>
      {!embedded && <SupportColorStyle colors={me.colors} />}
      {!embedded && <div className="sx-tabstrip" role="tablist" aria-label="Support lists">
        {VIEWS.map((v) => (
          <button key={v.key} type="button" role="tab" aria-selected={view === v.key} className="sx-tab" onClick={() => pickView(v.key)} onMouseEnter={() => warmTab(v)} onFocus={() => warmTab(v)}>
            {v.key === 'cancelled' && <Search size={14} />}{v.label}
            {view === v.key && v.kind !== 'stats' && v.kind !== 'fm' && v.kind !== 'del' && v.kind !== 'tags' && v.kind !== 'log' && <span className="sx-count">({shownTotal.toLocaleString()})</span>}
          </button>
        ))}
      </div>}

      {noClients && (
        <div className="sx-body">
          <div className="sx-note">No clients have been assigned to you yet. Ask your superadmin to choose which clients you support. Until then your lists are empty.</div>
        </div>
      )}

      {shownSale ? (
        <PolicyScreen
          key={shownSale}
          saleId={shownSale}
          outcomes={me.outcomes}
          actions={me.actions}
          noteKinds={me.note_kinds}
          cancelReasons={me.cancel_reasons}
          fmCfg={me.first_monthly}
          mode={embedded ? 'view' : 'work'}
          position={!openSale && openIdx >= 0 ? { index: (whole ? 0 : (page - 1) * PAGE) + openIdx, total: shownTotal } : null}
          onPrev={!openSale && openIdx > 0 ? () => openAt(openIdx - 1) : null}
          onNext={!openSale && openIdx >= 0 && openIdx < shown.length - 1 ? () => openAt(openIdx + 1) : null}
          onBack={() => { if (openSale) setOpenSale(null); else setOpenId(null); }}
          onOpenSale={(id) => setOpenSale(id)}
          onChanged={load}
        />
      ) : kind === 'fm' ? (
        <FirstMonthly me={me} canWork={me.can_work} keep={fmKeep.current} onOpenSale={(id) => setOpenSale(id)} />
      ) : kind === 'tags' ? (
        <TaggedClosers keep={tagKeep.current} everyone={embedded} onOpenSale={(id) => setOpenSale(id)} />
      ) : kind === 'log' ? (
        <WorkLog keep={logKeep.current} everyone={embedded} onOpenSale={(id) => setOpenSale(id)} />
      ) : kind === 'stats' ? (
        <StatsView stats={stats} range={range} setRange={setRange} loading={loading} error={error} onRefresh={load} outcomes={me.outcomes} />
      ) : (
        <>
          {kind === 'policies' && (
            <form className="sx-searchbar" onSubmit={runSearch}>
              <label htmlFor="sx-search">Search:</label>
              <input id="sx-search" className="sx-input" value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Phone, name, policy number or VIN" />
              {(me.clients === null || me.clients.length > 1) && (
                <>
                  <label htmlFor="sx-client">Client:</label>
                  <ClientSelect id="sx-client" me={me} value={clientFilter} onChange={(v) => { setClientFilter(v); setPage(1); }} />
                </>
              )}
              <button type="submit" className="sx-btn"><Search size={14} /> Search</button>
              {(search || clientFilter) && (
                <button type="button" className="sx-btn" onClick={() => { setSearchInput(''); setSearch(''); setClientFilter(''); setPage(1); }}>Clear</button>
              )}
            </form>
          )}

          <div className="sx-body" style={{ paddingTop: 8 }}>
            {error && <div className="sx-note bad">{error}</div>}
            {filterOn && (
              <div className="sx-note" style={{ marginBottom: 6 }}>
                Filtered: {shownTotal.toLocaleString()} record{shownTotal === 1 ? '' : 's'} match.{' '}
                <button type="button" className="sx-link" onClick={() => { pf.clear(); cf.clear(); }}>Clear all filters</button>
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
              {kind === 'policies' ? (
                // a paged list: the server counts, with the filters the grid is using
                <ChartsButton key={`${view}|${search}|${clientFilter}|${pf.param || ''}`} title={VIEWS.find((v) => v.key === view)?.label || 'Policies'}
                  disabled={!shownTotal} load={(k) => pf.pick(k).loadOptions()}
                  dims={[['client', 'Client'], ['retention', 'Retention'], ['coverage', 'Coverage'], ['vehicle', 'Vehicle make']]} />
              ) : (
                <ChartsButton title={VIEWS.find((v) => v.key === view)?.label || 'Cases'} disabled={!cf.visible.length} rows={cf.visible} cell={cf.cell}
                  dims={[['outcome', 'Last outcome'], ...(embedded ? [['agent', 'Agent']] : []), ['client', 'Client'], ['policy_status', 'Policy status'], ['calls', 'Calls made'], ['last_call', 'Last call'], ['follow_up', 'Follow-up']]} />
              )}
            </div>
            <Legend outcomes={me.outcomes} colors={me.colors} />
            <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 285px)' }}>
              {kind === 'policies'
                ? <PolicyGrid rows={shown} loading={loading} view={view} onOpen={openAt} sort={sort} onSort={changeSort} outcomes={me.outcomes} filter={pf}
                    onCancel={me.can_cancel && !embedded ? (r) => setCancelFor({ saleId: r.id, customer: r.customer_name, policy: r.policy_number || r.reference_no, saleDate: r.sale_date }) : null} />
                : <CaseGrid rows={shown} loading={loading} view={view} onOpen={openAt} sort={sort} onSort={changeSort} outcomes={me.outcomes} showAgent={embedded} filter={cf} />}
            </div>
          </div>

          <div className="sx-statusbar">
            <span>{loading ? 'Loading...' : `${shownTotal.toLocaleString()} record${shownTotal === 1 ? '' : 's'}`}</span>
            {sort && (
              <span>
                {whole ? '' : pageSorter ? 'Sorted within this page. ' : 'Sorted across all pages. '}
                <button type="button" className="sx-link" onClick={() => changeSort(null)}>Reset order</button>
              </span>
            )}
            <span className="sx-spacer" />
            {!whole && (
              <>
                <button type="button" className="sx-tool" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)} aria-label="Previous page"><ChevronLeft size={15} /></button>
                <span>Page {page} of {pages}</span>
                <button type="button" className="sx-tool" disabled={page >= pages || loading} onClick={() => setPage((p) => p + 1)} aria-label="Next page"><ChevronRight size={15} /></button>
              </>
            )}
            <button type="button" className="sx-tool" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
          </div>
        </>
      )}
      {cancelFor && (
        <CancelPolicyDialog target={cancelFor} reasons={me.cancel_reasons} onClose={() => setCancelFor(null)}
          onDone={async () => { setCancelFor(null); await load(); }} />
      )}
    </div>
  );
}

function ClientSelect({ id, me, value, onChange }) {
  const [all, setAll] = useState(me.clients || []);
  useEffect(() => {
    if (me.clients !== null) { setAll(me.clients); return; }
    client.get('support/clients').then((r) => setAll(r.data.clients || [])).catch(() => setAll([]));
  }, [me.clients]);
  return (
    <select id={id} className="sx-select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">All my clients</option>
      {all.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

// A row opens on click, and on Enter / Space for keyboard users.
const rowProps = (onOpen, i, extra = '') => ({
  className: `pick ${extra}`.trim(),
  tabIndex: 0,
  onClick: () => onOpen(i),
  onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(i); } },
});

// Exported: Support Reports -> Client Policies draws the same grid.
// onCancel (the agent's desk only): an ACTIVE policy's status becomes a
// dropdown, and picking Cancelled asks for the date and reason. The row then
// leaves the Active tab for the Cancelled one, because the policy really is
// cancelled (see POST /support/policies/:id/cancel).
// filter (usePolicyFilters): every header then filters as well as sorts.
export function PolicyGrid({ rows, loading, view, onOpen, sort, onSort, outcomes, onCancel = null, filter = null }) {
  const th = { sort, onSort };
  const H = (label, k, extra = {}) => (filter
    ? <PickTh key={k} label={label} k={k} {...th} {...filter.pick(k)} {...extra} />
    : <SortTh key={k} label={label} k={k} {...th} {...extra} />);
  return (
    <table className="sx-grid">
      <thead>
        <tr>
          {H('Customer', 'customer')}
          {H('Phone', 'phone')}
          {H('Client', 'client')}
          {H('Vehicle', 'vehicle', { title: 'Filter by make, or sort by vehicle' })}
          {H('Coverage', 'coverage')}
          {H('Effective', 'effective')}
          {view !== 'active' && H('Cancelled', 'cancelled')}
          {H('Monthly', 'monthly', { num: true })}
          {H('Monthly Date', 'monthly_date')}
          {H('Policy Number', 'policy')}
          {H('Status', 'status')}
          {H('Retention', 'retention', { title: 'Filter by retention status. Sorting it sorts the rows on this page.' })}
        </tr>
      </thead>
      <tbody>
        {!loading && rows.length === 0 && (
          <tr><td colSpan={12}><div className="sx-empty">
            {view === 'active' ? 'No active policies match.' : view === 'all' ? 'No policies match.' : 'No cancelled policies match.'}
          </div></td></tr>
        )}
        {rows.map((r, i) => {
          const st = saleStatus(r.status);
          const cs = r.case ? caseStatus(r.case.status) : null;
          return (
            <tr key={r.id} {...warm(r.id)} {...rowProps(onOpen, i, r.case ? caseRowTone(outcomes, r.case.status, r.case.last_outcome) : '')}>
              <td className="nowrap"><span className="sx-link">{r.customer_name || '(no name)'}</span></td>
              <td className="nowrap">{r.customer_phone}</td>
              <td className="nowrap">{r.client_name}</td>
              <td className="nowrap">{vehicle(r)}</td>
              <td className="nowrap">{r.plan}</td>
              <td className="nowrap">{day(r.sale_date)}</td>
              {view !== 'active' && <td className="nowrap">{day(r.cancellation_date)}</td>}
              <td className="num">{money(r.monthly_payment)}</td>
              <td className="nowrap">{monthlyDate(r.monthly_date)}</td>
              <td className="nowrap">{r.policy_number || r.reference_no}</td>
              <td className="nowrap">
                {onCancel && r.status === 'closed_won'
                  ? (
                    // The row itself opens the policy on click / Enter: the
                    // dropdown must not let either reach it.
                    <select className="sx-select sx-status-pick" value="active" aria-label={`Status of ${r.customer_name || 'this policy'}`}
                      onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
                      onChange={(e) => { if (e.target.value === 'cancelled') onCancel(r); }}>
                      <option value="active">{st.label}</option>
                      <option value="cancelled">Cancelled...</option>
                    </select>
                  )
                  : <span className={`sx-pill ${st.tone === 'active' ? 'green' : st.tone === 'cancelled' ? 'red' : 'amber'}`}>{st.label}</span>}
              </td>
              <td className="nowrap">
                {cs
                  ? <><span className={`sx-pill ${cs.pill}`}>{cs.label}</span>{!r.case.mine && r.case.agent_name ? ` ${r.case.agent_name}` : ''}</>
                  : ''}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function CaseGrid({ rows, loading, view, onOpen, sort, onSort, outcomes, showAgent = false, filter }) {
  const th = { sort, onSort };
  const H = (label, k, extra = {}) => <PickTh key={k} label={label} k={k} {...th} {...filter.pick(k)} {...extra} />;
  const now = Date.now();
  return (
    <table className="sx-grid">
      <thead>
        <tr>
          {showAgent && H('Agent', 'agent')}
          {H('Customer', 'customer')}
          {H('Phone', 'phone')}
          {H('Client', 'client')}
          {H('Policy Number', 'policy')}
          {H('Status', 'status')}
          {H('Last Outcome', 'outcome')}
          {H('Calls', 'calls', { num: true })}
          {H('Last Call', 'last_call')}
          {H('Follow up on', 'follow_up')}
          {H('Updated', 'updated')}
          {H('Monthly Date', 'monthly_date')}
          {H('Policy', 'policy_status')}
          {H('Payment charged', 'charged')}
        </tr>
      </thead>
      <tbody>
        {!loading && rows.length === 0 && (
          <tr><td colSpan={showAgent ? 14 : 13}><div className="sx-empty">
            {filter.active.length ? 'Nothing matches the filters.' : view === 'followups' ? 'No follow-ups scheduled. Pick a follow-up time when you log a call and it appears here.' : 'Nothing in this list.'}
          </div></td></tr>
        )}
        {rows.map((r, i) => {
          const cs = caseStatus(r.status);
          const st = saleStatus(r.sale?.status);
          const due = !!r.next_follow_up_at && Date.parse(r.next_follow_up_at) <= now;
          const tone = `${caseRowTone(outcomes, r.status, r.last_outcome)} ${due ? 'sx-overdue' : ''}`.trim();
          // A case whose sale was deleted has nothing to open.
          const props = r.sale_id ? rowProps(onOpen, i, tone) : { className: tone };
          return (
            <tr key={r.id} {...(r.sale_id ? warm(r.sale_id) : {})} {...props}>
              {showAgent && <td className="nowrap">{r.agent_name}</td>}
              <td className="nowrap"><span className={r.sale_id ? 'sx-link' : ''}>{r.customer_name || r.sale?.customer_name || '(no name)'}</span></td>
              <td className="nowrap">{r.sale?.customer_phone}</td>
              <td className="nowrap">{r.client_name}</td>
              <td className="nowrap">{r.reference_no}</td>
              <td className="nowrap"><span className={`sx-pill ${cs.pill}`}>{cs.label}</span></td>
              <td className="nowrap">{outcomeOf(outcomes, r.last_outcome)?.label}</td>
              <td className="num">{r.call_count}</td>
              <td className="nowrap">{dateTime(r.last_call_at)}</td>
              <td className="nowrap">{r.next_follow_up_at ? <>{dateTime(r.next_follow_up_at)}{due && <b> (due)</b>}</> : ''}</td>
              <td className="nowrap">{dateTime(r.updated_at)}</td>
              <td className="nowrap">{monthlyDate(r.sale?.monthly_date)}</td>
              <td className="nowrap">{r.sale ? st.label : 'Removed'}</td>
              <td className={`nowrap ${r.payment_charged ? 'fm-paid' : ''}`}
                title={r.payment_charged ? ['Charged by support', r.payment_charged.by_name, dateTime(r.payment_charged.at)].filter(Boolean).join(' - ') : ''}>
                {r.payment_charged ? 'Charged' : ''}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function StatsView({ stats, range, setRange, loading, error, onRefresh, outcomes }) {
  const t = stats?.totals || {};
  const mine = stats?.agents?.[0];
  const logCols = useColumnFilters(stats?.calls || NO_ROWS, {
    when: (r) => dayCell(r.called_at), customer: (r) => r.customer_name, client: (r) => r.client_name,
    outcome: (r) => r.outcome_label, notes: (r) => [r.notes ? 'yes' : '', r.notes ? 'Has a note' : 'No note'],
  });
  const log = useClientSort(logCols.visible, {
    when: (r) => r.called_at, customer: (r) => r.customer_name, client: (r) => r.client_name,
    outcome: (r) => r.outcome_label, notes: (r) => r.notes,
  });
  const th = { sort: log.sort, onSort: log.setSort };
  return (
    <div className="sx-body">
      <form className="sx-searchbar" style={{ padding: '0 0 8px', border: 'none' }} onSubmit={(e) => { e.preventDefault(); onRefresh(); }}>
        <label htmlFor="sx-from">From:</label>
        <input id="sx-from" type="date" className="sx-input" style={{ width: 150 }} value={range.from} max={range.to}
          onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} />
        <label htmlFor="sx-to">To:</label>
        <input id="sx-to" type="date" className="sx-input" style={{ width: 150 }} value={range.to} min={range.from}
          onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} />
        <button type="submit" className="sx-btn" disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <ChartsButton title="My Stats" disabled={!logCols.visible.length} rows={logCols.visible} cell={logCols.cell}
          dims={[['outcome', 'Outcome'], ['client', 'Client'], ['when', 'Day'], ['notes', 'Notes']]} />
      </form>
      {error && <div className="sx-note bad">{error}</div>}
      {stats && (
        <>
          <div className="sx-stats">
            <div className="sx-stat"><b>{t.calls || 0}</b>Calls made</div>
            <div className="sx-stat"><b>{mine?.customers || 0}</b>Customers called</div>
            <div className="sx-stat"><b>{t.in_progress || 0}</b>In progress now</div>
            <div className="sx-stat"><b>{t.saved || 0}</b>Saved</div>
            <div className="sx-stat"><b>{t.lost || 0}</b>Not saved</div>
            <div className="sx-stat"><b>{t.tags || 0}</b>Closers tagged</div>
            <div className="sx-stat"><b>{t.save_rate == null ? '-' : `${t.save_rate}%`}</b>Save rate</div>
            <div className="sx-stat"><b>{t.follow_up_calls || 0}</b>Follow-up calls</div>
            <div className="sx-stat"><b>{t.fm_calls || 0}</b>First-monthly calls</div>
            <div className="sx-stat"><b>{t.fm_agreed || 0}</b>Agreed to pay</div>
            <div className="sx-stat"><b>{t.fm_closed || 0}</b>Monthly status set</div>
            <div className="sx-stat"><b>{t.cancel_requests || 0}</b>Cancel requests</div>
            <div className="sx-stat"><b>{t.refunds || 0}</b>Refunds</div>
          </div>
          <div className="sx-gridwrap" style={{ maxHeight: '55vh' }}>
            <table className="sx-grid">
              <thead><tr>
                {[['when', 'Date / Time (ET)'], ['customer', 'Customer'], ['client', 'Client'], ['outcome', 'Outcome'], ['notes', 'What happened']].map(([k, label]) => (
                  <PickTh key={k} label={label} k={k} {...th} {...logCols.pick(k)} />
                ))}
              </tr></thead>
              <tbody>
                {log.sorted.length === 0 && <tr><td colSpan={5}><div className="sx-empty">{logCols.active.length ? 'No call matches the filters.' : 'No calls in this date range.'}</div></td></tr>}
                {log.sorted.map((c) => (
                  <tr key={c.id} className={toneClass(outcomes, c.outcome)}>
                    <td className="nowrap">{dateTime(c.called_at)}</td>
                    <td className="nowrap">{c.customer_name}</td>
                    <td className="nowrap">{c.client_name}</td>
                    <td className="nowrap">{c.outcome_label}</td>
                    <td className="story">{c.notes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
