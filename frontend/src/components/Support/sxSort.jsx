// Click-to-sort column headers for the support desk grids.
//
// Two kinds of grid use the same header:
//   - the paged work lists sort on the SERVER (the list is longer than a page,
//     so sorting the 50 rows on screen would lie about the order) -- the parent
//     keeps { key, dir } and sends it with the request;
//   - the small in-memory tables (calls on a policy, report rows) sort in the
//     browser with useClientSort below.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import client from '../../api/client';
import { ChevronUp, ChevronDown, ChevronsUpDown, Filter } from 'lucide-react';
import SxPopover from './sxPopover';

// First click = ascending, second = descending, third = back to the list's own order.
export const nextSort = (sort, key) => {
  if (!sort || sort.key !== key) return { key, dir: 'asc' };
  if (sort.dir === 'asc') return { key, dir: 'desc' };
  return null;
};

export function SortTh({ label, k, sort, onSort, num = false, title }) {
  const on = sort?.key === k;
  const Icon = !on ? ChevronsUpDown : sort.dir === 'asc' ? ChevronUp : ChevronDown;
  return (
    <th className={num ? 'num' : ''} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={`sx-sort ${on ? 'on' : ''}`} onClick={() => onSort(nextSort(sort, k))}
        title={title || `Sort by ${label}`}>
        <span>{label}</span><Icon size={13} aria-hidden="true" />
      </button>
    </th>
  );
}

// A header that FILTERS: clicking the column name opens a list of the values
// in that column. ANY NUMBER of them can be ticked (the rows kept are those
// holding any ticked value), and every column can be filtered at once.
// A DATE column does not list its days: it asks for a range (from / to, with
// the usual shortcuts), because a list of every day is not a filter.
// Sorting stays reachable from the same panel, since the click no longer sorts.
//
// value = null | { in: [keys], labels: { key: label } } | { from, to }
// (days as YYYY-MM-DD, either end open). onPick(next value, or null for all).
//
// options = [{ key, label, count }], or a function returning that list -- it is
// only called while the list is open (or a value is picked), so a grid with a
// filter on every header does not count every column on every render.
// A long list (names) gets a box to type in.
// A PAGED list cannot count its own columns: it passes loadOptions instead, an
// async function asked each time the list opens (answering the options, or
// { options, more, date }).
const SEARCH_FROM = 9;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;
const valsOf = (v) => (v && Array.isArray(v.in) ? v.in : []);
const isRange = (v) => !!v && (!!v.from || !!v.to);
export const filterOn = (v) => valsOf(v).length > 0 || isRange(v);
// A filter kept from before a column could hold several values was a string.
const asFilter = (v) => (typeof v === 'string' ? (v ? { in: [v] } : null) : (filterOn(v) ? v : null));
const shortDay = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${+m}/${+d}/${y}`; };
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// Days are US Eastern, like every other day on the desk.
const dayPresets = () => {
  const t = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const m0 = `${t.slice(0, 7)}-01`;
  const next0 = addDays(m0, 32).slice(0, 7) + '-01';
  const lastEnd = addDays(m0, -1);
  return [
    ['Today', t, t], ['Yesterday', addDays(t, -1), addDays(t, -1)], ['Last 7 days', addDays(t, -6), t],
    ['Next 7 days', t, addDays(t, 6)], ['This month', m0, addDays(next0, -1)], ['Last month', `${lastEnd.slice(0, 7)}-01`, lastEnd],
  ];
};

export function PickTh({ label, k, sort, onSort, options, loadOptions, value, onPick, allLabel = 'All', num = false, title, date }) {
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const close = useCallback(() => { setOpen(false); setFind(''); }, []);
  const on = sort?.key === k;
  const [remote, setRemote] = useState(null);                    // null = still loading
  const asked = useRef(loadOptions);
  asked.current = loadOptions;
  useEffect(() => {
    if (!open || !asked.current) return undefined;
    let live = true;
    setRemote(null);
    asked.current().then((o) => { if (live) setRemote(Array.isArray(o) ? { options: o } : (o || { options: [] })); })
      .catch((e) => { if (live) setRemote({ options: [], error: e?.response?.data?.error || 'Could not load the list.' }); });
    return () => { live = false; };
  }, [open]);
  const v = asFilter(value);
  const vals = valsOf(v);
  const active = !!v;
  const isRemote = !!loadOptions;
  const waiting = isRemote && open && remote === null;
  const list = isRemote ? (remote?.options || []) : (open || active ? (typeof options === 'function' ? options() : options) : []);
  const real = list.filter((o) => o.key !== NONE);
  const noneOpt = list.find((o) => o.key === NONE);
  // A date column: said so by the caller or the server, already holding a
  // range, or simply a column whose every value is a day.
  const dateMode = date ?? (!!remote?.date || isRange(v) || (real.length > 0 && real.every((o) => ISO_DAY.test(o.key))));
  const total = list.reduce((n, o) => n + o.count, 0);
  const needle = find.trim().toLowerCase();
  const shown = needle ? list.filter((o) => String(o.label).toLowerCase().includes(needle)) : list;
  const labelOf = (key) => v?.labels?.[key] || list.find((o) => o.key === key)?.label || (key === NONE ? '(blank)' : key);
  const toggle = (key, text) => {
    const next = vals.includes(key) ? vals.filter((x) => x !== key) : [...vals, key];
    if (!next.length) { onPick(null); return; }
    const labels = {};
    next.forEach((x) => { labels[x] = x === key ? (text ?? labelOf(x)) : labelOf(x); });
    onPick({ in: next, labels });
  };
  const setRange = (from, to) => onPick(from || to ? { from: from || null, to: to || null } : null);
  const sortBy = (dir) => { onSort(on && sort.dir === dir ? null : { key: k, dir }); close(); };
  const summary = !active ? ''
    : isRange(v) ? (v.from && v.to ? (v.from === v.to ? shortDay(v.from) : `${shortDay(v.from)} - ${shortDay(v.to)}`) : v.from ? `from ${shortDay(v.from)}` : `to ${shortDay(v.to)}`)
      : vals.length === 1 ? labelOf(vals[0]) : `${vals.length} selected`;
  // Ticked values that are no longer in the list (the tab or the dates changed).
  const gone = isRemote || dateMode ? [] : vals.filter((x) => !list.some((o) => o.key === x));
  const tick = (o, text) => (
    <label key={o.key} className={`sx-pop-item ${vals.includes(o.key) ? 'on' : ''}`}>
      <span><input type="checkbox" checked={vals.includes(o.key)} onChange={() => toggle(o.key, o.label)} /> {text || o.label}</span>
      <span className="sx-pop-count">{o.count}</span>
    </label>
  );
  return (
    <th className={num ? 'num' : ''} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button ref={btn} type="button" className={`sx-sort ${active || on ? 'on' : ''}`} onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} title={title || `Filter or sort by ${label}`}>
        <span>{label}{active ? `: ${summary}` : ''}</span>
        {active ? <Filter size={12} aria-hidden="true" /> : null}
        {on ? (sort.dir === 'asc' ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />) : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      <SxPopover anchor={btn} open={open} onClose={close} width={dateMode ? 270 : 250} label={`${label} filter`}>
        <button type="button" className={`sx-pop-item ${!active ? 'on' : ''}`} onClick={() => onPick(null)}>
          <span>{dateMode && allLabel === 'All' ? 'All dates' : allLabel}</span><span className="sx-pop-count">{waiting ? '' : total}</span>
        </button>
        {dateMode ? (
          <>
            <div className="sx-pop-range">
              <label>From <input type="date" className="sx-input" value={v?.from || ''} max={v?.to || undefined}
                onChange={(e) => setRange(e.target.value, v?.to)} /></label>
              <label>To <input type="date" className="sx-input" value={v?.to || ''} min={v?.from || undefined}
                onChange={(e) => setRange(v?.from, e.target.value)} /></label>
            </div>
            {dayPresets().map(([text, from, to]) => (
              <button key={text} type="button" className={`sx-pop-item ${v?.from === from && v?.to === to ? 'on' : ''}`} onClick={() => setRange(from, to)}>
                <span>{text}</span>
              </button>
            ))}
            {noneOpt && tick(noneOpt, noneOpt.label === '(blank)' ? 'No date' : noneOpt.label)}
          </>
        ) : (
          <>
            {list.length >= SEARCH_FROM && (
              <input className="sx-input sx-pop-find" value={find} onChange={(e) => setFind(e.target.value)} autoFocus
                placeholder={`Find in ${label}`} aria-label={`Find in ${label}`} />
            )}
            {shown.map((o) => tick(o))}
            {gone.map((x) => tick({ key: x, label: `${labelOf(x)} (none here)`, count: 0 }))}
            {needle && shown.length === 0 && <div className="sx-hint" style={{ padding: '4px 8px' }}>Nothing matches.</div>}
            {vals.length > 1 && <div className="sx-hint" style={{ padding: '4px 8px' }}>{vals.length} ticked: rows with any of them are shown.</div>}
          </>
        )}
        {waiting && <div className="sx-hint" style={{ padding: '4px 8px' }}>Loading...</div>}
        {remote?.error && <div className="sx-note bad" style={{ margin: 3 }}>{remote.error}</div>}
        {!dateMode && remote?.more && <div className="sx-hint" style={{ padding: '4px 8px' }}>Only the first {list.length} values are listed. Use the Search box for the others.</div>}
        <div className="sx-pop-sep" />
        <button type="button" className={`sx-pop-item ${on && sort.dir === 'asc' ? 'on' : ''}`} onClick={() => sortBy('asc')}>
          <span><ChevronUp size={13} aria-hidden="true" /> {dateMode ? 'Sort oldest first' : 'Sort A to Z'}</span>
        </button>
        <button type="button" className={`sx-pop-item ${on && sort.dir === 'desc' ? 'on' : ''}`} onClick={() => sortBy('desc')}>
          <span><ChevronDown size={13} aria-hidden="true" /> {dateMode ? 'Sort newest first' : 'Sort Z to A'}</span>
        </button>
      </SxPopover>
    </th>
  );
}

const blank = (v) => v === null || v === undefined || v === '';
const cmp = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
};

// getters: { columnKey: (row) => sortable value }. Blank values always sink to
// the bottom, whichever direction is chosen.
export function useClientSort(rows, getters) {
  const [sort, setSort] = useState(null);
  const sorted = useMemo(() => {
    const get = sort && getters[sort.key];
    if (!get) return rows;
    const sign = sort.dir === 'desc' ? -1 : 1;
    return [...rows].sort((x, y) => {
      const a = get(x), b = get(y);
      if (blank(a) && blank(b)) return 0;
      if (blank(a)) return 1;
      if (blank(b)) return -1;
      return sign * cmp(a, b);
    });
    // getters is a fresh object each render; the keys it holds do not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort]);
  return { sorted, sort, setSort };
}

// ── a filter on every column ────────────────────────────────────────────────
// For a list that is loaded WHOLE (First Monthly). getters: { columnKey: (row)
// => value }. A getter may answer [key, label] when what is compared is not
// what is shown (an ISO day shown as 12/04/2026); a blank key is one "(blank)"
// line, or the label the getter gave for it ("No status yet").
// The lists offered in a column are counted from the rows the OTHER filters
// leave, so two filters can never be combined into an empty grid by accident.
export const NONE = '__none';
const cellOf = (get, row) => {
  const v = get(row);
  const [key, label] = Array.isArray(v) ? v : [v, v];
  return blank(key) ? [NONE, blank(label) ? '(blank)' : String(label)] : [String(key), String(blank(label) ? key : label)];
};
export function useColumnFilters(rows, getters, initial) {
  const [filters, setFilters] = useState(() => {
    const out = {};
    Object.keys(initial || {}).forEach((k) => { const f = asFilter(initial[k]); if (f) out[k] = f; });
    return out;
  });
  const active = Object.keys(filters).filter((k) => filterOn(filters[k]) && getters[k]);
  // Ticked values: the row holds any of them. A range: the row's day is in it
  // (a row with no day is never in a range).
  const hit = (f, key) => {
    if (isRange(f)) {
      if (key === NONE) return false;
      const d = key.slice(0, 10);
      return (!f.from || d >= f.from) && (!f.to || d <= f.to);
    }
    return f.in.includes(key);
  };
  const passes = (row, keys) => keys.every((k) => hit(filters[k], cellOf(getters[k], row)[0]));
  const visible = useMemo(
    () => (active.length ? rows.filter((r) => passes(r, active)) : rows),
    // getters is a fresh object each render; the keys it holds do not change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, filters],
  );
  const optionsFor = (k) => () => {
    const others = active.filter((a) => a !== k);
    const by = new Map();
    rows.forEach((r) => {
      if (!passes(r, others)) return;
      const [key, label] = cellOf(getters[k], r);
      const cur = by.get(key) || { key, label, count: 0 };
      cur.count++; by.set(key, cur);
    });
    return [...by.values()].sort((a, b) => (a.key === NONE ? 1 : b.key === NONE ? -1 : cmp(a.key, b.key)));
  };
  const setFilter = (k, v) => setFilters((f) => { const next = { ...f }; if (filterOn(v)) next[k] = v; else delete next[k]; return next; });
  const clear = useCallback(() => setFilters({}), []);
  // The header props for column k.
  const pick = (k) => ({ options: optionsFor(k), value: filters[k] || null, onPick: (v) => setFilter(k, v) });
  // One cell as the filter reads it: [key, label]. The Charts button counts with it.
  const cell = (k, row) => cellOf(getters[k], row);
  return { filters, active, visible, pick, clear, cell };
}

// ── header filters on a PAGED policy list ───────────────────────────────────
// Cancelled / Active / Client Policies hold more rows than one page, so the
// SERVER filters (f = {column: [values] | {from, to}}) and lists a column's values
// (GET /support/policies/facets). baseParams() = the list's own parameters
// (view, search, client...), so the values offered are those of the list on
// screen. labelOf(column, key) words a value; the server only sends keys.
export function usePolicyFilters(baseParams, labelOf) {
  const [picked, setPicked] = useState({});                      // { column: filter value }
  const keys = Object.keys(picked);
  // What goes to the server (a list of values, or a { from, to } range), and
  // a stable string for effect dependencies.
  const param = keys.length
    ? JSON.stringify(Object.fromEntries(keys.map((k) => [k, isRange(picked[k]) ? { from: picked[k].from, to: picked[k].to } : picked[k].in])))
    : undefined;
  const base = useRef(baseParams);
  base.current = baseParams;
  const pick = (k) => ({
    value: picked[k] || null,
    onPick: (v) => setPicked((f) => { const next = { ...f }; if (filterOn(v)) next[k] = v; else delete next[k]; return next; }),
    loadOptions: async () => {
      const r = await client.get('support/policies/facets', { params: { ...base.current(), column: k, f: param } });
      return {
        more: r.data.more,
        date: r.data.date,
        options: (r.data.options || []).map((o) => ({ ...o, label: labelOf?.(k, o.key) ?? (o.key === NONE ? '(blank)' : o.key) })),
      };
    },
  });
  const clear = useCallback(() => setPicked({}), []);
  return { param, active: keys, pick, clear };
}
