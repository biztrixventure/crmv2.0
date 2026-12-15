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
// THREE WAYS TO LOOK, one switch for the whole dialog:
//   Bars    every value as a bar, longest first. One measure, so one blue:
//           colour says nothing, the label and the number do.
//   Pie     the share each value holds. At most 6 slices + a grey "Other": past
//           that the slices cannot be told apart. The colours are a fixed order
//           (PIE), checked for colour-blind separation; each slice is ALSO named
//           in the list beside it with its count and share, so nothing is read
//           from colour alone.
//   Graph   a column of days as a LINE over time; anything else as upright
//           columns. A line is only drawn where the order means something.
// A column of days is always in date order (by month once it runs past 31
// days); anything else is longest first, with the tail folded into "Other".
import { useEffect, useState } from 'react';
import { BarChart3, PieChart, LineChart } from 'lucide-react';
import SxDialog from './SxDialog';

const TOP = 12;
const PIE_TOP = 6;
// Fixed order, never cycled: slice 1 is always blue, whatever the list holds.
const PIE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
const OTHER = '#8a97a6';
const BLUE = '#2f6fb5';
const ISO = /^\d{4}-\d{2}-\d{2}/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1] || ym.slice(5, 7)} ${ym.slice(0, 4)}`;

/** [{ key, label, count }] -> what one chart draws: ordered, folded, with a total. */
export function shape(list, top = TOP) {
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
    return { total, values: items.length, bars: [...days, ...blank], points: days, dates: true, folded: 0 };
  }
  const sorted = [...items].sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
  if (sorted.length <= top + 1) return { total, values: sorted.length, bars: sorted, folded: 0 };
  const rest = sorted.slice(top);
  return {
    total, values: sorted.length, folded: rest.length,
    bars: [...sorted.slice(0, top), { key: '__other', label: `Other (${rest.length} more)`, count: rest.reduce((n, i) => n + i.count, 0), other: true }],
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

const share = (n, total) => (total ? Math.round((n / total) * 1000) / 10 : 0);

function Bars({ data }) {
  const { bars, total } = data;
  const max = bars.reduce((n, b) => Math.max(n, b.count), 0) || 1;
  return (
    <div className="sx-chart-rows">
      {bars.map((b) => (
        <div className="sx-chart-row" key={b.key} title={`${b.label}: ${b.count} (${share(b.count, total)}%)`}>
          <span className="sx-chart-label">{b.label}</span>
          <span className="sx-chart-track">
            <span className={`sx-chart-bar${b.other ? ' other' : ''}`} style={{ width: `${Math.max((b.count / max) * 100, 0.8)}%` }} />
          </span>
          <span className="sx-chart-num">{b.count}<i>{share(b.count, total)}%</i></span>
        </div>
      ))}
    </div>
  );
}

// A point on the circle. 0 = twelve o'clock, clockwise.
const arcPoint = (cx, cy, r, frac) => {
  const a = frac * 2 * Math.PI - Math.PI / 2;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
};

function Pie({ data }) {
  const { bars, total } = data;
  const R = 70;
  const C = 76;
  let at = 0;
  const slices = bars.map((b, i) => {
    const from = at;
    at += total ? b.count / total : 0;
    return { ...b, from, to: at, color: b.other ? OTHER : PIE[i % PIE.length] };
  });
  return (
    <div className="sx-pie">
      <svg viewBox="0 0 152 152" width="152" height="152" role="img" aria-label="Share of each value">
        {slices.map((s) => {
          const tip = <title>{`${s.label}: ${s.count} (${share(s.count, total)}%)`}</title>;
          // one value holding everything is a whole circle: an arc from a point to itself draws nothing
          if (s.to - s.from >= 0.9999) return <circle key={s.key} cx={C} cy={C} r={R} fill={s.color}>{tip}</circle>;
          const [x1, y1] = arcPoint(C, C, R, s.from);
          const [x2, y2] = arcPoint(C, C, R, s.to);
          return (
            <path key={s.key} fill={s.color} stroke="#fff" strokeWidth="2" strokeLinejoin="round"
              d={`M${C},${C} L${x1.toFixed(2)},${y1.toFixed(2)} A${R},${R} 0 ${s.to - s.from > 0.5 ? 1 : 0} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z`}>
              {tip}
            </path>
          );
        })}
      </svg>
      <div className="sx-pie-key">
        {slices.map((s) => (
          <div className="sx-pie-row" key={s.key} title={`${s.label}: ${s.count} (${share(s.count, total)}%)`}>
            <span className="sx-pie-dot" style={{ background: s.color }} />
            <span className="sx-chart-label">{s.label}</span>
            <span className="sx-chart-num">{s.count}<i>{share(s.count, total)}%</i></span>
          </div>
        ))}
      </div>
    </div>
  );
}

// Round the top of the scale up to a tidy number, so the axis reads 0 / 50 / 100, not 0 / 43.5 / 87.
const niceMax = (n) => {
  if (n <= 5) return Math.max(n, 1);
  const p = 10 ** Math.floor(Math.log10(n));
  const f = n / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
};

function Line({ points, total }) {
  const W = 420; const H = 190; const L = 34; const Rt = 12; const T = 16; const B = 26;
  const top = niceMax(points.reduce((n, p) => Math.max(n, p.count), 0));
  const x = (i) => (points.length === 1 ? L + (W - L - Rt) / 2 : L + (i * (W - L - Rt)) / (points.length - 1));
  const y = (v) => T + (1 - v / top) * (H - T - B);
  const peak = points.reduce((best, p, i) => (p.count > points[best].count ? i : best), 0);
  const named = new Set([peak, points.length - 1]);            // the two worth a number: the highest and the latest
  const ticks = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  return (
    <svg className="sx-line" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Records over time">
      {[0, top / 2, top].map((v) => (
        <g key={v}>
          <line x1={L} x2={W - Rt} y1={y(v)} y2={y(v)} stroke="#d9d9d9" strokeWidth="1" />
          <text x={L - 5} y={y(v) + 3.5} textAnchor="end" fontSize="10" fill="#444">{Number.isInteger(v) ? v : v.toFixed(1)}</text>
        </g>
      ))}
      {points.length > 1 && (
        <polyline fill="none" stroke={BLUE} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
          points={points.map((p, i) => `${x(i).toFixed(1)},${y(p.count).toFixed(1)}`).join(' ')} />
      )}
      {points.map((p, i) => (
        <g key={p.key}>
          {named.has(i) && <text x={x(i)} y={y(p.count) - 8} textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'} fontSize="10.5" fontWeight="600" fill="#111">{p.count}</text>}
          <circle cx={x(i)} cy={y(p.count)} r={points.length > 40 ? 2.5 : 4} fill={BLUE} stroke="#fff" strokeWidth="2" />
          {/* the hit target is bigger than the dot */}
          <circle cx={x(i)} cy={y(p.count)} r="9" fill="transparent"><title>{`${p.label}: ${p.count} (${share(p.count, total)}%)`}</title></circle>
        </g>
      ))}
      {ticks.map((i) => (
        <text key={i} x={x(i)} y={H - 8} fontSize="10" fill="#444"
          textAnchor={points.length === 1 ? 'middle' : i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}>{points[i].label}</text>
      ))}
    </svg>
  );
}

function Columns({ data }) {
  const { bars, total } = data;
  const top = niceMax(bars.reduce((n, b) => Math.max(n, b.count), 0));
  return (
    <div className="sx-cols">
      {bars.map((b) => (
        <div className="sx-col" key={b.key} title={`${b.label}: ${b.count} (${share(b.count, total)}%)`}>
          <span className="sx-col-num">{b.count}</span>
          <span className="sx-col-track">
            <span className={`sx-col-bar${b.other ? ' other' : ''}`} style={{ height: `${Math.max((b.count / top) * 100, 1)}%` }} />
          </span>
          <span className="sx-col-label">{b.label}</span>
        </div>
      ))}
    </div>
  );
}

function Chart({ title, items, note, mode }) {
  const data = shape(items, mode === 'pie' ? PIE_TOP : TOP);
  const { bars, total, values, folded } = data;
  const top = mode === 'pie' ? PIE_TOP : TOP;
  let body;
  if (!bars.length) body = <div className="sx-hint">Nothing to count.</div>;
  else if (mode === 'pie') body = <Pie data={shape(dateFree(items), PIE_TOP)} />;
  else if (mode === 'graph') body = data.dates && data.points.length ? <Line points={data.points} total={total} /> : <Columns data={data} />;
  else body = <Bars data={data} />;
  return (
    <section className="sx-chart">
      <h4>{title}</h4>
      <div className="sx-chart-sub">
        {total} record{total === 1 ? '' : 's'} · {values} value{values === 1 ? '' : 's'}
        {(mode === 'pie' ? values > PIE_TOP + 1 : folded > 0) ? ` · top ${top} shown` : ''}{note ? ` · ${note}` : ''}
      </div>
      {body}
    </section>
  );
}

// A pie has no order, so a column of days is cut like any other column: the
// six busiest, the rest as "Other". (shape() would keep every day, in date order.)
const dateFree = (items) => (items || []).map((i) => ({ ...i, key: `v:${i.key}` }));

function ChartsDialog({ title, rows, cell, dims, load, charts, onClose }) {
  const [mode, setMode] = useState('bars');
  const [remote, setRemote] = useState(null);       // load mode: [{ title, items } | { title, error }]
  useEffect(() => {
    if (!load) return undefined;
    let alive = true;
    Promise.all((dims || []).map(async ([key, label]) => {
      try {
        const r = await load(key);
        return { title: `By ${label}`, items: r.options || [], note: r.more ? 'more values exist than are listed' : '' };
      } catch (e) {
        return { title: `By ${label}`, error: e?.response?.data?.error || 'Could not count this column.' };
      }
    })).then((list) => { if (alive) setRemote(list); });
    return () => { alive = false; };
    // asked once, when the dialog opens: it shows the list as it was at the click
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  let list;
  if (charts) list = charts.map((c) => ({ title: c.title, items: c.items, note: c.note }));
  else if (load) list = remote;
  else list = (dims || []).map(([key, label]) => ({ title: `By ${label}`, items: countRows(rows || [], cell, key) }));

  const count = !load && !charts ? (rows || []).length : null;
  return (
    <SxDialog title={`Charts: ${title}`} onClose={onClose}
      footer={<button type="button" className="sx-btn" onClick={onClose}>Close</button>}>
      <div className="sx-hint">
        {count !== null
          ? `${count} record${count === 1 ? '' : 's'} on this list, as filtered now.`
          : 'The whole list as filtered now, not only the page on screen.'}
        {' '}Every figure is a number of records; the percentage is its share of the list.
      </div>
      <div className="sx-chart-modes" role="group" aria-label="Chart type">
        {[['bars', 'Bars', BarChart3], ['pie', 'Pie', PieChart], ['graph', 'Graph', LineChart]].map(([k, label, Icon]) => (
          <button key={k} type="button" className={`sx-btn${mode === k ? ' on' : ''}`} aria-pressed={mode === k} onClick={() => setMode(k)}>
            <Icon size={14} /> {label}
          </button>
        ))}
        <span className="sx-hint">
          {mode === 'pie' ? 'The six largest values and the rest as Other.'
            : mode === 'graph' ? 'Days as a line over time; everything else as columns.'
              : 'Every value, longest first.'}
        </span>
      </div>
      {list === null ? <div className="sx-hint">Counting...</div>
        : !list.length ? <div className="sx-hint">Nothing to chart on this list.</div> : (
          <div className="sx-charts">
            {list.map((c) => (c.error
              ? <section className="sx-chart" key={c.title}><h4>{c.title}</h4><div className="sx-note bad">{c.error}</div></section>
              : <Chart key={c.title} title={c.title} items={c.items} note={c.note} mode={mode} />))}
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
