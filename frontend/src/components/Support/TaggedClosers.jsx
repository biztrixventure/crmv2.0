// ============================================================================
// TaggedClosers -- the support agent's side of a closer tag.
//
// An agent tags a closer on a policy and the closer answers from their own
// Support Requests tab. That answer used to show ONLY in the History of the
// policy, so the agent had to open every policy they had tagged to see which
// closers had replied. This list is all of them in one place:
//   Waiting   the closer has not answered yet
//   Replied   what the closer said, and when
//
// The server decides whose tags these are (GET /support/tags/sent): an agent
// gets their own, an admin every agent's. Clicking a row opens the policy.
// ============================================================================
import { useState, useEffect, useCallback } from 'react';
import { Search, RefreshCw, Clock, CheckCircle2 } from 'lucide-react';
import client from '../../api/client';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import { PickTh, useClientSort, useColumnFilters } from './sxSort';
import ChartsButton from './SxCharts';
import { dateTime, day, etDay, errText } from './supportFormat';

const VIEWS = [['all', 'All'], ['open', 'Waiting for closer'], ['done', 'Closer replied']];
// A closer finishing a tag arrives as this notification.
const LIVE_TYPES = ['support_tag_done'];

// How long a request has been waiting, in words.
const waited = (from, now) => {
  const mins = Math.max(0, Math.round((now - Date.parse(from)) / 60000));
  if (mins < 60) return `${mins} min`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)} h`;
  return `${Math.floor(mins / 1440)} days`;
};

// keep: the parent's ref -- this list unmounts while a policy is open on top
// of it, and the tab and search must be as they were left on the way back.
// everyone: Support Reports asks for every agent's tags (the server allows it for a viewer only).
export default function TaggedClosers({ onOpenSale, keep = {}, everyone: allAgents = false }) {
  const [view, setView] = useState(keep.view || 'all');
  const [searchInput, setSearchInput] = useState(keep.search || '');
  const [search, setSearch] = useState(keep.search || '');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  keep.view = view; keep.search = search;

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await client.get('support/tags/sent', { params: { status: view === 'all' ? undefined : view, all: allAgents ? 1 : undefined } });
      setData(r.data);
    } catch (e) {
      setError(errText(e, 'Could not load the tagged closers.'));
    } finally { setLoading(false); }
  }, [view, allAgents]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(LIVE_TYPES, load);

  const needle = search.toLowerCase();
  const all = data?.tags || [];
  const found = !needle ? all : all.filter((t) => [t.customer_name, t.reference_no, t.client_name, t.closer_name, t.tagged_by_name, t.note, t.closer_note]
    .some((v) => String(v || '').toLowerCase().includes(needle)));
  const dayCell = (v) => { const d = etDay(v); return [d, day(d)]; };
  const cols = useColumnFilters(found, {
    tagged: (r) => dayCell(r.created_at), customer: (r) => r.customer_name, client: (r) => r.client_name,
    policy: (r) => r.reference_no, closer: (r) => r.closer_name, agent: (r) => r.tagged_by_name,
    note: (r) => r.note, status: (r) => (r.status === 'done' ? 'Replied' : 'Waiting'),
    reply: (r) => [r.status === 'done' ? (r.closer_note || 'Done (no note)') : '', r.status === 'done' ? (r.closer_note || 'Done (no note)') : 'No reply yet'],
    replied: (r) => (r.done_at ? dayCell(r.done_at) : ['', 'Not replied']),
  }, keep.filters);
  keep.filters = cols.filters;
  const rows = useClientSort(cols.visible, {
    tagged: (r) => r.created_at, customer: (r) => r.customer_name, client: (r) => r.client_name,
    policy: (r) => r.reference_no, closer: (r) => r.closer_name, agent: (r) => r.tagged_by_name,
    note: (r) => r.note, status: (r) => r.status, reply: (r) => r.closer_note, replied: (r) => r.done_at,
  });
  const th = { sort: rows.sort, onSort: rows.setSort };
  const counts = data?.counts;
  const countOf = (k) => (!counts ? '' : ` (${k === 'all' ? counts.open + counts.done : counts[k]})`);
  const everyone = !!data?.all_agents;
  const colCount = everyone ? 10 : 9;
  const now = Date.now();

  return (
    <>
      <form className="sx-searchbar" onSubmit={(e) => { e.preventDefault(); setSearch(searchInput.trim()); }}>
        {VIEWS.map(([k, label]) => (
          <button key={k} type="button" className={`sx-btn ${view === k ? 'sx-btn-go' : ''}`} aria-pressed={view === k} onClick={() => setView(k)}>
            {k === 'open' && <Clock size={14} />}{k === 'done' && <CheckCircle2 size={14} />} {label}{countOf(k)}
          </button>
        ))}
        <label htmlFor="tc-search">Search:</label>
        <input id="tc-search" className="sx-input" style={{ width: 200 }} value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Customer, policy #, closer or note" />
        <button type="submit" className="sx-btn"><Search size={14} /> Search</button>
        {search && <button type="button" className="sx-btn" onClick={() => { setSearchInput(''); setSearch(''); }}>Clear</button>}
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <ChartsButton title="Tagged Closers" disabled={!rows.sorted.length} rows={cols.visible} cell={cols.cell}
          dims={[['status', 'Status'], ['closer', 'Closer'], ...(data?.all_agents ? [['agent', 'Tagged by']] : []), ['client', 'Client'], ['tagged', 'Tagged on'], ['replied', 'Replied on']]} />
      </form>

      <div className="sx-body" style={{ paddingTop: 8 }}>
        {error && <div className="sx-note bad">{error}</div>}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          {everyone ? 'Every closer the support team has tagged' : 'Every closer you have tagged'}, and what each one answered. Newest first.
          {' '}The list updates by itself when a closer replies. Click a row to open the policy. Times are US Eastern.
        </div>
        <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 285px)' }}>
          <table className="sx-grid">
            <thead>
              <tr>
                {[['tagged', 'Tagged on'], ['customer', 'Customer'], ['client', 'Client'], ['policy', 'Policy Number'], ['closer', 'Closer'],
                  ...(everyone ? [['agent', 'Tagged by']] : []),
                  ['note', 'What was asked'], ['status', 'Status'], ['reply', "Closer's reply"], ['replied', 'Replied on']].map(([k, label]) => (
                  <PickTh key={k} label={label} k={k} {...th} {...cols.pick(k)} />
                ))}
              </tr>
            </thead>
            <tbody>
              {!loading && rows.sorted.length === 0 && (
                <tr><td colSpan={colCount}><div className="sx-empty">
                  {cols.active.length ? 'Nothing matches the filters.' : search ? 'Nothing matches your search.'
                    : view === 'open' ? 'No closer is holding a request. Everyone has replied.'
                      : view === 'done' ? 'No closer has replied yet.'
                        : 'No closer has been tagged yet. Open a policy and press Tag Closer.'}
                </div></td></tr>
              )}
              {rows.sorted.map((t) => {
                const done = t.status === 'done';
                const open = () => t.sale_id && onOpenSale(t.sale_id);
                // A tag whose policy was deleted has nothing to open.
                const props = t.sale_id
                  ? { className: `pick ${done ? 'fm-row-paid' : ''}`.trim(), tabIndex: 0, onClick: open,
                      onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } }
                  : { className: done ? 'fm-row-paid' : '' };
                return (
                  <tr key={t.id} {...props}>
                    <td className="nowrap">{dateTime(t.created_at)}</td>
                    <td className="nowrap"><span className={t.sale_id ? 'sx-link' : ''}>{t.customer_name || '(no name)'}</span></td>
                    <td className="nowrap">{t.client_name}</td>
                    <td className="nowrap">{t.reference_no}</td>
                    <td className="nowrap">{t.closer_name}</td>
                    {everyone && <td className="nowrap">{t.tagged_by_name}</td>}
                    <td className="story">{t.note}</td>
                    <td className="nowrap">
                      {done
                        ? <span className="sx-pill green">Replied</span>
                        : <><span className="sx-pill amber">Waiting</span> {waited(t.created_at, now)}</>}
                    </td>
                    <td className="story">{done ? (t.closer_note || 'Done (no note)') : ''}</td>
                    <td className="nowrap">{dateTime(t.done_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="sx-statusbar">
        <span>{loading ? 'Loading...' : `${rows.sorted.length.toLocaleString()} record${rows.sorted.length === 1 ? '' : 's'}`}</span>
        {all.length >= 500 && <span>Showing the newest 500.</span>}
        {cols.active.length > 0 && <button type="button" className="sx-link" onClick={cols.clear}>Clear all filters</button>}
      </div>
    </>
  );
}
