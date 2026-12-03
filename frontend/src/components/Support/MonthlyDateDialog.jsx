// A support agent moves a policy's first monthly payment date.
//
// The date is the sale's own field (the one the sale form edits), so the server
// writes it through the sale route's own function: compliance, the closer and
// every report read the new date afterwards. The calls already logged stay
// logged; what is due is worked out again from the new date.
//
// target = { saleId, customer, policy, saleDate, monthlyDate }.
import { useState } from 'react';
import client from '../../api/client';
import SxDialog from './SxDialog';
import { day, errText } from './supportFormat';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export default function MonthlyDateDialog({ target, onClose, onSaved }) {
  const current = ISO.test(target.monthlyDate || '') ? target.monthlyDate : '';
  const [date, setDate] = useState(current);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setBusy(true); setError('');
    try {
      await client.post(`support/policies/${target.saleId}/monthly-date`, { monthly_date: date, note });
      await onSaved(date);
    } catch (e) {
      setError(errText(e, 'The date was not changed. Try again.'));
      setBusy(false);
    }
  };

  return (
    <SxDialog title={`1st monthly date - ${target.customer || 'Customer'}`} onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="sx-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="sx-btn sx-btn-go" disabled={busy || !ISO.test(date) || date === current} onClick={save}>
          {busy ? 'Saving...' : 'Change the date'}
        </button>
      </>}>
      {error && <div className="sx-note bad" role="alert">{error}</div>}
      <div className="sx-fld">
        <label>Policy:</label>
        <div>{[target.policy, target.saleDate && `sold ${day(target.saleDate)}`].filter(Boolean).join(' - ')}</div>
      </div>
      <div className="sx-fld">
        <label>Date now:</label>
        <div>{current ? day(current) : (target.monthlyDate || 'Not set')}</div>
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-md-date">New date:</label>
        <input id="sx-md-date" type="date" className="sx-input" style={{ width: 170 }} value={date} autoFocus
          min={target.saleDate ? String(target.saleDate).slice(0, 10) : undefined}
          onChange={(e) => setDate(e.target.value)} />
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-md-note">Notes (optional):</label>
        <textarea id="sx-md-note" className="sx-textarea" value={note} maxLength={2000}
          onChange={(e) => setNote(e.target.value)} placeholder="Why the date moved." />
      </div>
      <div className="sx-note">
        This changes the date on the policy itself, the same as compliance editing it, so everyone sees the new date.
        The follow-up calls move with it. The policy History keeps the old date.
      </div>
    </SxDialog>
  );
}
