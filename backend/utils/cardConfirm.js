// ============================================================================
// cardConfirm -- the card confirmation a closer fills in before a sale is sent
// to compliance (mig 367).
//
// Three answers: is the name on the card the customer's, is the mailing
// address the billing address, and the card number + expiry. NEVER a CVV:
// `clean()` refuses a payload that carries one, so a future form cannot start
// sending it by accident.
//
// THE NUMBER NEVER TOUCHES `sales`. That table is read by every role, exported
// and snapshotted by the audit trigger. It goes to `sale_card_confirmations`,
// encrypted here with AES-256-GCM, the sale id bound in as additional data so
// a ciphertext copied onto another row does not open.
//
// THE KEY: `CARD_CONFIRM_KEY` in the environment (64 hex characters) when it is
// set -- then the database alone cannot open a number. Without it a key is
// generated once and kept in `app_secrets` (service-role only), so the feature
// works on the day it ships. Each row records which key locked it (`key_id`),
// so setting the environment key later does not orphan the rows written before.
//
// Nothing here ever logs a number, and nothing here may throw into a sale:
// `save()` swallows every error and answers false.
//
// PAYMENT MODES (mig 368). A card is not the only way a customer pays. Each
// confirmation has a KIND, and the kind decides which boxes exist:
//   card   card number + expiry + the billing-address question
//   bank   routing number (9 digits, in the clear: it names a bank, not a
//          person) + account number (locked exactly like a card number)
//   other  a mode the superadmin added (Cheque, Zelle ...): free-text details
// The table and the payload key keep their first names (`sale_card_
// confirmations`, `card_confirmation`, `card_enc` = whichever number is the
// secret one) because browsers on the previous build still send them.
//
// THE SWITCH lives in business_config `sales.payment_confirm` (Business Rules
// -> Payment Confirmation): `{ enabled, methods:[{key,label,kind,enabled}] }`.
// `settings()` is the one reader; the frontend twin is hooks/usePaymentConfirm.js.
// ============================================================================
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');

const TABLE = 'sale_card_confirmations';
const VIEWS = 'sale_card_views';
const SECRET_NAME = 'card_confirm.key';
const TEXT_MAX = 200;
const CONFIG_KEY = 'sales.payment_confirm';
const KINDS = ['card', 'bank', 'other'];
const DEFAULT_METHODS = [
  { key: 'card', label: 'Card', kind: 'card', enabled: true, optional: true },
  { key: 'bank', label: 'Bank account', kind: 'bank', enabled: true, optional: true },
];
const slug = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

// The setting as the app uses it. Never saved = ON with the default modes
// (that is how the popup shipped). A malformed value falls back the same way,
// so a bad save can never silently switch the requirement off.
function settings(raw) {
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw);
  const list = ok && Array.isArray(raw.methods) ? raw.methods : null;
  const seen = new Set();
  const methods = (list || DEFAULT_METHODS).map((m) => {
    const kind = KINDS.includes(m?.kind) ? m.kind : 'other';
    const label = String(m?.label || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const key = slug(m?.key || label);
    if (!key || !label || seen.has(key)) return null;
    seen.add(key);
    // optional (mig 369): the popup first asks "are there details to enter?"
    // and the closer may answer No. That is how EVERY mode works unless a
    // superadmin unticks it for a mode (a literal false = must be entered).
    return { key, label, kind, enabled: m.enabled !== false, optional: m.optional !== false };
  }).filter(Boolean);
  const use = methods.length ? methods : DEFAULT_METHODS;
  const enabled = ok ? raw.enabled !== false : true;
  // Switched on with every mode off has nothing to ask: that is OFF.
  return { enabled: enabled && use.some((m) => m.enabled), methods: use };
}

// ── pure helpers ─────────────────────────────────────────────────────────────
const digitsOf = (s) => String(s == null ? '' : s).replace(/\D/g, '');

function luhnValid(d) {
  if (!d || d.length < 12) return false;
  let sum = 0, alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = +d[i];
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

const BRANDS = [
  ['American Express', /^3[47]/],
  ['Diners Club', /^(36|38|30[0-5])/],
  ['Mastercard', /^(5[1-5]|2[2-7])/],
  ['Visa', /^4/],
  ['Discover', /^(6011|65|64[4-9]|622)/],
  ['JCB', /^35(2[89]|[3-8])/],
];
const brandOf = (d) => (BRANDS.find(([, re]) => re.test(d)) || [null])[0];

// US bank routing number: 9 digits with the ABA checksum (weights 3, 7, 1).
function routingValid(d) {
  if (!/^\d{9}$/.test(d || '')) return false;
  const w = [3, 7, 1, 3, 7, 1, 3, 7, 1];
  return d.split('').reduce((sum, c, i) => sum + (+c) * w[i], 0) % 10 === 0 && d !== '000000000';
}

const text = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);

// A boolean that was really answered. `undefined` / '' is "not answered".
const yesNo = (v) => (v === true || v === 'true' || v === 'yes') ? true
  : (v === false || v === 'false' || v === 'no') ? false : null;

// Free text must not become a second place a card number lives.
const holdsCardNumber = (s) => (String(s).match(/\d[\d -]{11,}\d/g) || [])
  .some((run) => { const d = digitsOf(run); return d.length >= 13 && d.length <= 19 && luhnValid(d); });

// Validate what the browser sent. `now` is injectable for tests.
// Answers { ok:true, value } or { ok:false, error }.
function clean(input, now = new Date()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Card confirmation is missing.' };
  if (Object.keys(input).some((k) => /cvv|cvc|cv2|cid|security/i.test(k))) {
    return { ok: false, error: 'The CVV must never be sent or stored.' };
  }

  const kind = input.kind == null || input.kind === '' ? 'card' : String(input.kind);
  if (!KINDS.includes(kind)) return { ok: false, error: 'Pick how the customer is paying.' };
  const methodLabel = text(input.method_label).slice(0, 60) || { card: 'Card', bank: 'Bank account', other: 'Other' }[kind];
  const methodKey = slug(input.method || kind) || kind;

  // mig 369: the closer answered "No, nothing to enter". Only the mode is
  // recorded -- no name question, no number. Whether THIS mode may be skipped
  // is the caller's check (`maySkip`): it needs the company's setting.
  if (input.number_given === false || input.number_given === 'false') {
    if (holdsCardNumber(methodLabel)) return { ok: false, error: 'Put the card number in the card number box only.' };
    return {
      ok: true,
      value: {
        kind, method_key: methodKey, method_label: methodLabel, number_given: false,
        name_same: null, name_on_card: null, billing_same: null, billing_address: null,
        number: null, last4: null, brand: null, exp_month: null, exp_year: null,
        routing_number: null, payment_details: null,
      },
    };
  }

  const nameSame = yesNo(input.name_same);
  if (nameSame === null) return { ok: false, error: 'Answer whether the payer is the same as the customer.' };
  const nameOnCard = nameSame ? null : text(input.name_on_card);
  if (!nameSame && nameOnCard.length < 2) return { ok: false, error: 'Enter the name of the payer.' };

  // The billing address belongs to a card. The other modes are not asked.
  let billingSame = null, billingAddress = null;
  if (kind === 'card') {
    billingSame = yesNo(input.billing_same);
    if (billingSame === null) return { ok: false, error: 'Answer whether the mailing address is the same as the billing address.' };
    billingAddress = billingSame ? null : text(input.billing_address);
    if (!billingSame && billingAddress.length < 5) return { ok: false, error: 'Enter the billing address.' };
  }

  const details = kind === 'other' ? text(input.payment_details) : null;
  if (kind === 'other' && details.length < 3) return { ok: false, error: 'Enter the payment details.' };

  if ([nameOnCard, billingAddress, details, methodLabel].some((s) => s && holdsCardNumber(s))) {
    return { ok: false, error: 'Put the card number in the card number box only.' };
  }

  const base = {
    kind, method_key: methodKey, method_label: methodLabel, number_given: true,
    name_same: nameSame, name_on_card: nameOnCard || null,
    billing_same: billingSame, billing_address: billingAddress || null,
    number: null, last4: null, brand: null, exp_month: null, exp_year: null,
    routing_number: null, payment_details: details || null,
  };

  if (kind === 'other') return { ok: true, value: base };

  if (kind === 'bank') {
    const routing = digitsOf(input.routing_number);
    if (!routingValid(routing)) return { ok: false, error: 'The routing number is not valid. It is 9 digits; check it with the customer.' };
    const account = digitsOf(input.account_number);
    if (account.length < 4 || account.length > 17) return { ok: false, error: 'The account number is not valid. Check it with the customer.' };
    return { ok: true, value: { ...base, number: account, last4: account.slice(-4), routing_number: routing } };
  }

  const number = digitsOf(input.card_number);
  if (number.length < 13 || number.length > 19 || !luhnValid(number)) {
    return { ok: false, error: 'The card number is not valid. Check it with the customer.' };
  }

  const month = parseInt(input.exp_month, 10);
  let year = parseInt(input.exp_year, 10);
  if (!(month >= 1 && month <= 12)) return { ok: false, error: 'The expiry month is not valid.' };
  if (Number.isNaN(year)) return { ok: false, error: 'The expiry year is not valid.' };
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2100) return { ok: false, error: 'The expiry year is not valid.' };
  // A card is good through the LAST day of its month. The floor works US
  // hours, so "this month" is read five hours behind UTC: a card must not
  // read as expired on the evening of its last day.
  const local = new Date(now.getTime() - 5 * 3600 * 1000);
  const cur = local.getUTCFullYear() * 12 + local.getUTCMonth();
  if (year * 12 + (month - 1) < cur) return { ok: false, error: 'This card has expired.' };

  return {
    ok: true,
    value: { ...base, number, last4: number.slice(-4), brand: brandOf(number), exp_month: month, exp_year: year },
  };
}

// Who may READ a confirmation. The closer who typed it is not in this list.
function canView(role, { supportManager = false } = {}) {
  return role === 'superadmin' || role === 'compliance_manager' || role === 'support_agent' || !!supportManager;
}

// ── encryption ───────────────────────────────────────────────────────────────
function seal(number, saleId, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(saleId)));
  const ct = Buffer.concat([c.update(String(number), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}

function open(sealed, saleId, key) {
  const [v, iv, tag, ct] = String(sealed || '').split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('unreadable');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(String(saleId)));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

const parseKey = (hex) => (/^[0-9a-f]{64}$/i.test(String(hex || '').trim()) ? Buffer.from(String(hex).trim(), 'hex') : null);

let dbKey = null;
async function loadDbKey(create) {
  if (dbKey) return dbKey;
  const read = async () => {
    const { data } = await supabaseAdmin.from('app_secrets').select('value').eq('key', SECRET_NAME).maybeSingle();
    return parseKey(data?.value);
  };
  let key = await read();
  if (!key && create) {
    // Insert, never upsert: two instances starting together must end up with
    // ONE key. The loser's insert fails on the primary key and it reads the winner's.
    await supabaseAdmin.from('app_secrets').insert({ key: SECRET_NAME, value: crypto.randomBytes(32).toString('hex') });
    key = await read();
  }
  if (key) dbKey = key;
  return key;
}

// The key to lock a NEW row with.
async function writeKey() {
  const env = parseKey(process.env.CARD_CONFIRM_KEY);
  if (env) return { id: 'env', key: env };
  const key = await loadDbKey(true);
  return key ? { id: 'db', key } : null;
}

// The key a stored row was locked with.
async function keyFor(id) {
  if (id === 'env') return parseKey(process.env.CARD_CONFIRM_KEY);
  if (id === 'db') return loadDbKey(false);
  return null;
}

// ── storage ──────────────────────────────────────────────────────────────────
// One row per sale created (a multi-car submit is one card, several sales).
// Never throws: a sale that is already saved must not fail on this.
async function save(saleIds, value, actorId) {
  try {
    const ids = (saleIds || []).filter(Boolean);
    if (!ids.length || !value) return false;
    // A mode with no number (kind 'other') locks nothing and needs no key.
    const k = value.number ? await writeKey() : null;
    if (value.number && !k) { logger.warn('CARD_CONFIRM', 'no key available -- confirmation not stored'); return false; }
    const kind = value.kind || 'card';
    const rows = ids.map((id) => ({
      sale_id: id,
      name_same: value.name_same, name_on_card: value.name_on_card,
      billing_same: value.billing_same, billing_address: value.billing_address,
      card_enc: k ? seal(value.number, id, k.key) : null, key_id: k ? k.id : null,
      card_last4: value.last4, card_brand: value.brand,
      exp_month: value.exp_month, exp_year: value.exp_year,
      confirmed_by: actorId || null,
      // mig 368. Always written, a card included: an upsert over an older row
      // of another kind must not keep that row's kind.
      kind, method_key: value.method_key || kind, method_label: value.method_label || null,
      routing_number: value.routing_number || null, payment_details: value.payment_details || null,
      // mig 369. Always written, for the same reason as `kind`.
      number_given: value.number_given !== false,
    }));
    let { error } = await supabaseAdmin.from(TABLE).upsert(rows, { onConflict: 'sale_id' });
    const missingCol = (e) => e && (e.code === '42703' || e.code === 'PGRST204');
    // Backend ahead of mig 369: a full confirmation needs no `number_given`
    // (the column's absence means true). A "No" answer cannot be stored there.
    if (missingCol(error) && value.number_given !== false) {
      rows.forEach((r) => { delete r.number_given; });
      ({ error } = await supabaseAdmin.from(TABLE).upsert(rows, { onConflict: 'sale_id' }));
    }
    // Backend ahead of mig 368: those columns are not there yet. A card needs
    // none of them, so it is stored the 367 way instead of being lost.
    if (missingCol(error) && kind === 'card' && value.number_given !== false) {
      const old = rows.map(({ kind: _k, method_key: _m, method_label: _l, routing_number: _r, payment_details: _d, ...rest }) => rest);
      ({ error } = await supabaseAdmin.from(TABLE).upsert(old, { onConflict: 'sale_id' }));
    }
    if (error) { logger.warn('CARD_CONFIRM', `store failed: ${error.code || ''} ${error.message}`); return false; }
    return true;
  } catch (e) {
    logger.warn('CARD_CONFIRM', `store failed: ${e.message}`);
    return false;
  }
}

const BASE_COLS = 'sale_id, name_same, name_on_card, billing_same, billing_address, card_last4, card_brand, exp_month, exp_year, confirmed_by, created_at';
const COLS_368 = `${BASE_COLS}, kind, method_key, method_label, routing_number, payment_details`;
const SUMMARY_COLS = `${COLS_368}, number_given`;

// What a viewer sees first: everything except the number. null = none on file.
async function summary(saleId) {
  let { data, error } = await supabaseAdmin.from(TABLE).select(SUMMARY_COLS).eq('sale_id', saleId).maybeSingle();
  // Backend ahead of mig 369, then of mig 368: fall back one step at a time.
  // Without 368 every row is a card; without 369 every row has its details.
  if (error && error.code === '42703') {
    ({ data, error } = await supabaseAdmin.from(TABLE).select(COLS_368).eq('sale_id', saleId).maybeSingle());
  }
  if (error && error.code === '42703') {
    ({ data, error } = await supabaseAdmin.from(TABLE).select(BASE_COLS).eq('sale_id', saleId).maybeSingle());
  }
  if (error || !data) return null;
  data = { kind: 'card', method_label: 'Card', number_given: true, ...data };
  if (!data.method_label) data.method_label = 'Card';
  let by = null;
  if (data.confirmed_by) {
    const { data: p } = await supabaseAdmin.from('user_profiles')
      .select('first_name, last_name').eq('user_id', data.confirmed_by).maybeSingle();
    by = `${p?.first_name || ''} ${p?.last_name || ''}`.trim() || null;
  }
  return { ...data, confirmed_by_name: by };
}

// The full number. THE LOG LINE IS WRITTEN FIRST: no record, no number.
async function reveal(saleId, viewer) {
  const { data, error } = await supabaseAdmin.from(TABLE).select('card_enc, key_id').eq('sale_id', saleId).maybeSingle();
  if (error || !data) return { ok: false, status: 404, error: 'No payment confirmation on this sale.' };
  if (!data.card_enc) return { ok: false, status: 404, error: 'This payment mode has no number to show.' };
  const { error: logErr } = await supabaseAdmin.from(VIEWS)
    .insert({ sale_id: saleId, viewer_id: viewer.id, viewer_role: viewer.role || null });
  if (logErr) return { ok: false, status: 500, error: 'Could not record this view, so the number was not shown.' };
  try {
    const key = await keyFor(data.key_id);
    if (!key) return { ok: false, status: 500, error: 'The key for this card is not available on the server.' };
    return { ok: true, number: open(data.card_enc, saleId, key) };
  } catch (e) {
    logger.warn('CARD_CONFIRM', `open failed for sale ${saleId}: ${e.message}`);
    return { ok: false, status: 500, error: 'This card number could not be opened.' };
  }
}

// The setting in force for this company. One read, cached by businessConfig.
// Anything that goes wrong reads as the default.
async function load(companyId) {
  try {
    const { getConfig } = require('./businessConfig');
    return settings(await getConfig(companyId, CONFIG_KEY, null));
  } catch (_) { return settings(null); }
}

// Is the popup required right now, for this company?
async function isEnabled(companyId) { return (await load(companyId)).enabled; }

// May a cleaned value that says "No, nothing to enter" be accepted? Only for
// a mode that is switched on and not marked "must be entered". A full
// confirmation always may.
function maySkip(cfg, value) {
  if (!value || value.number_given !== false) return true;
  return (cfg?.methods || []).some((m) => m.key === value.method_key && m.enabled && m.optional);
}

module.exports = {
  clean, canView, save, summary, reveal, seal, open, luhnValid, brandOf, holdsCardNumber,
  routingValid, settings, isEnabled, load, maySkip, CONFIG_KEY, DEFAULT_METHODS,
};
