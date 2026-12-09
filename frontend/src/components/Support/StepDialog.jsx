// One first-monthly step (a follow-up call, or the 1st Monthly Status) being
// logged or corrected. Used by the First Monthly list and by the Delinquent
// list, so a status is changed the same way wherever the agent is standing.
//
// target = { saleId, step, stepLabel, customer, phone, policy, monthlyDate,
//            result, note }.   onSaved() runs after the server has it.
import { useState } from 'react';
import client from '../../api/client';
import SxDialog from './SxDialog';
import { day, errText } from './supportFormat';

export default function StepDialog({ target, fmCfg, onClose, onSaved }) {
  const [form, setForm] = useState({ result: target.result || '', note: target.note || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isFinal = target.step === 'final';
  const options = isFinal ? fmCfg.statuses : fmCfg.results;
  const needNote = form.result === 'other' && form.note.trim().length < 3;

  const save = async () => {
    setBusy(true); setError('');
    try {
      await client.post(`support/first-monthly/${target.saleId}/steps`, { step: target.step, result: form.result, note: form.note });
      await onSaved();
    } catch (e) {
      setError(errText(e, 'Could not save.'));
      setBusy(false);
    }
  };

  return (
    <SxDialog title={`${target.stepLabel} - ${target.customer || 'Customer'}`} onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="sx-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="sx-btn sx-btn-go" disabled={busy || !form.result || needNote} onClick={save}>
          {busy ? 'Saving...' : 'Save'}
        </button>
      </>}>
      {error && <div className="sx-note bad" role="alert">{error}</div>}
      <div className="sx-fld">
        <label>Customer:</label>
        <div>{[target.phone, target.policy && `policy ${target.policy}`, target.monthlyDate && `first monthly ${day(target.monthlyDate)}`].filter(Boolean).join(' - ')}</div>
      </div>
      <div className="sx-fld">
        <label htmlFor="fm-result">{isFinal ? 'Payment status:' : 'Call result:'}</label>
        <select id="fm-result" className="sx-select" value={form.result} onChange={(e) => setForm((v) => ({ ...v, result: e.target.value }))}>
          <option value="">-- pick one --</option>
          {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
      </div>
      <div className="sx-fld">
        <label htmlFor="fm-note">Notes{form.result === 'other' ? '' : ' (optional)'}:</label>
        <textarea id="fm-note" className="sx-textarea" value={form.note} maxLength={2000}
          onChange={(e) => setForm((v) => ({ ...v, note: e.target.value }))}
          placeholder="What the customer said." />
      </div>
      {isFinal
        ? <div className="sx-hint">A declined status keeps an active policy on First Monthly, Declined. A cancelled policy with a declined status is on the Delinquent tab.</div>
        : <div className="sx-hint">Pick &quot;Agreed - will pay&quot; and the later follow-ups are marked N/A for this customer.</div>}
    </SxDialog>
  );
}
