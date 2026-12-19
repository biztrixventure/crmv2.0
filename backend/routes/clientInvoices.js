// ============================================================================
// /api/client-invoices -- the Client Invoices report (mig 374). SUPERADMIN ONLY.
//
// The list is not stored. It is every policy where BOTH are true:
//   - the 1st Monthly Status is Approved (first_monthly_steps, step 'final'), and
//   - support marked the payment as charged (support_payment_charged, mig 373).
// "Charged date" is the day the status became Approved (done_at, US Eastern).
//
// The only thing written here is the invoice mark: sent or not, and the date
// (client_invoice_marks). It never changes a sale.
//
//   GET  /        every row, the browser filters and sorts (hundreds of rows)
//   POST /mark    { sale_ids: [...], invoice_sent: bool, invoice_date?: 'YYYY-MM-DD' }
//                 one sale or many -- the same call
// ============================================================================
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { isSuperAdmin } = require('../models/helpers');
const { PAID_KEYS } = require('../utils/firstMonthly');

const router = express.Router();

const CHUNK = 200;
const MARK_MAX = 5000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// A timestamp's day in US Eastern, as YYYY-MM-DD (the desk's day everywhere).
const etDay = (ts) => {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
};
const realDay = (s) => {
  if (!ISO_DAY.test(String(s || ''))) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const fullName = (p) => (p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() || null : null);
const chunks = (arr) => {
  const out = [];
  for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK));
  return out;
};
// Read a table for a list of ids, a chunk at a time (an IN list in a URL).
async function byIds(table, cols, col, ids, extra) {
  const rows = [];
  for (const part of chunks(ids)) {
    let q = supabaseAdmin.from(table).select(cols).in(col, part);
    if (extra) q = extra(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data || []));
  }
  return rows;
}

router.use(asyncHandler(async (req, res, next) => {
  if (!(await isSuperAdmin(req.user.id))) return res.status(403).json({ error: 'Superadmin access required' });
  next();
}));

router.get('/', asyncHandler(async (req, res) => {
  // 1. Every policy support marked as charged. Advance by the rows RECEIVED.
  const charged = {};
  for (let from = 0; ;) {
    const { data, error } = await supabaseAdmin.from('support_payment_charged')
      .select('sale_id, updated_by, updated_at').eq('charged', true)
      .order('sale_id', { ascending: true }).range(from, from + 999);
    if (error) return res.status(500).json({ error: error.message });
    (data || []).forEach((r) => { charged[r.sale_id] = r; });
    if (!data || data.length === 0) break;
    from += data.length;
  }
  const chargedIds = Object.keys(charged);
  if (!chargedIds.length) return res.json({ rows: [] });

  // 2. Of those, the ones whose 1st Monthly Status is Approved.
  const steps = await byIds('first_monthly_steps', 'sale_id, result, done_at, agent_id, source', 'sale_id', chargedIds,
    (q) => q.eq('step', 'final').in('result', PAID_KEYS));
  const stepBySale = {};
  steps.forEach((s) => { stepBySale[s.sale_id] = s; });
  const ids = Object.keys(stepBySale);
  if (!ids.length) return res.json({ rows: [] });

  // 3. The policies themselves. Columns named; the discount is one form key.
  const sales = await byIds('sales',
    'id, sale_date, customer_name, customer_phone, client_name, down_payment, status, fronter_id, closer_id, company_id, transfer_id, policy_number, reference_no, discount:form_data->>clientdiscount',
    'id', ids);

  // 4. Names. A sale with no fronter_id takes the fronter from its transfer.
  const needTransfer = [...new Set(sales.filter((s) => !s.fronter_id && s.transfer_id).map((s) => s.transfer_id))];
  const transferBy = {};
  if (needTransfer.length) {
    (await byIds('transfers', 'id, created_by', 'id', needTransfer)).forEach((t) => { transferBy[t.id] = t.created_by; });
  }
  const fronterOf = (s) => s.fronter_id || transferBy[s.transfer_id] || null;
  const userIds = [...new Set(sales.flatMap((s) => [s.closer_id, fronterOf(s), stepBySale[s.id]?.agent_id]).filter(Boolean))];
  const companyIds = [...new Set(sales.map((s) => s.company_id).filter(Boolean))];
  const [profiles, companies, marks] = await Promise.all([
    userIds.length ? byIds('user_profiles', 'user_id, first_name, last_name', 'user_id', userIds) : [],
    companyIds.length ? byIds('companies', 'id, name', 'id', companyIds) : [],
    byIds('client_invoice_marks', 'sale_id, invoice_sent, invoice_date, updated_by, updated_at', 'sale_id', ids),
  ]);
  const pMap = {}; profiles.forEach((p) => { pMap[p.user_id] = p; });
  const cMap = {}; companies.forEach((c) => { cMap[c.id] = c.name; });
  const mMap = {}; marks.forEach((m) => { mMap[m.sale_id] = m; });

  const num = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(String(v).replace(/[$,\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  };

  const rows = sales.map((s) => {
    const st = stepBySale[s.id];
    const m = mMap[s.id];
    return {
      sale_id: s.id,
      policy_date: s.sale_date || null,
      charged_date: etDay(st.done_at),
      charged_by: st.agent_id ? fullName(pMap[st.agent_id]) : (st.source === 'file' ? 'Uploaded report' : null),
      cli: s.customer_phone || '',
      customer_name: s.customer_name || '',
      client_name: s.client_name || '',
      dp_amount: num(s.down_payment),
      discount: num(s.discount),
      fronter_name: fullName(pMap[fronterOf(s)]) || '',
      closer_name: fullName(pMap[s.closer_id]) || '',
      company_name: cMap[s.company_id] || '',
      policy_number: s.policy_number || '',
      reference_no: s.reference_no || '',
      policy_status: s.status,
      invoice_sent: !!(m && m.invoice_sent),
      invoice_date: m && m.invoice_sent ? m.invoice_date : null,
    };
  });
  rows.sort((a, b) => String(b.charged_date || '').localeCompare(String(a.charged_date || ''))
    || String(b.policy_date || '').localeCompare(String(a.policy_date || '')));
  res.json({ rows });
}));

router.post('/mark', asyncHandler(async (req, res) => {
  const raw = Array.isArray(req.body.sale_ids) ? req.body.sale_ids : [];
  const ids = [...new Set(raw.map(String).filter((x) => UUID.test(x)))];
  if (!ids.length) return res.status(400).json({ error: 'Pick at least one policy.' });
  if (ids.length > MARK_MAX) return res.status(400).json({ error: `At most ${MARK_MAX} policies at a time.` });
  if (typeof req.body.invoice_sent !== 'boolean') return res.status(400).json({ error: 'Say whether the invoice was sent.' });
  const sent = req.body.invoice_sent;

  let date = null;
  if (sent) {
    date = req.body.invoice_date ? String(req.body.invoice_date) : etDay(new Date());
    if (!realDay(date)) return res.status(400).json({ error: 'The invoice date is not a real date.' });
  }

  // Only policies that are ON the report may be marked: charged by support and
  // 1st Monthly Status Approved. An id from anywhere else is ignored.
  const chargedRows = await byIds('support_payment_charged', 'sale_id', 'sale_id', ids, (q) => q.eq('charged', true));
  const chargedIds = chargedRows.map((r) => r.sale_id);
  const okRows = chargedIds.length
    ? await byIds('first_monthly_steps', 'sale_id', 'sale_id', chargedIds, (q) => q.eq('step', 'final').in('result', PAID_KEYS))
    : [];
  const okIds = [...new Set(okRows.map((r) => r.sale_id))];
  if (!okIds.length) return res.status(400).json({ error: 'None of those policies is on the invoice report.' });

  const now = new Date().toISOString();
  for (const part of chunks(okIds)) {
    const { error } = await supabaseAdmin.from('client_invoice_marks').upsert(
      part.map((sale_id) => ({ sale_id, invoice_sent: sent, invoice_date: date, updated_by: req.user.id, updated_at: now })),
      { onConflict: 'sale_id' });
    if (error) return res.status(500).json({ error: error.message });
  }
  res.json({ ok: true, updated: okIds.length, skipped: ids.length - okIds.length, invoice_sent: sent, invoice_date: date });
}));

module.exports = router;
