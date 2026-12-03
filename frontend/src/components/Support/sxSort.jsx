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
// options = [{ key, label, count }].
export function PickTh({ label, k, sort, onSort, options, value, onPick, allLabel = 'All' }) {
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const on = sort?.key === k;
  const picked = options.find((o) => o.key === value);
  const total = options.reduce((n, o) => n + o.count, 0);
  const choose = (key) => { onPick(key); close(); };
  const sortBy = (dir) => { onSort(on && sort.dir === dir ? null : { key: k, dir }); close(); };
  return (
    <th aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button ref={btn} type="button" className={`sx-sort ${value || on ? 'on' : ''}`} onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog" aria-expanded={open} title={`Filter by ${label}`}>
        <span>{label}{value ? `: ${picked?.label || value}` : ''}</span>
        <Filter size={12} aria-hidden="true" /><ChevronDown size={13} aria-hidden="true" />
      </button>
      <SxPopover anchor={btn} open={open} onClose={close} width={250} label={`${label} filter`}>
        <button type="button" className={`sx-pop-item ${!value ? 'on' : ''}`} onClick={() => choose('')}>
          <span>{allLabel}</span><span className="sx-pop-count">{total}</span>
        </button>
        {options.map((o) => (
          <button key={o.key} type="button" className={`sx-pop-item ${value === o.key ? 'on' : ''}`} onClick={() => choose(o.key)}>
            <span>{o.label}</span><span className="sx-pop-count">{o.count}</span>
          </button>
        ))}
        {/* The picked status is no longer in the list (the tab or the dates changed). */}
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
