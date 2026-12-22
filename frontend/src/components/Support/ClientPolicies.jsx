// ============================================================================
// ClientPolicies -- Support Reports -> Client Policies.
//
// Which clients are ACTIVE for the support desk (a client some support agent
// has ticked in Agents & Clients), who works each one, and that client's
// policies. A client nobody is set to work is not listed here.
//
// The top table is the answer to "which clients are our agents on"; clicking a
// client narrows the policy list under it. The list is the agents' own list
// (same endpoint, same grid), read-only: a row opens the policy.
// ============================================================================
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Search, RefreshCw, ChevronLeft, ChevronRight } from 'lucide-react';
import client from '../../api/client';
import { peekList, getList } from './listCache';
import { PolicyGrid, Legend, policyFacetLabel } from './SupportWorkspace';
import { SortTh, useClientSort, usePolicyFilters } from './sxSort';
import ChartsButton from './SxCharts';
import { caseStatus, errText } from './supportFormat';

const PAGE = 50;
const VIEWS = [['all', 'Cancelled + Active'], ['cancelled', 'Cancelled'], ['active', 'Active']];
// "Retention" comes from the joined case, so the server cannot order by it.
const retentionOf = (r) => (r.case ? caseStatus(r.case.status).label : '');

export default function ClientPolicies({ me, onOpenSale }) {
  const [clients, setClients] = useState(null);
  const [picked, setPicked] = useState('');           // '' = every active client
  const [view, setView] = useState('all');
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState(null);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const reqId = useRef(0);

  // Header filters on the policy grid: the server's, like the agents' lists.
  const pf = usePolicyFilters(
    () => ({ view, search: search || undefined, client: picked || undefined, clients_active: 'true' }), policyFacetLabel);
  const pageSort = sort?.key === 'retention';
  const serverSort = sort && !pageSort ? sort : null;

  const loadClients = useCallback(async () => {
    try {
      const held = peekList('support/active-clients');
      if (held) setClients(held.clients || []);
      const d = await getList('support/active-clients');
      setClients(d.clients || []);
    } catch (e) { setClients([]); setError(errText(e, 'Could not load the clients.')); }
  }, []);
  useEffect(() => { loadClients(); }, [loadClients]);

  const load = useCallback(async () => {
    const id = ++reqId.current;
    const params = {
      view, page, limit: PAGE, search: search || undefined,
      client: picked || undefined, clients_active: 'true', f: pf.param,
      ...(serverSort ? { sort: serverSort.key, dir: serverSort.dir } : {}),
    };
    // What was read before shows at once; it is re-read behind the screen.
    const held = peekList('support/policies', params);
    if (held) { setRows(held.policies || []); setTotal(held.total || 0); }
    setLoading(true); setError('');
    try {
      const d = await getList('support/policies', params);
      if (id === reqId.current) { setRows(d.policies || []); setTotal(d.total || 0); }
    } catch (e) {
      if (id === reqId.current) { setRows([]); setTotal(0); setError(errText(e, 'Could not load the policies.')); }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
    // serverSort is derived from sort; its key + dir are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, page, search, picked, serverSort?.key, serverSort?.dir, pf.param]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setPage(1); }, [pf.param]);

  const shown = useMemo(() => {
    if (!pageSort) return rows;
    const sign = sort.dir === 'desc' ? -1 : 1;
    return [...rows].sort((a, b) => {
      const x = retentionOf(a), y = retentionOf(b);
      if (!x && !y) return 0;
      if (!x) return 1;
      if (!y) return -1;
      return sign * x.localeCompare(y);
    });
  }, [rows, sort, pageSort]);

  const clientRows = useClientSort(clients || [], {
    client: (r) => r.client_name, agents: (r) => r.agents.map((a) => a.name).join(', '),
    cancelled: (r) => r.cancelled, active: (r) => r.active,
    in_progress: (r) => r.in_progress, saved: (r) => r.saved, lost: (r) => r.lost,
  });
  const th = { sort: clientRows.sort, onSort: clientRows.setSort };
  const pick = (name) => { setPicked((p) => (p === name ? '' : name)); setPage(1); };
  const pages = Math.max(1, Math.ceil(total / PAGE));

  return (
    <>
      <div className="sx-body" style={{ paddingBottom: 0 }}>
        {error && <div className="sx-note bad" role="alert">{error}</div>}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          Clients a support agent is set to work. Click a client to see only its policies; click it again to see all of them.
          Clients are given to agents in <b>Agents &amp; Clients</b>.
        </div>
        <div className="sx-gridwrap" style={{ maxHeight: 190 }}>
          <table className="sx-grid">
            <thead><tr>
              <SortTh label="Client" k="client" {...th} />
              <SortTh label="Support agents" k="agents" {...th} />
              <SortTh label="Cancelled policies" k="cancelled" num {...th} />
              <SortTh label="Active policies" k="active" num {...th} />
              <SortTh label="In progress" k="in_progress" num {...th} />
              <SortTh label="Saved" k="saved" num {...th} />
              <SortTh label="Not saved" k="lost" num {...th} />
            </tr></thead>
            <tbody>
              {clients && clients.length === 0 && (
                <tr><td colSpan={7}><div className="sx-empty">No client is given to a support agent yet. Tick clients in Agents &amp; Clients.</div></td></tr>
              )}
              {clientRows.sorted.map((c) => {
                const on = picked === c.client_name;
                return (
                  <tr key={c.client_name} className="pick" tabIndex={0} aria-selected={on}
                    style={on ? { outline: '2px solid #2f6fd0', outlineOffset: -2 } : undefined}
                    onClick={() => pick(c.client_name)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(c.client_name); } }}>
                    <td className="nowrap"><span className="sx-link">{c.client_name}</span>{on ? ' (showing)' : ''}</td>
                    <td>{c.agents.map((a) => a.name).join(', ')}</td>
                    <td className="num">{c.cancelled.toLocaleString()}</td>
                    <td className="num">{c.active.toLocaleString()}</td>
                    <td className="num">{c.in_progress.toLocaleString()}</td>
                    <td className="num">{c.saved.toLocaleString()}</td>
                    <td className="num">{c.lost.toLocaleString()}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <form className="sx-searchbar" onSubmit={(e) => { e.preventDefault(); setPage(1); setSearch(searchInput.trim()); }}>
        <label htmlFor="cp-client">Client:</label>
        <select id="cp-client" className="sx-select" value={picked} onChange={(e) => { setPicked(e.target.value); setPage(1); }}>
          <option value="">All active clients</option>
          {(clients || []).map((c) => <option key={c.client_name} value={c.client_name}>{c.client_name}</option>)}
        </select>
        <label htmlFor="cp-view">Show:</label>
        <select id="cp-view" className="sx-select" value={view} onChange={(e) => { setView(e.target.value); setPage(1); }}>
          {VIEWS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <label htmlFor="cp-search">Search:</label>
        <input id="cp-search" className="sx-input" value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Phone, name, policy number or VIN" />
        <button type="submit" className="sx-btn"><Search size={14} /> Search</button>
        {search && <button type="button" className="sx-btn" onClick={() => { setSearchInput(''); setSearch(''); setPage(1); }}>Clear</button>}
        {/* a paged list: the server counts, with the filters the grid is using */}
        <ChartsButton key={`${view}|${picked}|${search}|${pf.param || ''}`} title="Client Policies" disabled={!total}
          load={(k) => pf.pick(k).loadOptions()}
          dims={[['client', 'Client'], ['retention', 'Retention'], ['coverage', 'Coverage'], ['vehicle', 'Vehicle make'], ['status', 'Policy status']]} />
      </form>

      <div className="sx-body" style={{ paddingTop: 8 }}>
        {pf.active.length > 0 && (
          <div className="sx-note" style={{ marginBottom: 6 }}>
            Filtered: {total.toLocaleString()} polic{total === 1 ? 'y' : 'ies'} match.{' '}
            <button type="button" className="sx-link" onClick={pf.clear}>Clear all filters</button>
          </div>
        )}
        <Legend outcomes={me.outcomes} colors={me.colors} />
        <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 470px)', minHeight: 220 }}>
          <PolicyGrid rows={shown} loading={loading} view={view} outcomes={me.outcomes} filter={pf}
            onOpen={(i) => shown[i] && onOpenSale(shown[i].id)}
            sort={sort} onSort={(next) => { setSort(next); setPage(1); }} />
        </div>
      </div>

      <div className="sx-statusbar">
        <span>{loading ? 'Loading...' : `${total.toLocaleString()} polic${total === 1 ? 'y' : 'ies'}${picked ? ` of ${picked}` : ''}`}</span>
        <span className="sx-spacer" />
        <button type="button" className="sx-tool" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)} aria-label="Previous page"><ChevronLeft size={15} /></button>
        <span>Page {page} of {pages}</span>
        <button type="button" className="sx-tool" disabled={page >= pages || loading} onClick={() => setPage((p) => p + 1)} aria-label="Next page"><ChevronRight size={15} /></button>
        <button type="button" className="sx-tool" onClick={() => { loadClients(); load(); }} disabled={loading}><RefreshCw size={14} /> Refresh</button>
      </div>
    </>
  );
}
