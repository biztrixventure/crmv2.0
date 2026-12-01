// ============================================================================
// utils/supportReports.js -- the client's payment reports, uploaded (mig 361).
//
// A client's payment processor sends two spreadsheets:
//   Payment Transactions -- one row per charge attempt: APPROVED or DECLINED,
//                           with the decline code and reason.
//   Delinquent           -- one row per policy that is behind: days late, what
//                           is due, the last decline message.
// Both name the policy by the CLIENT's Policy Number, which is
// sales.policy_number (form field PolicyNumber). That is the only join.
//
// The browser reads the spreadsheet and posts its rows as plain objects; this
// file turns them into typed rows (pure, tested) and applies them.
//
// What an upload does:
//   payment    -> every row is kept (support_payment_txns, re-uploading the
//                 same file adds nothing), and each matched policy's
//                 1st Monthly Status is filled from it, marked source='file'.
//   delinquent -> the seller's current list is REPLACED: a policy that is no
//                 longer in the report is no longer delinquent.
// The sale itself is never changed -- the support desk never does (mig 357).
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const fm = require('./firstMonthly');

const MAX_ROWS = 5000;

// "Policy Number" / "policy_number" / "POLICYNUMBER" -> "policynumber"
const normKey = (k) => String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const normRow = (row) => {
  const out = {};
  Object.entries(row || {}).forEach(([k, v]) => { out[normKey(k)] = v; });
  return out;
};
const text = (v, max = 300) => (v === null || v === undefined ? '' : String(v).replace(/[\t\r\n]+/g, ' ').trim().slice(0, max));
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (!s || Number.isNaN(Number(s))) return null;
  return Number(s);
};
const int = (v) => { const n = num(v); return n === null ? null : Math.trunc(n); };
// The card's LAST FOUR digits, so an agent can tell the customer which card was
// declined (mig 362). A spreadsheet reads "0394" as the number 394, so short
// values are padded back. Anything longer than four digits is refused outright:
// a full card number must never be stored, whatever the report puts there.
const last4 = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  return d && d.length <= 4 ? d.padStart(4, '0') : '';
};

// Any of the shapes a spreadsheet date arrives in -> 'YYYY-MM-DD', or null.
// The reports write a wall-clock day ("2026-11-27 02:00:00.000"); the day is
// taken as written, no time zone is applied.
function toDay(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 90000) {       // Excel serial day
    return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

// Which report is this? Decided from the columns, never from the file name.
function detectKind(rows) {
  const keys = new Set();
  (rows || []).slice(0, 5).forEach(r => Object.keys(normRow(r)).forEach(k => keys.add(k)));
  if (!keys.has('policynumber')) return null;
  if (keys.has('approvalstatus') && keys.has('transactiondate')) return 'payment';
  if (keys.has('daysdelinquent')) return 'delinquent';
  return null;
}

function parsePayment(rows) {
  const out = [];
  (rows || []).forEach(raw => {
    const r = normRow(raw);
    const policy = text(r.policynumber, 60).toUpperCase();
    const day = toDay(r.transactiondate);
    if (!policy || !day) return;
    out.push({
      policy_number: policy,
      account_number: text(r.accountnumber, 60),
      customer_name: text(r.customername, 160),
      seller: text(r.sellernumber, 60),
      amount: num(r.paymentamount) ?? 0,
      txn_date: day,
      payment_type: text(r.paymenttype, 40),
      approval_status: text(r.approvalstatus, 40).toUpperCase(),
      decline_code: text(r.declinecode, 20),
      decline_reason: text(r.declinereason, 200),
      payments_made: int(r.paymentsmade),
      card_last4: last4(r.creditcardlast4),
    });
  });
  return out;
}

function parseDelinquent(rows) {
  const by = new Map();                       // one row per policy; the last one wins
  (rows || []).forEach(raw => {
    const r = normRow(raw);
    const policy = text(r.policynumber, 60).toUpperCase();
    if (!policy) return;
    by.set(policy, {
      policy_number: policy,
      account_number: text(r.accountnumber, 60),
      customer_name: text(r.customername, 160),
      seller: text(r.sellingagent, 120),
      days_delinquent: int(r.daysdelinquent),
      next_due_date: toDay(r.nextduedate),
      total_due: num(r.currenttotaldue),
      due_amount: num(r.currentdueamount),
      ledger_balance: num(r.ledgerbalance),
      payments_made: int(r.paymentsmade),
      payments_remaining: int(r.paymentsremaining),
      payment_method: text(r.paymentmethod, 40),
      administrator: text(r.administrator, 120),
      decline_code: text(r.declineresponsecode, 20),
      decline_message: text(r.declinemessage, 200),
      decline_status: text(r.declinestatus, 40),
      cancellation_date: toDay(r.cancellationdate),
    });
  });
  return [...by.values()];
}

// The charge that answers "what happened to the FIRST monthly payment".
// Only first-payment rows count (Payments Made 0 or 1, or not stated). Money
// in is a fact, so any approval wins; otherwise the latest decline.
function firstMonthlyVerdict(txns) {
  const first = (txns || []).filter(t => t.payments_made === null || t.payments_made === undefined || t.payments_made <= 1);
  if (!first.length) return null;
  const byDate = (a, b) => String(b.txn_date).localeCompare(String(a.txn_date));
  const approved = first.filter(t => t.approval_status === 'APPROVED').sort(byDate)[0];
  const t = approved || [...first].sort(byDate)[0];
  const result = fm.finalKeyFromFile(t.approval_status, t.decline_reason);
  const money = Number.isFinite(Number(t.amount)) ? `$${Number(t.amount).toFixed(2)}` : '';
  const why = result === 'approved' ? 'Approved' : [t.decline_code, t.decline_reason].filter(Boolean).join(' ') || t.approval_status;
  const card = t.card_last4 ? `, card ending ${t.card_last4}` : '';
  return { result, txn: t, note: `From report: ${why}${money ? `, ${money}` : ''} on ${t.txn_date}${card}` };
}

const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

// policy number -> the sale carrying it. Two sales on one number (a resell):
// the newest is the live policy.
async function salesByPolicy(policies) {
  const by = {};
  for (const part of chunk([...new Set(policies)], 150)) {
    const { data, error } = await supabaseAdmin.from('sales')
      .select('id, client_name, customer_name, reference_no, policy_number, sale_date, monthly_date:form_data->>Monthly_Date')
      .in('policy_number', part).order('sale_date', { ascending: true });
    if (error) throw new Error(error.message);
    (data || []).forEach(s => { by[String(s.policy_number).toUpperCase()] = s; });
  }
  return by;
}

async function applyPayment(rows, { fileName, userId }) {
  const saleBy = await salesByPolicy(rows.map(r => r.policy_number));
  const policies = [...new Set(rows.map(r => r.policy_number))];
  const unmatched = policies.filter(p => !saleBy[p]);

  const { data: upload, error: uErr } = await supabaseAdmin.from('support_report_uploads').insert({
    kind: 'payment', file_name: fileName, seller: rows[0]?.seller || null, uploaded_by: userId,
    row_count: rows.length, matched: policies.length - unmatched.length, unmatched: unmatched.length,
    unmatched_policies: unmatched.slice(0, 500),
  }).select('*').single();
  if (uErr) throw new Error(uErr.message);

  for (const part of chunk(rows, 500)) {
    const { error } = await supabaseAdmin.from('support_payment_txns').upsert(
      part.map(({ seller, ...r }) => ({ ...r, upload_id: upload.id, sale_id: saleBy[r.policy_number]?.id || null })),
      { onConflict: 'policy_number,txn_date,amount,approval_status,decline_code', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }

  // The verdict is read from EVERY stored charge of the policy, not only this
  // file's, so last week's decline and this week's approval combine.
  const matched = policies.filter(p => saleBy[p]);
  const txnsBy = {};
  for (const part of chunk(matched, 150)) {
    const { data, error } = await supabaseAdmin.from('support_payment_txns')
      .select('policy_number, txn_date, amount, approval_status, decline_code, decline_reason, payments_made, card_last4').in('policy_number', part);
    if (error) throw new Error(error.message);
    (data || []).forEach(t => { (txnsBy[t.policy_number] = txnsBy[t.policy_number] || []).push(t); });
  }
  const saleIds = matched.map(p => saleBy[p].id);
  const existing = {};
  for (const part of chunk(saleIds, 200)) {
    const { data } = await supabaseAdmin.from('first_monthly_steps').select('*').eq('step', 'final').in('sale_id', part);
    (data || []).forEach(s => { existing[s.sale_id] = s; });
  }

  let applied = 0, keptAgent = 0;
  const now = new Date().toISOString();
  const writes = [];
  const replaced = [];
  const changes = [];
  matched.forEach(p => {
    const sale = saleBy[p];
    const v = firstMonthlyVerdict(txnsBy[p]);
    if (!v) return;
    const had = existing[sale.id];
    // A status an agent set by hand stays -- unless the report says the money
    // came in, which is a fact no note outranks.
    if (had && had.source !== 'file' && v.result !== 'approved') { keptAgent++; return; }
    if (had && had.source !== 'file') replaced.push(had);   // overridden by an approval: kept for undo
    // The same answer again (the file re-uploaded, or a second report agreeing
    // with the first) is not news: the status row stays exactly as it is, so
    // it keeps pointing at the upload that really set it.
    if (had && had.source === 'file' && had.result === v.result && had.note === v.note) return;
    changes.push({
      sale_id: sale.id, step: 'final', old_result: had?.result || null, new_result: v.result,
      old_source: had?.source || null, new_source: 'file', note: v.note, upload_id: upload.id,
      changed_by: null, changed_at: now,
    });
    writes.push({
      sale_id: sale.id, step: 'final', result: v.result, note: v.note, agent_id: null,
      source: 'file', upload_id: upload.id,
      client_name: sale.client_name, customer_name: sale.customer_name,
      reference_no: sale.policy_number || sale.reference_no,
      monthly_date: /^\d{4}-\d{2}-\d{2}$/.test(sale.monthly_date || '') ? sale.monthly_date : null,
      done_at: now,
    });
  });
  for (const part of chunk(writes, 300)) {
    const { error } = await supabaseAdmin.from('first_monthly_steps').upsert(part, { onConflict: 'sale_id,step' });
    if (error) throw new Error(error.message);
    applied += part.length;
  }
  await fm.logSteps(changes);
  await supabaseAdmin.from('support_report_uploads')
    .update({ applied, kept_agent: keptAgent, undo_data: { replaced_steps: replaced } }).eq('id', upload.id);
  return { ...upload, applied, kept_agent: keptAgent };
}

async function applyDelinquent(rows, { fileName, userId }) {
  const saleBy = await salesByPolicy(rows.map(r => r.policy_number));
  const unmatched = rows.filter(r => !saleBy[r.policy_number]).map(r => r.policy_number);
  const seller = rows[0]?.seller || '';

  const { data: upload, error: uErr } = await supabaseAdmin.from('support_report_uploads').insert({
    kind: 'delinquent', file_name: fileName, seller, uploaded_by: userId,
    row_count: rows.length, matched: rows.length - unmatched.length, unmatched: unmatched.length,
    unmatched_policies: unmatched.slice(0, 500), applied: rows.length,
  }).select('*').single();
  if (uErr) throw new Error(uErr.message);

  // What this report is about to replace, kept so the upload can be undone:
  // the seller's current list, plus any row this report will overwrite.
  const before = {};
  const { data: cur } = await supabaseAdmin.from('support_delinquency').select('*').eq('seller', seller).eq('is_current', true);
  (cur || []).forEach(r => { before[r.policy_number] = r; });
  for (const part of chunk(rows.map(r => r.policy_number), 150)) {
    const { data: hit } = await supabaseAdmin.from('support_delinquency').select('*').in('policy_number', part);
    (hit || []).forEach(r => { before[r.policy_number] = r; });
  }
  await supabaseAdmin.from('support_report_uploads').update({ undo_data: { replaced_rows: Object.values(before) } }).eq('id', upload.id);

  // The report is the whole list for its seller: whoever is not in it has
  // caught up. Clear first, then mark the ones the report names.
  const { error: cErr } = await supabaseAdmin.from('support_delinquency')
    .update({ is_current: false, updated_at: new Date().toISOString() }).eq('seller', seller).eq('is_current', true);
  if (cErr) throw new Error(cErr.message);
  const now = new Date().toISOString();
  for (const part of chunk(rows, 500)) {
    const { error } = await supabaseAdmin.from('support_delinquency').upsert(
      part.map(r => ({ ...r, seller, upload_id: upload.id, sale_id: saleBy[r.policy_number]?.id || null, is_current: true, updated_at: now })),
      { onConflict: 'policy_number' });
    if (error) throw new Error(error.message);
  }
  return upload;
}

// ── Undo ────────────────────────────────────────────────────────────────────
// Takes one upload back out. The upload row stays (stamped undone): it is the
// record of who did what. Throws { status, message } for a refusal.
const refuse = (status, message) => Object.assign(new Error(message), { status });

async function undoUpload(uploadId, userId) {
  const { data: up } = await supabaseAdmin.from('support_report_uploads').select('*').eq('id', uploadId).maybeSingle();
  if (!up) throw refuse(404, 'Upload not found');
  if (up.undone_at) throw refuse(409, 'This upload was already undone');
  const out = up.kind === 'payment' ? await undoPayment(up) : await undoDelinquent(up);
  const { data, error } = await supabaseAdmin.from('support_report_uploads')
    .update({ undone_at: new Date().toISOString(), undone_by: userId }).eq('id', up.id).select('*').single();
  if (error) throw new Error(error.message);
  return { ...data, undo: out };
}

async function undoPayment(up) {
  // 1. The charges this upload ADDED go (a charge an earlier upload had
  //    already stored was never this upload's, and stays).
  const { error: dErr } = await supabaseAdmin.from('support_payment_txns').delete().eq('upload_id', up.id);
  if (dErr) throw new Error(dErr.message);
  // Its lines in the policy History go with it (mig 364; a missing table is fine).
  try { await supabaseAdmin.from('first_monthly_step_log').delete().eq('upload_id', up.id); } catch (_) { /* ignore */ }

  // 2. Every status this upload wrote and nobody has touched since. One an
  //    agent has edited is theirs now (source 'agent') and is left alone.
  const { data: steps, error: sErr } = await supabaseAdmin.from('first_monthly_steps')
    .select('*').eq('upload_id', up.id).eq('source', 'file');
  if (sErr) throw new Error(sErr.message);
  const agentRow = {};
  (up.undo_data?.replaced_steps || []).forEach(s => { agentRow[s.sale_id] = s; });

  let restored = 0, recomputed = 0, cleared = 0;
  for (const st of steps || []) {
    const prev = agentRow[st.sale_id];
    if (prev) {                                   // put the agent's own status back
      const { id: _id, ...row } = prev;
      await supabaseAdmin.from('first_monthly_steps').update(row).eq('id', st.id);
      restored++; continue;
    }
    // Otherwise the status is whatever the charges that REMAIN say.
    const { data: left } = await supabaseAdmin.from('support_payment_txns')
      .select('upload_id, txn_date, amount, approval_status, decline_code, decline_reason, payments_made, card_last4').eq('sale_id', st.sale_id);
    const v = firstMonthlyVerdict(left || []);
    if (v) {
      await supabaseAdmin.from('first_monthly_steps').update({ result: v.result, note: v.note, upload_id: v.txn.upload_id || null }).eq('id', st.id);
      recomputed++;
    } else {
      await supabaseAdmin.from('first_monthly_steps').delete().eq('id', st.id);
      cleared++;
    }
  }
  return { restored, recomputed, cleared };
}

async function undoDelinquent(up) {
  // Only the newest list of a seller can be undone: an older one has already
  // been replaced, and bringing it back would bury the newer report.
  const { data: newer } = await supabaseAdmin.from('support_report_uploads').select('id')
    .eq('kind', 'delinquent').is('undone_at', null).gt('uploaded_at', up.uploaded_at)
    .eq('seller', up.seller || '').limit(1);
  if ((newer || []).length) throw refuse(409, 'A newer Delinquent report has been uploaded since. Undo that one first.');

  const { error: dErr } = await supabaseAdmin.from('support_delinquency').delete().eq('upload_id', up.id);
  if (dErr) throw new Error(dErr.message);
  const back = up.undo_data?.replaced_rows || [];
  for (const part of chunk(back, 300)) {
    const { error } = await supabaseAdmin.from('support_delinquency').upsert(part, { onConflict: 'policy_number' });
    if (error) throw new Error(error.message);
  }
  return { restored: back.length };
}

// An UNDONE upload has nothing left in the desk: its charges, statuses and list
// rows went when it was undone. Removing it only takes the line out of the
// history list (test files). A live upload is refused -- undo it first.
async function removeUpload(uploadId) {
  const { data: up } = await supabaseAdmin.from('support_report_uploads').select('id, undone_at').eq('id', uploadId).maybeSingle();
  if (!up) throw refuse(404, 'Upload not found');
  if (!up.undone_at) throw refuse(409, 'Undo this upload first. Only an undone upload can be removed from the list.');
  const { error } = await supabaseAdmin.from('support_report_uploads').delete().eq('id', up.id).not('undone_at', 'is', null);
  if (error) throw new Error(error.message);
  return { id: up.id };
}

module.exports = {
  undoUpload, removeUpload,
  MAX_ROWS, normKey, toDay, detectKind, parsePayment, parseDelinquent, firstMonthlyVerdict,
  applyPayment, applyDelinquent,
};
