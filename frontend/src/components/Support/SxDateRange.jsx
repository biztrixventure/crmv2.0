// One date filter for the support desk: a button, and under it the quick
// ranges (Today, Last 7 days, This month, Last month) beside ONE calendar.
// A custom range is two clicks on that calendar: the first day, then the last.
//
// value = { from, to } as YYYY-MM-DD, both '' when no dates are picked.
// Days are US Eastern, like every day on the desk. Future days cannot be
// picked: this filters the policy date, and no policy is sold tomorrow.
import { useCallback, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, ChevronDown } from 'lucide-react';
import { todayET } from '../../utils/timezone';
import SxPopover from './sxPopover';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MON = MONTHS.map((m) => m.slice(0, 3));
const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
// Whole-day maths on a bare date, in UTC so no clock change can move the day.
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const pretty = (day) => `${Number(day.slice(8, 10))} ${MON[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;

// The quick ranges, each from today's date.
export const RANGE_PRESETS = [
  { key: 'today', label: 'Today', range: (t) => ({ from: t, to: t }) },
  { key: '7d', label: 'Last 7 days', range: (t) => ({ from: addDays(t, -6), to: t }) },
  { key: 'month', label: 'This month', range: (t) => ({ from: `${t.slice(0, 7)}-01`, to: t }) },
  {
    key: 'last_month', label: 'Last month',
    range: (t) => {
      let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7)) - 2;      // 0-based month before this one
      if (m < 0) { m = 11; y -= 1; }
      return { from: iso(y, m, 1), to: iso(y, m, daysIn(y, m)) };
    },
  },
];

const presetOf = (value, today) => RANGE_PRESETS.find((p) => {
  const r = p.range(today);
  return r.from === value.from && r.to === value.to;
});

export default function SxDateRange({ value, onChange, label = 'Policy date', emptyLabel = 'All dates' }) {
  const today = todayET();
  const btn = useRef(null);
  const [open, setOpen] = useState(false);
  const [first, setFirst] = useState(null);          // the first click of a custom range
  const [hover, setHover] = useState(null);
  const [view, setView] = useState({ y: Number(today.slice(0, 4)), m: Number(today.slice(5, 7)) - 1 });
  const close = useCallback(() => { setOpen(false); setFirst(null); setHover(null); }, []);

  const has = !!(value.from || value.to);
  const preset = has ? presetOf(value, today) : null;
  const text = !has ? emptyLabel
    : preset ? preset.label
      : value.from && value.to ? (value.from === value.to ? pretty(value.from) : `${pretty(value.from)} - ${pretty(value.to)}`)
        : value.from ? `From ${pretty(value.from)}` : `Up to ${pretty(value.to)}`;

  const toggle = () => {
    if (open) { close(); return; }
    // Open on the month the current range starts in.
    const at = value.from || value.to || today;
    setView({ y: Number(at.slice(0, 4)), m: Number(at.slice(5, 7)) - 1 });
    setOpen(true);
  };
  const apply = (r) => { onChange(r); close(); };
  const pick = (day) => {
    if (day > today) return;
    if (!first) { setFirst(day); setHover(null); return; }
    apply(day < first ? { from: day, to: first } : { from: first, to: day });
  };
  const step = (n) => setView(({ y, m }) => {
    const next = m + n;
    return next < 0 ? { y: y - 1, m: 11 } : next > 11 ? { y: y + 1, m: 0 } : { y, m: next };
  });

  // What the calendar shades: the range being picked, else the range in force.
  const other = first ? (hover || first) : null;
  const lo = first ? (other < first ? other : first) : value.from;
  const hi = first ? (other > first ? other : first) : value.to;
  const atNow = view.y > Number(today.slice(0, 4)) || (view.y === Number(today.slice(0, 4)) && view.m >= Number(today.slice(5, 7)) - 1);
  const lead = new Date(Date.UTC(view.y, view.m, 1)).getUTCDay();
  const cells = [...Array(lead).fill(null), ...Array.from({ length: daysIn(view.y, view.m) }, (_, i) => i + 1)];

  return (
    <>
      <button ref={btn} type="button" className={`sx-btn sx-range-btn ${has ? 'on' : ''}`} onClick={toggle}
        aria-haspopup="dialog" aria-expanded={open}>
        <Calendar size={14} aria-hidden="true" /> {label}: <b>{text}</b> <ChevronDown size={13} aria-hidden="true" />
      </button>
      <SxPopover anchor={btn} open={open} onClose={close} width={372} label={`${label} filter`}>
        <div className="sx-range">
          <div className="sx-range-presets">
            <button type="button" className={`sx-pop-item ${!has ? 'on' : ''}`} onClick={() => apply({ from: '', to: '' })}>{emptyLabel}</button>
            {RANGE_PRESETS.map((p) => (
              <button key={p.key} type="button" className={`sx-pop-item ${preset?.key === p.key ? 'on' : ''}`}
                onClick={() => apply(p.range(today))}>{p.label}</button>
            ))}
            <div className={`sx-pop-item sx-range-custom ${has && !preset ? 'on' : ''}`}>Custom</div>
            <div className="sx-hint sx-range-help">
              {first ? `From ${pretty(first)}. Now click the last day.` : 'For a custom range, click the first day, then the last day.'}
            </div>
          </div>
          <div className="sx-cal">
            <div className="sx-cal-head">
              <button type="button" className="sx-tool" onClick={() => step(-1)} aria-label="Previous month"><ChevronLeft size={15} /></button>
              <b>{MONTHS[view.m]} {view.y}</b>
              <button type="button" className="sx-tool" onClick={() => step(1)} disabled={atNow} aria-label="Next month"><ChevronRight size={15} /></button>
            </div>
            <div className="sx-cal-grid" onMouseLeave={() => setHover(null)}>
              {WEEKDAYS.map((w) => <span key={w} className="sx-cal-wd">{w}</span>)}
              {cells.map((d, i) => {
                if (d === null) return <span key={`b${i}`} />;
                const day = iso(view.y, view.m, d);
                const end = day === lo || day === hi;
                const mid = lo && hi && day > lo && day < hi;
                return (
                  <button key={day} type="button" disabled={day > today} aria-label={pretty(day)} aria-pressed={end}
                    className={`sx-cal-day ${end ? 'end' : mid ? 'mid' : ''} ${day === today ? 'today' : ''}`}
                    onClick={() => pick(day)} onMouseEnter={() => first && setHover(day)}>{d}</button>
                );
              })}
            </div>
          </div>
        </div>
      </SxPopover>
    </>
  );
}
