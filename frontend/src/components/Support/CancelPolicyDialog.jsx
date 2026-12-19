// A support agent ASKS for an ACTIVE policy to be cancelled: cancellation date
// + reason, the same two things compliance fills in. Since mig 373 this does
// not cancel anything: it files a request, and compliance approves or rejects
// it in the Review Queue. On approval compliance's own update runs in the
// reviewer's name. There are no payout fields here on purpose.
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
      setError(errText(e, 'The request was not sent. Try again.'));
      setBusy(false);
    }
  };

  return (
    <SxDialog title={`Ask to cancel policy - ${target.customer || 'Customer'}`} onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="sx-btn" onClick={onClose} disabled={busy}>Keep it active</button>
        <button type="button" className="sx-btn sx-btn-stop" disabled={busy || !date || !reason} onClick={save}>
          {busy ? 'Sending...' : 'Send to compliance'}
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
        This does <b>not</b> cancel the policy. It sends a request to compliance. The policy stays active until
        compliance approves it; you are notified when they approve or reject.
      </div>
    </SxDialog>
  );
}
