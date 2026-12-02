// Support Reports -> Follow-up Setup. How many first-monthly follow-up calls
// there are, and how many days before the first monthly payment each is made.
//
// A follow-up is known by its POSITION (1st, 2nd, ...), so lowering the number
// only hides the later columns: what agents already logged there is kept and
// comes back if the number is raised again. Superadmin / support manager only;
// the server checks (PUT /support/first-monthly/setup).
import { useState } from 'react';
import { Save, RotateCcw } from 'lucide-react';
import client from '../../api/client';
import { errText } from './supportFormat';

export default function FollowUpSetup({ me, onSaved }) {
  const cfg = me.first_monthly || {};
  const max = cfg.max_follow_ups || 10;
  const [days, setDays] = useState(() => (cfg.follow_ups || []).map((f) => String(f.days)));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  // Growing the list adds calls CLOSER to the payment date than the last one;
  // when there is no room left (the last one is already 0 or 1 day) the whole
  // list is left for the admin to space out.
  const setCount = (n) => setDays((cur) => {
    const next = cur.slice(0, n);
    while (next.length < n) {
      const last = Number(next[next.length - 1]);
      next.push(String(Number.isFinite(last) && last > 0 ? Math.max(0, Math.floor(last / 2)) : 0));
    }
    return next;
  });

  const nums = days.map((d) => (d === '' ? NaN : Number(d)));
  const problem = nums.some((d) => !Number.isInteger(d) || d < 0 || d > 90)
    ? 'Each follow-up needs a whole number of days between 0 and 90.'
    : nums.some((d, i) => i > 0 && d >= nums[i - 1])
      ? 'Each follow-up must be closer to the payment date than the one before it (for example 7, 3, 1).'
      : '';

  const send = async (body) => {
    setBusy(true); setMsg(null);
    try {
      const r = await client.put('support/first-monthly/setup', body);
      setDays(r.data.follow_ups.map((f) => String(f.days)));
      onSaved(r.data.follow_ups);
      setMsg({ ok: true, text: 'Saved. The First Monthly list now shows these follow-ups.' });
    } catch (e) {
      setMsg({ ok: false, text: errText(e, 'Could not save.') });
    } finally { setBusy(false); }
  };

  return (
    <div className="sx-body">
      <div className="sx-hint" style={{ marginBottom: 8 }}>
        How many times support calls a customer before the first monthly payment, and when.
        Lowering the number only hides the later follow-ups: nothing already logged is deleted, and it shows again if you raise the number.
      </div>
      <fieldset className="sx-group" style={{ maxWidth: 520 }}>
        <legend>First monthly follow-ups</legend>
        <div className="sx-fld">
          <label htmlFor="fu-count">Number of follow-ups:</label>
          <select id="fu-count" className="sx-select" style={{ width: 90 }} value={days.length} disabled={busy}
            onChange={(e) => setCount(Number(e.target.value))}>
            {Array.from({ length: max }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        {days.map((d, i) => (
          <div className="sx-fld" key={i}>
            <label htmlFor={`fu-days-${i}`}>Follow up {i + 1}:</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input id={`fu-days-${i}`} type="number" min={0} max={90} className="sx-input" style={{ width: 80 }} value={d} disabled={busy}
                onChange={(e) => setDays((cur) => cur.map((x, j) => (j === i ? e.target.value : x)))} />
              <span>days before the first monthly payment</span>
            </div>
          </div>
        ))}
        {problem && <div className="sx-note bad" role="alert">{problem}</div>}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
          <button type="button" className="sx-btn sx-btn-go" disabled={busy || !!problem} onClick={() => send({ days: nums })}>
            <Save size={14} /> {busy ? 'Saving...' : 'Save follow-ups'}
          </button>
          <button type="button" className="sx-btn" disabled={busy} onClick={() => send({ reset: true })}>
            <RotateCcw size={14} /> Back to 3 (7, 3, 1 days)
          </button>
          {msg && <span role="status" style={{ color: msg.ok ? '#1a6b1a' : '#b03a3a' }}>{msg.text}</span>}
        </div>
      </fieldset>
    </div>
  );
}
