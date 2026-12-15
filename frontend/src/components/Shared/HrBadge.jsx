// "On leave" / "Left in HR" beside a person, from the HRMS roster (mig 371).
// `person` is one entry of useHrPeople(); absent or nothing to say = renders
// nothing, so it is safe to drop beside any name.
//
// The kind of leave is deliberately not shown (the server does not send it):
// a manager needs "back on the 17th", not the reason.
const day = (iso) => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(String(iso))) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
};

const STYLE = {
  leave: { background: 'var(--color-warning-100, #fef3c7)', color: 'var(--color-warning-700, #b45309)' },
  left:  { background: 'var(--color-danger-100, #fee2e2)',  color: 'var(--color-danger-700, #b91c1c)' },
  soon:  { background: 'var(--color-bg-tertiary)',          color: 'var(--color-text-secondary)' },
};

export default function HrBadge({ person, showUpcoming = false, className = '' }) {
  if (!person) return null;
  let kind = null;
  let text = '';
  let title = '';
  if (person.left) {
    kind = 'left';
    text = 'Left in HR';
    title = person.left_at ? `HR marks this person as left (${day(person.left_at) || person.left_at})` : 'HR marks this person as no longer employed';
  } else if (person.on_leave_today) {
    kind = 'leave';
    text = person.leave_until && day(person.leave_until) ? `On leave until ${day(person.leave_until)}` : 'On leave today';
    title = 'From the HR system';
  } else if (showUpcoming && person.upcoming_leave?.length) {
    const next = person.upcoming_leave[0];
    kind = 'soon';
    text = `Leave from ${day(next.from) || 'soon'}`;
    title = person.upcoming_leave.map((l) => `${day(l.from)}${l.to && l.to !== l.from ? ` to ${day(l.to)}` : ''}`).join(', ');
  }
  if (!kind) return null;
  return (
    <span className={`inline-block px-1.5 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap ${className}`}
      style={STYLE[kind]} title={title}>{text}</span>
  );
}
