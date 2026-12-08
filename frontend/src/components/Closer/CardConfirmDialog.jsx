// ============================================================================
// CardConfirmDialog -- the last step before a NEW sale is sent (mig 367).
//
// The closer confirms three things with the customer:
//   1. Is the name on the card the customer's own name?        Yes / No
//   2. Is the mailing address the card's billing address?      Yes / No
//   3. The card number and its expiry date.
// THERE IS NO CVV BOX, and there must never be one: the server refuses a
// payload that carries one.
//
// Both questions are Yes / No with NOTHING pre-picked. A tick box cannot tell
// "it is not the same" from "nobody answered", and the whole point is that
// everyone answers.
//
// What is typed here goes up once with the sale and is never sent back to the
// closer: only compliance, the support desk and a superadmin can read it.
//
// Rendered through a portal ABOVE SaleModal (z-50). Being outside the <form>
// in the DOM also means Enter in a box here cannot submit the sale behind it.
// ============================================================================
import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CreditCard, ShieldCheck, AlertTriangle } from 'lucide-react';
import { digitsOf, formatCardNumber, validateCard, validateExpiry } from '../../utils/cardValidate';

const EMPTY = { name_same: null, name_on_card: '', billing_same: null, billing_address: '', card_number: '', exp: '' };

// "1227" -> "12/27" as it is typed.
const formatExp = (raw) => {
  const d = digitsOf(raw).slice(0, 4);
  return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
};

const label = { color: 'var(--color-text-secondary)' };
const box = { backgroundColor: 'var(--color-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text)' };

function YesNo({ id, question, hint, value, onChange, error }) {
  return (
    <fieldset className="mb-4" aria-describedby={error ? `${id}-err` : undefined}>
      <legend className="text-sm font-semibold mb-1" style={{ color: 'var(--color-text)' }}>
        {question} <span style={{ color: '#ef4444' }}>*</span>
      </legend>
      {hint && <p className="text-xs mt-0 mb-2" style={label}>{hint}</p>}
      <div className="flex gap-2">
        {[[true, 'Yes, the same'], [false, 'No, different']].map(([v, text]) => (
          <button key={String(v)} type="button" aria-pressed={value === v} onClick={() => onChange(v)}
            className="px-4 py-2 rounded-lg text-sm font-semibold border transition-colors"
            style={value === v
              ? { background: 'var(--color-primary-600)', color: '#fff', borderColor: 'var(--color-primary-600)' }
              : { background: 'transparent', color: 'var(--color-text)', borderColor: 'var(--color-border)' }}>
            {text}
          </button>
        ))}
      </div>
      {error && <p id={`${id}-err`} className="text-xs mt-1.5 mb-0" style={{ color: '#dc2626' }}>{error}</p>}
    </fieldset>
  );
}

function Field({ id, text, error, children }) {
  return (
    <div className="mb-4">
      <label htmlFor={id} className="block text-xs font-semibold mb-1" style={label}>
        {text} <span style={{ color: '#ef4444' }}>*</span>
      </label>
      {children}
      {error && <p className="text-xs mt-1.5 mb-0" style={{ color: '#dc2626' }}>{error}</p>}
    </div>
  );
}

export default function CardConfirmDialog({ open, customerName = '', mailingAddress = '', initial = null, onBack, onConfirm }) {
  const [v, setV] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const dialogRef = useRef(null);

  // Opening again after a refused sale brings back what was typed, so a
  // duplicate Reference No does not cost the closer the card number twice.
  useEffect(() => {
    if (!open) return undefined;
    setV(initial ? { ...EMPTY, ...initial } : EMPTY);
    setErrors({});
    const t = setTimeout(() => dialogRef.current?.focus(), 30);
    const onKey = (e) => { if (e.key === 'Escape') onBack(); };
    window.addEventListener('keydown', onKey);
    return () => { clearTimeout(t); window.removeEventListener('keydown', onKey); };
    // `initial` is read once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const set = (k, val) => { setV((s) => ({ ...s, [k]: val })); setErrors((e) => ({ ...e, [k]: '' })); };
  const card = validateCard({ number: v.card_number });
  const expDigits = digitsOf(v.exp);

  const check = () => {
    const e = {};
    if (v.name_same === null) e.name_same = 'Pick Yes or No.';
    if (v.name_same === false && v.name_on_card.trim().length < 2) e.name_on_card = 'Enter the name exactly as it is on the card.';
    if (v.billing_same === null) e.billing_same = 'Pick Yes or No.';
    if (v.billing_same === false && v.billing_address.trim().length < 5) e.billing_address = 'Enter the billing address of the card.';
    if (!card.digits) e.card_number = 'Enter the card number.';
    else if (!card.valid) e.card_number = 'This card number is not valid. Read it back to the customer.';
    if (expDigits.length !== 4) e.exp = 'Enter the expiry as MM/YY.';
    else {
      const x = validateExpiry(expDigits.slice(0, 2), expDigits.slice(2));
      if (!x.ok) e.exp = x.reason === 'Card is expired' ? 'This card has expired.' : 'Enter the expiry as MM/YY.';
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const confirm = () => {
    if (!check()) return;
    onConfirm(
      {
        name_same: v.name_same,
        name_on_card: v.name_same ? '' : v.name_on_card.trim(),
        billing_same: v.billing_same,
        billing_address: v.billing_same ? '' : v.billing_address.trim(),
        card_number: card.digits,
        exp_month: expDigits.slice(0, 2),
        exp_year: expDigits.slice(2),
      },
      v,   // the draft, as typed -- the form keeps it for a retry
    );
  };

  const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); confirm(); } };
  const inputCls = 'w-full px-3 py-2 rounded-lg text-sm outline-none focus:ring-2';
  const count = Object.values(errors).filter(Boolean).length;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-start justify-center p-4 overflow-y-auto"
      style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="ccd-title"
        className="relative w-full max-w-lg my-8 rounded-2xl outline-none"
        style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-xl)' }}>
        <div className="flex items-center gap-3 px-6 py-4 rounded-t-2xl" style={{ background: 'var(--gradient-sidebar)' }}>
          <div className="p-2 bg-white/20 rounded-xl"><CreditCard size={20} className="text-white" /></div>
          <div>
            <h2 id="ccd-title" className="text-lg font-bold text-white m-0">Confirm the card</h2>
            <p className="text-xs text-white/75 m-0">Confirm these with the customer before the sale is sent.</p>
          </div>
        </div>

        <div className="p-6">
          <YesNo id="ccd-name" value={v.name_same} onChange={(x) => set('name_same', x)} error={errors.name_same}
            question="Is the name on the card the same as the customer's name?"
            hint={customerName ? `Customer on this sale: ${customerName}` : ''} />
          {v.name_same === false && (
            <Field id="ccd-name-on-card" text="Name on the card" error={errors.name_on_card}>
              <input id="ccd-name-on-card" className={inputCls} style={box} maxLength={200} autoComplete="off"
                value={v.name_on_card} onChange={(e) => set('name_on_card', e.target.value)} onKeyDown={onEnter} />
            </Field>
          )}

          <YesNo id="ccd-bill" value={v.billing_same} onChange={(x) => set('billing_same', x)} error={errors.billing_same}
            question="Is the mailing address the same as the card's billing address?"
            hint={mailingAddress ? `Mailing address on this sale: ${mailingAddress}` : ''} />
          {v.billing_same === false && (
            <Field id="ccd-billing" text="Billing address of the card" error={errors.billing_address}>
              <input id="ccd-billing" className={inputCls} style={box} maxLength={200} autoComplete="off"
                value={v.billing_address} onChange={(e) => set('billing_address', e.target.value)} onKeyDown={onEnter} />
            </Field>
          )}

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <Field id="ccd-number" text="Card number" error={errors.card_number}>
                <input id="ccd-number" className={`${inputCls} font-mono`} style={box}
                  inputMode="numeric" autoComplete="off" spellCheck={false} placeholder="0000 0000 0000 0000"
                  value={formatCardNumber(v.card_number)} onChange={(e) => set('card_number', digitsOf(e.target.value).slice(0, 19))}
                  onKeyDown={onEnter} />
                {card.brand && !errors.card_number && (
                  <p className="text-xs mt-1.5 mb-0" style={label}>{card.brand}{card.valid ? ' - number looks right' : ''}</p>
                )}
              </Field>
            </div>
            <Field id="ccd-exp" text="Expiry (MM/YY)" error={errors.exp}>
              <input id="ccd-exp" className={`${inputCls} font-mono`} style={box}
                inputMode="numeric" autoComplete="off" placeholder="MM/YY" maxLength={5}
                value={formatExp(v.exp)} onChange={(e) => set('exp', digitsOf(e.target.value).slice(0, 4))} onKeyDown={onEnter} />
            </Field>
          </div>

          <div className="rounded-lg px-3 py-2.5 mb-5 flex items-start gap-2 text-xs"
            style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)' }}>
            <ShieldCheck size={15} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--color-success-600)' }} />
            <span>
              <b style={{ color: 'var(--color-text)' }}>Do not enter the CVV anywhere.</b> The card number is stored locked.
              After you send the sale you will not see it again; only compliance and support can.
            </span>
          </div>

          {count > 0 && (
            <p role="alert" className="text-xs font-semibold flex items-center gap-1.5 mt-0 mb-3" style={{ color: '#dc2626' }}>
              <AlertTriangle size={13} /> Fix {count} item{count === 1 ? '' : 's'} above.
            </p>
          )}

          <div className="flex items-center justify-end gap-2">
            <button type="button" onClick={onBack}
              className="px-4 py-2.5 rounded-xl text-sm font-semibold border"
              style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>
              Back to the form
            </button>
            <button type="button" onClick={confirm}
              className="px-6 py-2.5 rounded-xl text-sm font-bold text-white"
              style={{ background: 'var(--gradient-sidebar)', boxShadow: 'var(--shadow-md)' }}>
              Confirm and send
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
