import { useState, useEffect } from 'react';
import { CreditCard, Plus, Trash2 } from 'lucide-react';
import ThemedSelect from '../../UI/Select';
import {
  PAYMENT_CONFIRM_KEY, PAYMENT_KINDS, DEFAULT_PAYMENT_METHODS,
  resolvePaymentConfirm, methodSlug, clearPaymentConfirmCache,
} from '../../../hooks/usePaymentConfirm';

// Business Rules -> Payment Confirmation (mig 367-368).
//
// ONE switch: is the payment confirmation popup required before a new sale is
// sent. And the list of payment modes the closer may pick from in it.
//
// A mode's TYPE decides which boxes the closer gets, and it is fixed once the
// mode exists: Card = number + expiry, Bank account = routing + account
// number, Other = typed details. Changing the type of a mode that sales were
// already keyed with would make those records read as something they are not,
// so a new type is a new mode.
//
// Removing or switching off a mode never touches a sale already keyed: each
// confirmation carries the mode's label as it was that day.
const blue = '#2563eb';

const PaymentConfirmRules = ({ config, onSave }) => {
  const [cfg, setCfg] = useState(() => resolveFor(config));
  const [draft, setDraft] = useState({ label: '', kind: 'other' });
  useEffect(() => { setCfg(resolveFor(config)); }, [config]);

  const push = (next) => {
    setCfg(next);
    clearPaymentConfirmCache();   // this browser's sale form follows at once
    onSave(PAYMENT_CONFIRM_KEY, next);
  };
  const setMethod = (i, patch) => push({ ...cfg, methods: cfg.methods.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  const remove = (i) => push({ ...cfg, methods: cfg.methods.filter((_, j) => j !== i) });

  const label = draft.label.replace(/\s+/g, ' ').trim();
  const key = methodSlug(label);
  const clash = !!key && cfg.methods.some((m) => m.key === key);
  const add = () => {
    if (!key || clash) return;
    push({ ...cfg, methods: [...cfg.methods, { key, label: label.slice(0, 60), kind: draft.kind, enabled: true, optional: true }] });
    setDraft({ label: '', kind: 'other' });
  };

  const anyOn = cfg.methods.some((m) => m.enabled);
  const card = { backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', borderTop: `3px solid ${blue}` };
  const kindLabel = (k) => PAYMENT_KINDS.find((x) => x.key === k)?.label || k;

  return (
    <div className="rounded-2xl overflow-hidden" style={card}>
      <div className="p-5">
        <div className="flex items-center gap-2 mb-1">
          <CreditCard size={18} style={{ color: blue }} />
          <h2 className="text-base font-bold text-text">Payment Confirmation</h2>
        </div>
        <p className="text-xs text-text-secondary mb-4 max-w-2xl leading-relaxed">
          Before a new sale is sent, the closer confirms the payment with the customer in a popup: how the customer is
          paying, whether the payer's name is the customer's, and the payment details. The CVV is never asked and never
          stored. Only compliance, the support desk and a superadmin can read what was entered.
        </p>

        <label className="flex items-start gap-3 p-3 rounded-xl cursor-pointer mb-5" style={{ background: 'var(--color-bg-secondary)' }}>
          <input type="checkbox" checked={cfg.enabled} className="w-4 h-4 mt-0.5" style={{ accentColor: blue }}
            onChange={(e) => push({ ...cfg, enabled: e.target.checked })} />
          <span>
            <span className="block text-sm font-semibold text-text">Require the payment confirmation on every new sale</span>
            <span className="block text-xs text-text-secondary mt-0.5">
              {cfg.enabled
                ? 'ON. A new sale cannot be sent until the popup is filled in.'
                : 'OFF. Sales are sent straight away and no payment details are asked or stored.'}
            </span>
          </span>
        </label>

        {cfg.enabled && !anyOn && (
          <p role="alert" className="text-xs font-semibold mb-4" style={{ color: '#b45309' }}>
            Every payment mode is switched off, so the popup has nothing to ask and will not show. Switch one on.
          </p>
        )}

        <h3 className="text-sm font-bold text-text mb-2">Payment modes</h3>
        <div className="space-y-2">
          <div className="grid grid-cols-[1fr_1.2fr_60px_110px_auto] gap-2 px-1 text-[11px] font-bold uppercase tracking-wide text-text-tertiary">
            <span>Name the closer sees</span><span>What it asks for</span><span>On</span><span>Closer may answer No</span><span />
          </div>
          {cfg.methods.map((m, i) => (
            <div key={`${m.key}:${m.label}`} className="grid grid-cols-[1fr_1.2fr_60px_110px_auto] gap-2 items-center p-2 rounded-xl"
              style={{ background: 'var(--color-bg-secondary)' }}>
              <input type="text" defaultValue={m.label} maxLength={60} aria-label={`Name of payment mode ${m.label}`}
                className="input text-sm py-1"
                onBlur={(e) => {
                  const next = e.target.value.replace(/\s+/g, ' ').trim();
                  if (next && next !== m.label) setMethod(i, { label: next }); else e.target.value = m.label;
                }} />
              <span className="text-xs text-text-secondary">{kindLabel(m.kind)}</span>
              <label className="flex items-center justify-center cursor-pointer">
                <input type="checkbox" checked={m.enabled} aria-label={`${m.label} on`}
                  onChange={(e) => setMethod(i, { enabled: e.target.checked })}
                  className="w-4 h-4" style={{ accentColor: blue }} />
              </label>
              <label className="flex items-center justify-center cursor-pointer"
                title="The popup first asks whether there are details to enter. No = the sale goes with nothing else entered.">
                <input type="checkbox" checked={!!m.optional} aria-label={`Closer may answer No for ${m.label}`}
                  onChange={(e) => setMethod(i, { optional: e.target.checked })}
                  className="w-4 h-4" style={{ accentColor: blue }} />
              </label>
              <button type="button" onClick={() => remove(i)} disabled={cfg.methods.length <= 1}
                className="p-1.5 rounded disabled:opacity-40" style={{ color: '#ef4444' }}
                aria-label={`Remove ${m.label}`} title="Remove. Sales already keyed with it keep their record.">
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>

        <div className="mt-4 p-3 rounded-xl" style={{ border: '1px dashed var(--color-border)' }}>
          <p className="text-xs font-semibold text-text mt-0 mb-2">Add a payment mode</p>
          <div className="grid grid-cols-[1fr_1.2fr_auto] gap-2 items-center">
            <input type="text" value={draft.label} maxLength={60} placeholder="e.g. Cheque, Zelle, Money order"
              aria-label="Name of the new payment mode" className="input text-sm py-1"
              onChange={(e) => setDraft({ ...draft, label: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
            <ThemedSelect value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}
              className="input text-sm py-1" aria-label="What the new payment mode asks for">
              {PAYMENT_KINDS.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
            </ThemedSelect>
            <button type="button" onClick={add} disabled={!key || clash}
              className="inline-flex items-center gap-1.5 text-sm font-semibold px-3 py-1.5 rounded-lg disabled:opacity-50"
              style={{ color: '#1d4ed8', background: 'color-mix(in srgb, #2563eb 14%, transparent)' }}>
              <Plus size={14} /> Add
            </button>
          </div>
          {clash && <p className="text-xs mt-2 mb-0" style={{ color: '#dc2626' }}>A payment mode with this name already exists.</p>}
        </div>

        <p className="text-[11px] mt-4 mb-0" style={{ color: 'var(--color-text-tertiary)' }}>
          "Closer may answer No": the popup first asks whether there are payment details to enter.
          Yes brings the usual boxes; No sends the sale with nothing else entered. Untick it for a mode to make
          its details required. Every change here is saved as you make it. A closer's open sale form picks it up within about 30 seconds.
          Card and bank account numbers are stored locked; a typed "Other" detail is refused if it contains a card number.
        </p>

        <button type="button" onClick={() => push({ enabled: true, methods: DEFAULT_PAYMENT_METHODS })}
          className="mt-4 text-xs font-semibold px-3 py-1.5 rounded-lg"
          style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}>
          Reset to defaults
        </button>
      </div>
    </div>
  );
};

// The page shows what was SAVED, not the effective answer: "switched on with
// every mode off" must still show the switch as on, with the warning under it.
function resolveFor(config) {
  const raw = config?.[PAYMENT_CONFIRM_KEY];
  const r = resolvePaymentConfirm(raw);
  const savedOn = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.enabled !== false : true;
  return { enabled: savedOn, methods: r.methods };
}

export default PaymentConfirmRules;
