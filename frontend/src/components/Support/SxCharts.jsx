// The Charts button on every list of the support desk: the records on screen,
// counted by each of their main columns and drawn as bars.
//
// THE CHART IS THE LIST. It counts exactly the rows the list is showing --
// after the tab, the search, the date boxes and the column filters -- so a
// chart can never disagree with the table under it. Three ways to feed it:
//
//   rows + cell + dims   a list loaded whole (First Monthly, Work Log, the case
//                        lists...). `cell` is useColumnFilters' own reader, so
//                        a bar is worded exactly as the column filter words it.
//   load + dims          a PAGED list (Cancelled / Active / Client Policies):
//                        the page holds 50 rows of thousands, so the server
//                        counts (the same /policies/facets the header filters
//                        ask). load(columnKey) -> { options: [{ label, count }] }.
//   charts               already counted: [{ title, items: [{ label, count }] }].
//
// One measure, one hue: every bar is a count, so every bar is the same blue.
// Colour here says nothing; the label and the number do. A column of days is
// drawn in date order (by month once it runs past 31 days); anything else is
// longest first, with the tail folded into one "Other" bar.
import { useEffect, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import SxDialog from './SxDialog';

const TOP = 12;
const ISO = /^\d{4}-\d{2}-\d{2}/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1] || ym.slice(5, 7)} ${ym.slice(0, 4)}`;

/** [{ key, label, count }] -> what one chart draws: ordered, folded, with a total. */
export function shape(list) {
  const items = (list || []).filter((i) => i && i.count > 0);
  const total = items.reduce((n, i) => n + i.count, 0);
  const dated = items.filter((i) => ISO.test(String(i.key || '')));
  const isDates = dated.length > 0 && dated.length >= items.length - 1;   // one blank line allowed
  if (isDates) {
    const blank = items.filter((i) => !ISO.test(String(i.key || '')));
    let days = [...dated].sort((a, b) => String(a.key).localeCompare(String(b.key)));
    if (days.length > 31) {
      const by = new Map();
      days.forEach((d) => {
        const ym = String(d.key).slice(0, 7);
        by.set(ym, (by.get(ym) || 0) + d.count);
      });
      days = [...by.entries()].map(([ym, count]) => ({ key: ym, label: monthLabel(ym), count }));
    }
    return { total, values: items.length, bars: [...days, ...blank], dates: true, folded: 0 };
  }
  const sorted = [...items].sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
  if (sorted.length <= TOP + 1) return { total, values: sorted.length, bars: sorted, folded: 0 };
  const rest = sorted.slice(TOP);
  return {
    total, values: sorted.length, folded: rest.length,
    bars: [...sorted.slice(0, TOP), { key: '__other', label: `Other (${rest.length} more)`, count: rest.reduce((n, i) => n + i.count, 0), other: true }],
  };
}

/** Rows -> counts for one column, through the list's own cell reader. */
function countRows(rows, cell, key) {
  const by = new Map();
  rows.forEach((r) => {
    const [k, label] = cell(key, r);
    const cur = by.get(k) || { key: k, label, count: 0 };
    cur.count++; by.set(k, cur);
  });
  return [...by.values()];
}

function Chart({ title, data, note }) {
  const { bars, total, values, folded } = data;
  const max = bars.reduce((n, b) => Math.max(n, b.count), 0) || 1;
  const pct = (n) => (total ? Math.round((n / total) * 1000) / 10 : 0);
  return (
    <section className="sx-chart">
      <h4>{title}</h4>
      <div className="sx-chart-sub">{total} record{total === 1 ? '' : 's'} · {values} value{values === 1 ? '' : 's'}{folded ? ` · top ${TOP} shown` : ''}{note ? ` · ${note}` : ''}</div>
      {!bars.length ? <div className="sx-hint">Nothing to count.</div> : (
        <div className="sx-chart-rows">
          {bars.map((b) => (
            <div className="sx-chart-row" key={b.key} title={`${b.label}: ${b.count} (${pct(b.count)}%)`}>
              <span className="sx-chart-label">{b.label}</span>
              <span className="sx-chart-track">
                <span className={`sx-chart-bar${b.other ? ' other' : ''}`} style={{ width: `${Math.max((b.count / max) * 100, 0.8)}%` }} />
              </span>
              <span className="sx-chart-num">{b.count}<i>{pct(b.count)}%</i></span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ChartsDialog({ title, rows, cell, dims, load, charts, onClose }) {
  const [remote, setRemote] = useState(null);       // load mode: [{ title, data } | { title, error }]
  useEffect(() => {
    if (!load) return undefined;
    let alive = true;
    Promise.all((dims || []).map(async ([key, label]) => {
      try {
        const r = await load(key);
        return { title: `By ${label}`, data: shape(r.options || []), note: r.more ? 'more values exist than are listed' : '' };
      } catch (e) {
        return { title: `By ${label}`, error: e?.response?.data?.error || 'Could not count this column.' };
      }
    })).then((list) => { if (alive) setRemote(list); });
    return () => { alive = false; };
    // asked once, when the dialog opens: it shows the list as it was at the click
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  let list;
  if (charts) list = charts.map((c) => ({ title: c.title, data: shape(c.items), note: c.note }));
  else if (load) list = remote;
  else list = (dims || []).map(([key, label]) => ({ title: `By ${label}`, data: shape(countRows(rows || [], cell, key)) }));

  const count = !load && !charts ? (rows || []).length : null;
  return (
    <SxDialog title={`Charts: ${title}`} onClose={onClose}
      footer={<button type="button" className="sx-btn" onClick={onClose}>Close</button>}>
      <div className="sx-hint">
        {count !== null
          ? `${count} record${count === 1 ? '' : 's'} on this list, as filtered now.`
          : 'The whole list as filtered now, not only the page on screen.'}
        {' '}Each bar is a number of records; the percentage is its share of the list.
      </div>
      {list === null ? <div className="sx-hint">Counting...</div>
        : !list.length ? <div className="sx-hint">Nothing to chart on this list.</div> : (
          <div className="sx-charts">
            {list.map((c) => (c.error
              ? <section className="sx-chart" key={c.title}><h4>{c.title}</h4><div className="sx-note bad">{c.error}</div></section>
              : <Chart key={c.title} title={c.title} data={c.data} note={c.note} />))}
          </div>
        )}
    </SxDialog>
  );
}

/**
 * The toolbar button. `disabled` when the list is empty. The dialog is
 * mounted only while open, so a closed button costs nothing and every
 * opening counts the list afresh.
 */
export default function ChartsButton({ title, disabled = false, label = 'Charts', ...feed }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="sx-btn" disabled={disabled} onClick={() => setOpen(true)}
        title="Charts of the records on this list">
        <BarChart3 size={14} /> {label}
      </button>
      {open && <div className="sx-charts-host"><ChartsDialog title={title} {...feed} onClose={() => setOpen(false)} /></div>}
    </>
  );
}
