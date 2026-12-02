// A support agent cancels an ACTIVE policy: cancellation date + reason, the
// same two things compliance fills in. The server runs compliance's own update
// (routes/support.js -> complianceUpdateSale), so the policy ends up exactly as
// if compliance had cancelled it. There are no payout fields here on purpose.
//
// target = { saleId, customer, policy, saleDate }.
import { useState } from 'react';
import client from '../../api/client';
import SxDialog from './SxDialog';
import { day, errText } from './supportFormat';

const todayIso = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

export default function CancelPolicyDialog({ target, reasons = [], onClose, onDone }) {
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setBusy(true); setError('');
    try {
      await client.post(`support/policies/${target.saleId}/cancel`, {
        cancellation_date: date, cancellation_reason_key: reason, note,
      });
      await onDone();
    } catch (e) {
      setError(errText(e, 'The policy was not cancelled. Try again.'));
      setBusy(false);
    }
  };

  return (
    <SxDialog title={`Cancel policy - ${target.customer || 'Customer'}`} onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="sx-btn" onClick={onClose} disabled={busy}>Keep it active</button>
        <button type="button" className="sx-btn sx-btn-stop" disabled={busy || !date || !reason} onClick={save}>
          {busy ? 'Cancelling...' : 'Cancel the policy'}
        </button>
      </>}>
      {error && <div className="sx-note bad" role="alert">{error}</div>}
      <div className="sx-fld">
        <label>Policy:</label>
        <div>{[target.policy, target.saleDate && `sold ${day(target.saleDate)}`].filter(Boolean).join(' - ')}</div>
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-cancel-date">Cancellation date:</label>
        <input id="sx-cancel-date" type="date" className="sx-input" style={{ width: 170 }} value={date}
          min={target.saleDate ? String(target.saleDate).slice(0, 10) : undefined} max={todayIso()}
          onChange={(e) => setDate(e.target.value)} />
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-cancel-reason">Reason:</label>
        <select id="sx-cancel-reason" className="sx-select" value={reason} onChange={(e) => setReason(e.target.value)}>
          <option value="">-- pick the reason --</option>
          {reasons.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
        </select>
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-cancel-note">Notes (optional):</label>
        <textarea id="sx-cancel-note" className="sx-textarea" value={note} maxLength={2000}
          onChange={(e) => setNote(e.target.value)} placeholder="What the customer said." />
      </div>
      <div className="sx-note">
        This changes the policy itself to <b>Cancelled</b>, the same as compliance doing it. It moves to the Cancelled tab.
        Only compliance can make it active again.
      </div>
    </SxDialog>
  );
}
