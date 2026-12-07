// A comment, or a policy-update call, written on a policy WITHOUT logging a
// retention call (mig 365). Logging a call opens a retention case and puts the
// customer In Progress; a customer who rang to change their miles is not being
// saved from anything, so that call is recorded here instead.
//
// target = { saleId, customer, kind }  (kind preselects the type).
import { useState } from 'react';
import client from '../../api/client';
import SxDialog from './SxDialog';
import { errText } from './supportFormat';

const FALLBACK = [{ key: 'comment', label: 'Comment' }, { key: 'policy_update', label: 'Policy update call' }, { key: 'follow_up_call', label: 'Follow-up call' }];
const TITLE = { comment: 'Comment', policy_update: 'Policy Update', follow_up_call: 'Follow-up Call' };
const FIELD = { comment: 'Comment:', policy_update: 'What was updated:', follow_up_call: 'What happened:' };
const HINT = {
  comment: 'Write your comment.',
  policy_update: 'What the customer asked to change and what you did.',
  follow_up_call: 'Did the customer answer? What did they say? What is next?',
};
const HELP = {
  comment: 'A note for yourself and the team. Shown in the policy History and on the First Monthly list.',
  follow_up_call: 'A call YOU made to the customer to follow up. It is counted on the First Monthly list and shown in the policy History. It does not start a retention case.',
  policy_update: 'The customer called to change something on the policy (miles, address, card, payment date). It is recorded as a call but does not start a retention case.',
};

export default function NoteDialog({ target, kinds, onClose, onSaved }) {
  const list = kinds?.length ? kinds : FALLBACK;
  const [kind, setKind] = useState(target.kind || 'comment');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    setBusy(true); setError('');
    try {
      await client.post(`support/policies/${target.saleId}/notes`, { kind, note });
      await onSaved(kind);
    } catch (e) {
      setError(errText(e, 'Could not save the note.'));
      setBusy(false);
    }
  };

  return (
    <SxDialog title={`${TITLE[kind] || 'Note'} - ${target.customer || 'Customer'}`} onClose={onClose} busy={busy}
      footer={<>
        <button type="button" className="sx-btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="sx-btn sx-btn-go" disabled={busy || note.trim().length < 3} onClick={save}>
          {busy ? 'Saving...' : 'Save'}
        </button>
      </>}>
      {error && <div className="sx-note bad" role="alert">{error}</div>}
      <div className="sx-fld">
        <label htmlFor="sx-note-kind">Type:</label>
        <div>
          <select id="sx-note-kind" className="sx-select" value={kind} onChange={(e) => setKind(e.target.value)}>
            {list.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
          </select>
          <div className="sx-hint">{HELP[kind]}</div>
        </div>
      </div>
      <div className="sx-fld">
        <label htmlFor="sx-note-text">{FIELD[kind] || 'Note:'}</label>
        <textarea id="sx-note-text" className="sx-textarea" value={note} maxLength={4000} autoFocus
          onChange={(e) => setNote(e.target.value)}
          placeholder={HINT[kind] || ''} />
      </div>
    </SxDialog>
  );
}
