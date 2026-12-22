// ============================================================================
// WorkLog -- everything that was done on the support desk, in one list.
//
// One line per action: WHEN it happened, WHO did it, WHERE on the desk, WHAT
// was done, what it was BEFORE and what it is AFTER, and WHY (the note the
// person typed). Nothing is stored for this screen: the server reads the
// records every part of the desk already keeps (GET /support/worklog,
// backend/utils/supportWorkLog.js) and puts them on one timeline.
//
// The server decides whose work this is: an agent gets their own, Support
// Reports (everyone) gets every agent's plus the admin actions. The date
// range is asked from the server; every other filter works in the browser on
// the rows already loaded, so every column header filters and sorts.
// ============================================================================
import { useState, useEffect, useCallback } from 'react';
import { Search, RefreshCw, Download } from 'lucide-react';
import client from '../../api/client';
import { peekList, getList } from './listCache';
import { warm } from './policyCache';
import { todayET } from '../../utils/timezone';
import SxDateRange, { RANGE_PRESETS } from './SxDateRange';
import { PickTh, useClientSort, useColumnFilters } from './sxSort';
import { useRowWindow } from './useRowWindow';
import ChartsButton from './SxCharts';
import { dateTime, day, etDay, errText } from './supportFormat';

const last7 = () => RANGE_PRESETS.find((p) => p.key === '7d').range(todayET());

const COLS = [
  ['when', 'When'], ['who', 'Who'], ['area', 'Where'], ['action', 'Action'], ['client', 'Client'],
  ['customer', 'Customer'], ['phone', 'CLI'], ['policy', 'Policy Number'],
  ['what', 'What happened'], ['from', 'Before'], ['to', 'After'], ['why', 'Why / note'],
];

// keep: the parent's ref -- this list unmounts while a policy is open on top of it.
// everyone: Support Reports asks for every agent's work (the server allows it for a viewer only).
export default function WorkLog({ onOpenSale, onExport, keep = {}, everyone: allAgents = false }) {
  const [range, setRange] = useState(keep.range || last7());
  const [searchInput, setSearchInput] = useState(keep.search || '');
  const [search, setSearch] = useState(keep.search || '');
  // What was read before shows at once; it is re-read behind the screen.
  const logParams = (rg) => ({
    date_from: rg.from || undefined, date_to: rg.to || undefined,
    all_dates: (rg.from || rg.to) ? undefined : 1, all: allAgents ? 1 : undefined,
  });
  const [data, setData] = useState(() => peekList('support/worklog', logParams(keep.range || last7())) || null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  keep.range = range; keep.search = search;

  const load = useCallback(async () => {
    const params = {
      date_from: range.from || undefined, date_to: range.to || undefined,
      all_dates: (range.from || range.to) ? undefined : 1, all: allAgents ? 1 : undefined,
    };
    const held = peekList('support/worklog', params);
    if (held) setData(held);
    setLoading(true); setError('');
    try {
      setData(await getList('support/worklog', params));
    } catch (e) {
      setError(errText(e, 'Could not load the work log.'));
    } finally { setLoading(false); }
  }, [range.from, range.to, allAgents]);

  useEffect(() => { load(); }, [load]);

  const needle = search.toLowerCase();
  const all = data?.rows || [];
  const found = !needle ? all : all.filter((r) => [r.actor_name, r.area, r.kind_label, r.client, r.customer, r.phone, r.policy, r.what, r.from, r.to, r.why]
    .some((v) => String(v || '').toLowerCase().includes(needle)));
  const cols = useColumnFilters(found, {
    when: (r) => { const d = etDay(r.at); return [d, day(d)]; },
    who: (r) => r.actor_name, area: (r) => r.area, action: (r) => r.kind_label, client: (r) => r.client,
    customer: (r) => r.customer, phone: (r) => r.phone, policy: (r) => r.policy,
    what: (r) => r.what, from: (r) => r.from, to: (r) => r.to,
    why: (r) => (r.why ? ['yes', 'Has a note'] : ['', 'No note']),
  }, keep.filters);
  keep.filters = cols.filters;
  const rows = useClientSort(cols.visible, {
    when: (r) => r.at, who: (r) => r.actor_name, area: (r) => r.area, action: (r) => r.kind_label, client: (r) => r.client,
    customer: (r) => r.customer, phone: (r) => r.phone, policy: (r) => r.policy,
    what: (r) => r.what, from: (r) => r.from, to: (r) => r.to, why: (r) => r.why,
  });
  const th = { sort: rows.sort, onSort: rows.setSort };
  const everyone = !!data?.everyone;
  // Only the first rows are drawn, more on scroll; the export and the counts
  // still use rows.sorted.
  const win = useRowWindow(rows.sorted, JSON.stringify([range, search, cols.filters, rows.sort]), keep.limit);
  keep.limit = win.limit;

  const exportRows = () => onExport(
    `support-work-log_${data.range.date_from}_${data.range.date_to}.csv`,
    ['When (US Eastern)', 'Who', 'Where', 'Action', 'Client', 'Customer', 'CLI', 'Policy #', 'What happened', 'Before', 'After', 'Why / note'],
    rows.sorted.map((r) => [dateTime(r.at), r.actor_name, r.area, r.kind_label, r.client, r.customer, r.phone, r.policy, r.what, r.from, r.to, r.why]),
  );

  return (
    <>
      <form className="sx-searchbar" onSubmit={(e) => { e.preventDefault(); setSearch(searchInput.trim()); }}>
        <SxDateRange value={range} onChange={setRange} label="Date" emptyLabel="All dates" />
        <label htmlFor="wl-search">Search:</label>
        <input id="wl-search" className="sx-input" style={{ width: 230 }} value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Name, policy #, number or any word" />
        <button type="submit" className="sx-btn"><Search size={14} /> Search</button>
        {search && <button type="button" className="sx-btn" onClick={() => { setSearchInput(''); setSearch(''); }}>Clear</button>}
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <ChartsButton title="Work Log" disabled={!rows.sorted.length} rows={cols.visible} cell={cols.cell}
          dims={[['action', 'Action'], ['who', 'Who'], ['area', 'Where'], ['client', 'Client'], ['when', 'Day']]} />
        {onExport && data && (
          <button type="button" className="sx-btn" onClick={exportRows} disabled={!rows.sorted.length}><Download size={14} /> Export</button>
        )}
      </form>

      <div className="sx-body" style={{ paddingTop: 8 }}>
        {error && <div className="sx-note bad">{error}</div>}
        {data?.skipped?.length > 0 && (
          <div className="sx-note bad">Some records could not be read just now and are missing from this list: {data.skipped.join(', ')}. Press Refresh to try again.</div>
        )}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          {everyone ? 'Everything done on the support desk, by every agent' : 'Everything you have done on the support desk'}: when, who, where, what
          changed (before and after) and why. Newest first. Click a column name to filter or sort it. Click a row to open the policy. Times are US Eastern.
        </div>
        <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 285px)' }}>
          <table className="sx-grid">
            <thead>
              <tr>{COLS.map(([k, label]) => <PickTh key={k} label={label} k={k} {...th} {...cols.pick(k)} />)}</tr>
            </thead>
            <tbody>
              {!loading && rows.sorted.length === 0 && (
                <tr><td colSpan={COLS.length}><div className="sx-empty">
                  {cols.active.length ? 'Nothing matches the filters.' : search ? 'Nothing matches your search.' : 'No work was logged in this date range.'}
                </div></td></tr>
              )}
              {win.rows.map((r) => {
                const open = () => r.sale_id && onOpenSale(r.sale_id);
                // An admin action (a report upload, a client assignment) has no policy to open.
                const props = r.sale_id
                  ? { tabIndex: 0, onClick: open,
                      onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } }
                  : {};
                // The row's colour is its KIND of action (Support Reports -> Colours).
                return (
                  <tr key={r.id} {...(r.sale_id ? warm(r.sale_id) : {})} {...props} className={`${r.sale_id ? 'pick ' : ''}sx-wl-${r.kind}`}>
                    <td className="nowrap">{dateTime(r.at)}</td>
                    <td className="nowrap">{r.actor_name}</td>
                    <td className="nowrap">{r.area}</td>
                    <td className="nowrap">{r.kind_label}</td>
                    <td className="nowrap">{r.client}</td>
                    <td className="nowrap"><span className={r.sale_id ? 'sx-link' : ''}>{r.customer}</span></td>
                    <td className="nowrap">{r.phone}</td>
                    <td className="nowrap">{r.policy}</td>
                    <td className="story">{r.what}</td>
                    <td>{r.from}</td>
                    <td>{r.to}</td>
                    <td className="story">{r.why}</td>
                  </tr>
                );
              })}
              {win.hasMore && (
                <tr key={`more-${win.limit}`} ref={win.sentinel}>
                  <td colSpan={COLS.length}>
                    <button type="button" className="sx-link" onClick={win.more}>Show more ({win.left.toLocaleString()} more below)</button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="sx-statusbar">
        <span>{loading ? 'Loading...' : `${rows.sorted.length.toLocaleString()} of ${all.length.toLocaleString()} record${all.length === 1 ? '' : 's'}`}</span>
        {cols.active.length > 0 && <button type="button" className="sx-link" onClick={cols.clear}>Clear all filters</button>}
      </div>
    </>
  );
}
