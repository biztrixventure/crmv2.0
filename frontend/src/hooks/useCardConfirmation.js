// ============================================================================
// useCardConfirmation -- READ side of the closer's card confirmation (mig 367).
//
// `path` is the caller's own door to it:
//   sales/<id>/card-confirmation        compliance, superadmin
//   support/policies/<id>/card          the support desk
// The server decides who may read; this hook only asks. Pass a falsy path to
// ask nothing (the host hides the block for everyone else).
//
// The full number is a SECOND call (`reveal`), logged on the server every
// time, and it is dropped from memory again after HIDE_MS.
//
// `path` must be a plain string: an object would be a new ref each render and
// reload on every paint.
// ============================================================================
import { useState, useEffect, useCallback, useRef } from 'react';
import client from '../api/client';
import { formatCardNumber } from '../utils/cardValidate';

const HIDE_MS = 30000;

const two = (n) => String(n).padStart(2, '0');
const stamp = (v) => (v ? new Date(v).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
}) : '');

// The rows every screen prints, as [label, value]. The number itself is not
// here: the host draws it next to its Show button.
export const cardLines = (c) => (!c ? [] : [
  ['Name on card', c.name_same ? 'Same as the customer' : c.name_on_card],
  ['Billing address', c.billing_same ? 'Same as the mailing address' : c.billing_address],
  ['Expiry date', `${two(c.exp_month)}/${String(c.exp_year).slice(-2)}`],
  ['Confirmed by', [c.confirmed_by_name, stamp(c.created_at) && `${stamp(c.created_at)} ET`].filter(Boolean).join(' - ')],
]);

export const maskedCard = (c) => (!c ? '' : `${c.card_brand ? `${c.card_brand} ` : ''}ending ${c.card_last4}`);

export function useCardConfirmation(path) {
  const [state, setState] = useState({ loading: !!path, confirmation: null, error: '' });
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef(null);

  const hide = useCallback(() => { clearTimeout(timer.current); setNumber(''); }, []);

  useEffect(() => {
    hide();
    if (!path) { setState({ loading: false, confirmation: null, error: '' }); return undefined; }
    let live = true;
    setState({ loading: true, confirmation: null, error: '' });
    client.get(path)
      .then((r) => { if (live) setState({ loading: false, confirmation: r.data?.confirmation || null, error: '' }); })
      .catch((e) => { if (live) setState({ loading: false, confirmation: null, error: e?.response?.data?.error || 'Could not load the card confirmation.' }); });
    return () => { live = false; clearTimeout(timer.current); };
  }, [path, hide]);

  const reveal = useCallback(async () => {
    if (!path || busy) return;
    setBusy(true);
    try {
      const r = await client.post(`${path}/reveal`);
      setNumber(formatCardNumber(r.data?.number || ''));
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setNumber(''), HIDE_MS);
      setState((s) => ({ ...s, error: '' }));
    } catch (e) {
      setState((s) => ({ ...s, error: e?.response?.data?.error || 'Could not show the card number.' }));
    } finally { setBusy(false); }
  }, [path, busy]);

  return { ...state, number, busy, reveal, hide };
}
