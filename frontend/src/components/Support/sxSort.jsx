// Click-to-sort column headers for the support desk grids.
//
// Two kinds of grid use the same header:
//   - the paged work lists sort on the SERVER (the list is longer than a page,
//     so sorting the 50 rows on screen would lie about the order) -- the parent
//     keeps { key, dir } and sends it with the request;
//   - the small in-memory tables (calls on a policy, report rows) sort in the
//     browser with useClientSort below.
import { useCallback, useMemo, useRef, useState } from 'react';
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
// in that column, and picking one keeps only those rows ('' = all of them).
// Sorting stays reachable from the same list, since the click no longer sorts.
// options = [{ key, label, count }], or a function returning that list -- it is
// only called while the list is open (or a value is picked), so a grid with a
// filter on every header does not count every column on every render.
// A long list (dates, names) gets a box to type in.
const SEARCH_FROM = 9;
export function PickTh({ label, k, sort, onSort, options, value, onPick, allLabel = 'All', num = false, title }) {
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const close = useCallback(() => { setOpen(false); setFind(''); }, []);
  const on = sort?.key === k;
  const list = open || value ? (typeof options === 'function' ? options() : options) : [];
  const picked = list.find((o) => o.key === value);
  const total = list.reduce((n, o) => n + o.count, 0);
  const needle = find.trim().toLowerCase();
  const shown = needle ? list.filter((o) => String(o.label).toLowerCase().includes(needle)) : list;
  const choose = (key) => { onPick(key); close(); };
  const sortBy = (dir) => { onSort(on && sort.dir === dir ? null : { key: k, dir }); close(); };
  return (
    <th className={num ? 'num' : ''} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button ref={btn} type="button" className={`sx-sort ${value || on ? 'on' : ''}`} onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="dialog" aria-expanded={open} title={title || `Filter or sort by ${label}`}>
        <span>{label}{value ? `: ${picked?.label || value}` : ''}</span>
        {value ? <Filter size={12} aria-hidden="true" /> : null}
        {on ? (sort.dir === 'asc' ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />) : <ChevronDown size={13} aria-hidden="true" />}
      </button>
      <SxPopover anchor={btn} open={open} onClose={close} width={250} label={`${label} filter`}>
        {list.length >= SEARCH_FROM && (
          <input className="sx-input sx-pop-find" value={find} onChange={(e) => setFind(e.target.value)} autoFocus
            placeholder={`Find in ${label}`} aria-label={`Find in ${label}`} />
        )}
        <button type="button" className={`sx-pop-item ${!value ? 'on' : ''}`} onClick={() => choose('')}>
          <span>{allLabel}</span><span className="sx-pop-count">{total}</span>
        </button>
        {shown.map((o) => (
          <button key={o.key} type="button" className={`sx-pop-item ${value === o.key ? 'on' : ''}`} onClick={() => choose(o.key)}>
            <span>{o.label}</span><span className="sx-pop-count">{o.count}</span>
          </button>
        ))}
        {needle && shown.length === 0 && <div className="sx-hint" style={{ padding: '4px 8px' }}>Nothing matches.</div>}
        {/* The picked value is no longer in the list (the tab or the dates changed). */}
        {value && !picked && (
          <button type="button" className="sx-pop-item on" onClick={() => choose('')}>
            <span>{value} (none here) - show all</span><span className="sx-pop-count">0</span>
          </button>
        )}
        <div className="sx-pop-sep" />
        <button type="button" className={`sx-pop-item ${on && sort.dir === 'asc' ? 'on' : ''}`} onClick={() => sortBy('asc')}>
          <span><ChevronUp size={13} aria-hidden="true" /> Sort A to Z</span>
        </button>
        <button type="button" className={`sx-pop-item ${on && sort.dir === 'desc' ? 'on' : ''}`} onClick={() => sortBy('desc')}>
          <span><ChevronDown size={13} aria-hidden="true" /> Sort Z to A</span>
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
  const [filters, setFilters] = useState(initial || {});
  const active = Object.keys(filters).filter((k) => filters[k] && getters[k]);
  const passes = (row, keys) => keys.every((k) => cellOf(getters[k], row)[0] === filters[k]);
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
  const setFilter = (k, v) => setFilters((f) => { const next = { ...f }; if (v) next[k] = v; else delete next[k]; return next; });
  const clear = useCallback(() => setFilters({}), []);
  // The header props for column k.
  const pick = (k) => ({ options: optionsFor(k), value: filters[k] || '', onPick: (v) => setFilter(k, v) });
  return { filters, active, visible, pick, clear };
}
