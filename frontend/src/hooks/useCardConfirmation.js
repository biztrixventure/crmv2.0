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

// What every screen prints, in order: `before` rows, then the locked number
// (the host draws it next to its Show button -- `secretLabel` is null for a
// mode that has no number), then `after` rows. Rows are [label, value].
// The payment mode (mig 368) decides the wording: card | bank | other.
export const paymentView = (c) => {
  if (!c) return null;
  const kind = c.kind || 'card';
  const who = c.name_same ? 'Same as the customer' : c.name_on_card;
  const by = ['Confirmed by', [c.confirmed_by_name, stamp(c.created_at) && `${stamp(c.created_at)} ET`].filter(Boolean).join(' - ')];
  const mode = ['Payment mode', c.method_label || 'Card'];
  // mig 369: the closer answered "No, nothing to enter".
  if (c.number_given === false) {
    const what = { bank: 'Bank account details', other: 'Payment details' }[kind] || 'Card details';
    return { before: [mode, [what, 'Not entered. The closer answered No.']], secretLabel: null, masked: '', after: [by] };
  }
  if (kind === 'bank') {
    return {
      before: [mode, ['Name on account', who], ['Routing number', c.routing_number]],
      secretLabel: 'Account number', masked: `ending ${c.card_last4}`, after: [by],
    };
  }
  if (kind === 'other') {
    return { before: [mode, ['Payer name', who], ['Details', c.payment_details]], secretLabel: null, masked: '', after: [by] };
  }
  return {
    before: [mode, ['Name on card', who], ['Billing address', c.billing_same ? 'Same as the mailing address' : c.billing_address]],
    secretLabel: 'Card number', masked: `${c.card_brand ? `${c.card_brand} ` : ''}ending ${c.card_last4}`,
    after: [['Expiry date', `${two(c.exp_month)}/${String(c.exp_year).slice(-2)}`], by],
  };
};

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
      // Only a card number is grouped in fours; an account number is shown as it is.
      const raw = r.data?.number || '';
      setNumber((state.confirmation?.kind || 'card') === 'card' ? formatCardNumber(raw) : raw);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setNumber(''), HIDE_MS);
      setState((s) => ({ ...s, error: '' }));
    } catch (e) {
      setState((s) => ({ ...s, error: e?.response?.data?.error || 'Could not show the card number.' }));
    } finally { setBusy(false); }
  }, [path, busy, state.confirmation]);

  return { ...state, number, busy, reveal, hide };
}
