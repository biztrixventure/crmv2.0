// ============================================================================
// usePaymentConfirm -- is the payment confirmation popup required, and which
// payment modes does it offer (mig 367-368).
//
// Config key `sales.payment_confirm`, edited by a superadmin in Business Rules
// -> Payment Confirmation:
//   { enabled, methods: [{ key, label, kind, enabled }] }
//   kind = card  (card number + expiry + billing address question)
//        | bank  (routing number + account number)
//        | other (a mode the superadmin added: free-text details)
//
// `resolvePaymentConfirm` is the TWIN of `settings()` in
// backend/utils/cardConfirm.js -- keep the two in step.
//   * Never saved, or unreadable            -> ON with Card + Bank account.
//   * A failed fetch                        -> the same. The requirement must
//     not vanish because one request failed.
//   * Switched on with every mode switched off -> OFF (nothing to ask).
//   * A mode's `optional` is true unless saved as a literal false.
// ============================================================================
import { useEffect, useState } from 'react';
import client from '../api/client';

export const PAYMENT_CONFIRM_KEY = 'sales.payment_confirm';
export const PAYMENT_KINDS = [
  { key: 'card', label: 'Card (number + expiry)' },
  { key: 'bank', label: 'Bank account (routing + account number)' },
  { key: 'other', label: 'Other (typed details)' },
];
export const DEFAULT_PAYMENT_METHODS = [
  { key: 'card', label: 'Card', kind: 'card', enabled: true, optional: true },
  { key: 'bank', label: 'Bank account', kind: 'bank', enabled: true, optional: true },
];

export const methodSlug = (s) => String(s || '').toLowerCase().trim()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

export function resolvePaymentConfirm(raw) {
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw);
  const list = ok && Array.isArray(raw.methods) ? raw.methods : null;
  const seen = new Set();
  const methods = (list || DEFAULT_PAYMENT_METHODS).map((m) => {
    const kind = ['card', 'bank', 'other'].includes(m?.kind) ? m.kind : 'other';
    const label = String(m?.label || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const key = methodSlug(m?.key || label);
    if (!key || !label || seen.has(key)) return null;
    seen.add(key);
    // optional (mig 369): the popup first asks "are there details to enter?"
    // and the closer may answer No. Every mode, unless saved as a literal false.
    return { key, label, kind, enabled: m.enabled !== false, optional: m.optional !== false };
  }).filter(Boolean);
  const use = methods.length ? methods : DEFAULT_PAYMENT_METHODS;
  const enabled = ok ? raw.enabled !== false : true;
  return { enabled: enabled && use.some((m) => m.enabled), methods: use };
}

const DEFAULT = resolvePaymentConfirm(null);
let _cache = null, _at = 0;
const TTL_MS = 30_000;

export function usePaymentConfirm() {
  const [cfg, setCfg] = useState(_cache || DEFAULT);

  useEffect(() => {
    if (_cache && Date.now() - _at < TTL_MS) { setCfg(_cache); return undefined; }
    let cancelled = false;
    client.get('business-config')
      .then((r) => {
        if (cancelled) return;
        _cache = resolvePaymentConfirm(r.data?.config?.[PAYMENT_CONFIRM_KEY]); _at = Date.now();
        setCfg(_cache);
      })
      .catch(() => { /* silent -> default (required) */ });
    return () => { cancelled = true; };
  }, []);

  return cfg;
}

export function clearPaymentConfirmCache() { _cache = null; _at = 0; }
