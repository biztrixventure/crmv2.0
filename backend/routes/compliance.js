const express = require('express');
const axios = require('axios');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { listCandidatesForSale, listCandidatesByPhone, listCandidatesByPhoneLeads, listCandidatesByLeadId, locationForRecording, filePhone } = require('../utils/dialerBoxes');

// EVERY recording on a number: the call log (recent days only -- the dialer
// does not keep it) AND the leads that number created (kept for good). The call
// log alone answered "no recordings" for any call older than a few days, which
// is most of what a reviewer looks up. Either source failing leaves the other.
async function candidatesByPhone(phone, { dateFrom = null, dateTo = null } = {}) {
  const [recent, viaLead] = await Promise.all([
    listCandidatesByPhone({ phone, dateFrom, dateTo }).catch(() => []),
    listCandidatesByPhoneLeads({ phone }).catch(() => []),
  ]);
  // A dialer day is US Eastern and the reviewer's range is typed as CRM days,
  // so the lead route is given a day of slack at each end instead of dropping
  // a call that sits just across midnight.
  const shift = (d, n) => { const t = new Date(`${String(d).slice(0, 10)}T00:00:00Z`).getTime(); return Number.isFinite(t) ? new Date(t + n * 86400000).toISOString().slice(0, 10) : null; };
  const lo = dateFrom ? shift(dateFrom, -1) : null;
  const hi = dateTo ? shift(dateTo, 1) : null;
  const seen = new Set(recent.map(r => `${r.box_id}|${r.recording_id}`));
  const out = [...recent];
  for (const r of viaLead) {
    const k = `${r.box_id}|${r.recording_id}`;
    if (seen.has(k)) continue;
    const day = String(r.start_time || '').slice(0, 10);
    if (lo && day && day < lo) continue;
    if (hi && day && day > hi) continue;
    seen.add(k);
    // found through the number's own lead: its legs are this customer's calls
    // even where the file name does not carry the number
    out.push({ ...r, via_lead: true });
  }
  return out.sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
}
const { etDateToUtcStart, etDateToUtcEnd } = require('../utils/etUtils');
const { escapeOrValue } = require('../utils/searchSanitize');
const { applySort } = require('../utils/sortHelper');
const { applyColumnFilters, resolveColumnAccess, parseFilters } = require('../utils/columnFilter');
const { COMPLIANCE_SALE_COLUMNS, TRANSFER_COLUMNS, CALLBACK_COLUMNS } = require('../config/recordColumns');
const { onSalesActivityChanged: spiffOnSalesChanged } = require('../utils/spiffMetrics');
const { readonlyAllowedCompanyIds, scopeToCompanies, companyInScope, maskForReadonly, canViewRecordings } = require('../utils/readonlyGovernance');
const { isPostDateDispo, excludePostDate } = require('../utils/postDate');
const { countableSales } = require('../utils/countableSales');
const { statusCountsExact } = require('../utils/statusCounts');
const { finalGroup: fmFinalGroup } = require('../utils/firstMonthly');
// A timestamp's day in US Eastern, as YYYY-MM-DD.
const etDayOf = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

const { getConfig } = require('../utils/businessConfig');

const router = express.Router();

const NO_MATCH = '00000000-0000-0000-0000-000000000000';

// FIX 1 — statuses that make a sale DEAD for recording review (code default;
// business_config 'recording_review.excluded_statuses' overrides). Mirrors the
// vocabulary in sales.js validators + the compliance status set.
const RECORDING_DEAD_STATUSES = [
  'cancelled', 'compliance_cancelled', 'chargeback', 'dispute',
  'closed_lost', 'expired', 'needs_revision',
];

// The full status vocabularies (sale_status / transfer_status enums; callbacks
// is free text). Used to compute EXACT per-status totals for the stats strip.
const SALE_STATUSES     = ['open', 'closed_won', 'closed_lost', 'sold', 'cancelled', 'follow_up', 'compliance_cancelled', 'dispute', 'chargeback', 'pending_review', 'needs_revision'];
const TRANSFER_STATUSES = ['pending', 'assigned', 'completed', 'cancelled', 'rejected'];
const CALLBACK_STATUSES = ['pending', 'assigned', 'completed', 'cancelled', 'rejected', 'missed', 'no_answer', 'answering_machine', 'follow_up'];

// Per-status totals now come from utils/statusCounts.js. It was extracted from
// here once /transfers and /sales needed the same strip: these numbers are what
// a manager clicks to filter by, so one implementation is what makes "the box
// said 26" mean the list shows 26 on every surface. The callers below keep the
// two-arg form, whose includeZero default (false) is exactly the behaviour this
// file always had -- a compliance filter bar lists only statuses that exist.

// Resolve a search term to matching row ids via the app_record_search RPC
// (matches the full record id, every form_data cell, and the key typed
// columns). Returns an array of ids, or null when the RPC is unavailable
// (migration 141 not applied yet) so callers fall back to the legacy column
// search.
//
// CAP: the ids are sent back to PostgREST as `id=in.(…)` in the URL. A broad
// term can match hundreds of records, and a few hundred uuids overflow the
// request URL → the query 500s and the list renders blank (the same overflow the
// fronter sales path avoids with an inner join). 150 keeps the URL well under
// the limit while still surfacing plenty of matches; refine the term to narrow.
async function searchRecordIds(table, term, limit = 150) {
  try {
    const { data, error } = await supabaseAdmin.rpc('app_record_search', { p_table: table, p_q: term, p_limit: limit });
    if (error) return null;
    return (data || []).map(r => (typeof r === 'string' ? r : (r && (r.id || Object.values(r)[0])))).filter(Boolean);
  } catch { return null; }
}

// Client sort key -> real column. Name columns sort by underlying id so an
// agent's records group together across pages.
//
// These are DERIVED from config/recordColumns.js rather than declared here, so
// the sortable set and the per-column filter set are the same list and cannot
// drift apart. applySort is still the one sorter; it just reads a map computed
// from the catalog instead of a literal. "Status Updated" → updated_at (a
// status change bumps it; the displayed value comes from edit_history).
//
// resolveColumnAccess() narrows both halves for a readonly_admin whose PII or
// financial fields are redacted — see blockedForHide().
// (No module-level sort maps any more — each handler asks resolveColumnAccess
// for a map narrowed to what that caller may actually order by.)

// compliance_manager / superadmin / readonly_admin always; plus any user a
// superadmin has granted the 'tool_compliance_review' flag (Custom Access
// workspace delegation). Fail closed if the flag isn't catalogued yet.
const { isFeatureEnabled } = require('../utils/featureGate');
router.use(asyncHandler(async (req, res, next) => {
  const r = req.user.role;
  // readonly_admin ALWAYS passes (full-parity posture) — their per-company
  // scoping + PII/financial masking is enforced inside the handlers below, not
  // by gating them out. Without this they'd be 403'd (tool_compliance_review
  // defaults false) and the governed Sales/Transfers/Callbacks tabs would break.
  if (r === 'compliance_manager' || r === 'superadmin' || r === 'readonly_admin') return next();

  const { data: flagRow } = await supabaseAdmin.from('feature_flags').select('key').eq('key', 'tool_compliance_review').maybeSingle();
  if (flagRow) {
    const ok = await isFeatureEnabled('tool_compliance_review', req.user?.company_id || null, req.user?.id);
    if (ok) return next();
  }
  return res.status(403).json({ error: 'Access denied' });
}));

// ── helpers ───────────────────────────────────────────────────────────────────
function profileName(map, id) {
  const p = map[id];
  return p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() || null : null;
}

// ════════════════════════════════════════════════════════════════════════════
// RECORDING REVIEW (compliance confirms which recording(s) a sale should show)
// All routes below inherit the router guard above (compliance_manager /
// superadmin / tool_compliance_review) + the server-level readonlyGuard, which
// is exactly the mig-009 compliance-write pattern.
// ════════════════════════════════════════════════════════════════════════════

// Annotate raw dialer candidates with a display name + fronter/closer badge.
// is_closer_agent: for a sale it's authoritative membership in THAT sale's
// closer agent ids; for a bare phone search it falls back to the agent's role.
async function annotateCandidates(cands, saleCloserAgentIds = []) {
  const closerSet = new Set((saleCloserAgentIds || []).map(a => String(a).toUpperCase()));
  const agents = [...new Set(cands.map(c => String(c.agent_user || '').toUpperCase()).filter(Boolean))];
  const nameByAgent = new Map(), uidByAgent = new Map();
  for (const a of agents) {
    const { data } = await supabaseAdmin.from('user_profiles')
      .select('user_id, first_name, last_name').contains('vicidial_agent_ids', [a]).limit(1).maybeSingle();
    if (data) { nameByAgent.set(a, `${data.first_name || ''} ${data.last_name || ''}`.trim() || a); uidByAgent.set(a, data.user_id); }
  }
  const roleByUid = new Map();
  const uids = [...new Set([...uidByAgent.values()])];
  if (uids.length) {
    const { data: roles } = await supabaseAdmin.from('user_company_roles')
      .select('user_id, custom_roles(level)').in('user_id', uids).eq('is_active', true);
    (roles || []).forEach(r => { if (!roleByUid.has(r.user_id)) roleByUid.set(r.user_id, r.custom_roles?.level || null); });
  }
  return cands.map(c => {
    const a = String(c.agent_user || '').toUpperCase();
    const level = roleByUid.get(uidByAgent.get(a));
    return {
      ...c,
      // the customer number the clip's own file name carries
      file_phone: filePhone(c.location),
      agent_name: nameByAgent.get(a) || c.agent_user || '(unknown agent)',
      agent_role: level || null,
      is_closer_agent: closerSet.size ? closerSet.has(a) : (level === 'closer' || level === 'closer_manager'),
    };
  });
}

// LIST candidates — by sale_id (resolve its code/agents) OR by phone (+date range)
router.get('/recordings/candidates', asyncHandler(async (req, res) => {
  if (!(await canViewRecordings(req))) return res.status(403).json({ error: 'Recording access is disabled for your account.' });
  if (req.query.sale_id) {
    const { data: sale } = await supabaseAdmin.from('sales')
      .select('id, customer_name, customer_phone, sale_date, closer_id, transfer_id, company_id, plan, monthly_payment, reference_no, status, sale_group_id')
      .eq('id', req.query.sale_id).maybeSingle();
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    // FIX 4 — multi-car bundle siblings, so the reviewer can copy one
    // confirmation to the whole deal instead of reviewing the same call N times.
    let groupSiblings = [];
    if (sale.sale_group_id) {
      const { data: sibs } = await supabaseAdmin.from('sales')
        .select('id, reference_no, car_year, car_make, car_model, plan, status')
        .eq('sale_group_id', sale.sale_group_id).neq('id', sale.id);
      groupSiblings = sibs || [];
    }
    const [{ data: prof }, { data: tr }, { data: co }] = await Promise.all([
      supabaseAdmin.from('user_profiles').select('first_name, last_name, vicidial_agent_ids').eq('user_id', sale.closer_id).maybeSingle(),
      sale.transfer_id ? supabaseAdmin.from('transfers').select('vicidial_vendor_code, created_at').eq('id', sale.transfer_id).maybeSingle() : Promise.resolve({ data: null }),
      sale.company_id ? supabaseAdmin.from('companies').select('name').eq('id', sale.company_id).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    const agentIds = prof?.vicidial_agent_ids || [];
    let raw = await listCandidatesForSale({ code: tr?.vicidial_vendor_code, phone: sale.customer_phone, agentIds, date: sale.sale_date, dialerAt: tr?.created_at });
    // A sale typed in by hand has no lead code, so the lookup above has nothing
    // to go on. The number still names its lead on the dialer: ask by that
    // before telling the reviewer there is no recording.
    if (!raw.length && sale.customer_phone) {
      raw = (await listCandidatesByPhoneLeads({ phone: sale.customer_phone }).catch(() => [])).map(r => ({ ...r, via_lead: true }));
    }
    const candidates = await annotateCandidates(raw, agentIds);
    const { data: existing } = await supabaseAdmin.from('sale_recording_confirmations')
      .select('*').eq('sale_id', sale.id).order('clip_order', { ascending: true });
    return res.json({
      sale: {
        id: sale.id, customer_name: sale.customer_name, phone: sale.customer_phone, sale_date: sale.sale_date,
        closer_id: sale.closer_id, closer_name: `${prof?.first_name || ''} ${prof?.last_name || ''}`.trim() || null,
        company_id: sale.company_id, company_name: co?.name || null,
        plan: sale.plan, monthly_payment: sale.monthly_payment, reference_no: sale.reference_no, status: sale.status,
        closer_agent_ids: agentIds, vendor_code: tr?.vicidial_vendor_code || null,
        sale_group_id: sale.sale_group_id || null,
        group_siblings: groupSiblings,
      },
      candidates, existing: existing || [],
    });
  }
  // LEAD ID — recording_lookup accepts lead_id natively → every leg on the lead
  // across ALL boxes, raw, no agent-mapping needed.
  const leadId = String(req.query.lead_id || '').trim();
  if (leadId) {
    const raw = await listCandidatesByLeadId(leadId, { dateFrom: req.query.date_from || null, dateTo: req.query.date_to || null });
    const candidates = await annotateCandidates(raw, []);
    return res.json({ candidates });
  }

  // RECORDING ID — the dialer API can't search by recording_id, so match it in
  // the CRM's confirmed clips (the only place it's known once linked). If that
  // clip carries a lead_id, ALSO pull the whole lead raw off the dialer so the
  // reviewer sees this recording alongside its siblings.
  const recId = String(req.query.recording_id || '').trim();
  if (recId) {
    const { data: rows } = await supabaseAdmin.from('sale_recording_confirmations')
      .select('box_id, lead_id, recording_id, location, agent_user, start_time, duration').eq('recording_id', recId);
    const raw = (rows || []).map(r => ({
      box_id: r.box_id, start_time: r.start_time, recording_id: r.recording_id, lead_id: r.lead_id,
      duration: r.duration, location: r.location, agent_user: r.agent_user, phone_matches: null,
    }));
    const withLead = (rows || []).find(r => r.lead_id);
    if (withLead) {
      const seen = new Set(raw.map(r => `${r.box_id}|${r.recording_id}`));
      const leadRaw = await listCandidatesByLeadId(withLead.lead_id, {});
      leadRaw.forEach(r => { const k = `${r.box_id}|${r.recording_id}`; if (!seen.has(k)) { seen.add(k); raw.push(r); } });
    }
    const candidates = await annotateCandidates(raw, []);
    return res.json({ candidates, note: raw.length ? null : 'recording_id_not_linked' });
  }

  const phone = String(req.query.phone || '').trim();
  if (phone) {
    const raw = await candidatesByPhone(phone, { dateFrom: req.query.date_from || null, dateTo: req.query.date_to || null });
    const candidates = await annotateCandidates(raw, []);
    return res.json({ candidates });
  }
  return res.status(400).json({ error: 'phone, lead_id, recording_id, or sale_id is required' });
}));

// CONFIRM — set the sale's confirmed clips. Default REPLACES the prior pick;
// with { append: true } it ADDS the clips after the existing ones (used when
// attaching an extra/foreign recording so the client can hear it too) and skips
// any recording_id already confirmed on that sale.
router.post('/recordings/confirm', asyncHandler(async (req, res) => {
  const saleId = req.body.sale_id;
  const append = !!req.body.append;
  let clips = Array.isArray(req.body.clips) ? req.body.clips : [];
  if (!saleId || !clips.length) return res.status(400).json({ error: 'sale_id and at least one clip are required' });
  const { data: sale } = await supabaseAdmin.from('sales').select('id').eq('id', saleId).maybeSingle();
  if (!sale) return res.status(404).json({ error: 'Sale not found' });

  // In append mode, continue clip_order after the existing clips and drop any
  // recording_id that's already confirmed on this sale (no duplicates).
  let base = 0;
  if (append) {
    const { data: ex } = await supabaseAdmin.from('sale_recording_confirmations')
      .select('clip_order, recording_id').eq('sale_id', saleId).order('clip_order', { ascending: false });
    base = (ex && ex[0]) ? ex[0].clip_order : 0;
    const have = new Set((ex || []).map(r => r.recording_id));
    clips = clips.filter(c => !have.has(String(c.recording_id || '')));
    if (!clips.length) return res.json({ ok: true, confirmations: [], note: 'already attached' });
  }

  const rows = clips.slice(0, 20).map((c, i) => ({
    sale_id: saleId, clip_order: base + i + 1,
    box_id: String(c.box_id || '').slice(0, 60),
    lead_id: c.lead_id ? String(c.lead_id).slice(0, 40) : null,
    recording_id: String(c.recording_id || '').slice(0, 60),
    location: c.location ? String(c.location).slice(0, 600) : null,
    agent_user: c.agent_user ? String(c.agent_user).slice(0, 40) : null,
    start_time: c.start_time || null,
    duration: Number.isFinite(+c.duration) ? Math.round(+c.duration) : null,
    confirmed_by: req.user.id,
    note: c.note ? String(c.note).slice(0, 500) : null,
  }));
  if (rows.some(r => !r.box_id || !r.recording_id)) return res.status(400).json({ error: 'each clip needs box_id and recording_id' });

  // replace-mode overwrites the prior pick; append-mode keeps it
  if (!append) await supabaseAdmin.from('sale_recording_confirmations').delete().eq('sale_id', saleId);
  const { data, error } = await supabaseAdmin.from('sale_recording_confirmations').insert(rows).select();
  if (error) return res.status(500).json({ error: error.message });

  // FIX 4 — opt-in: copy this confirmation to every other sale in the same
  // multi-car bundle (one call usually covers the whole deal). Explicit flag —
  // never automatic, since cars are occasionally discussed on separate calls.
  let groupApplied = 0;
  let groupApplyFailed = 0;   // Item 5.3 — a failed sibling copy must be LOUD, never silent
  if (req.body.apply_to_group === true) {
    const { data: me } = await supabaseAdmin.from('sales').select('sale_group_id').eq('id', saleId).maybeSingle();
    if (me?.sale_group_id) {
      const { data: sibs } = await supabaseAdmin.from('sales')
        .select('id').eq('sale_group_id', me.sale_group_id).neq('id', saleId);
      const sibIds = (sibs || []).map(s => s.id);
      if (sibIds.length) {
        const { error: dErr } = await supabaseAdmin.from('sale_recording_confirmations').delete().in('sale_id', sibIds);
        const sibRows = sibIds.flatMap(sid => rows.map(r => ({ ...r, sale_id: sid })));
        const { error: gErr } = dErr ? { error: dErr } : await supabaseAdmin.from('sale_recording_confirmations').insert(sibRows);
        if (gErr) { groupApplyFailed = sibIds.length; logger.warn('COMPLIANCE_REC', `group-apply FAILED for ${saleId} → ${sibIds.length} sibling(s): ${gErr.message}`); }
        else groupApplied = sibIds.length;
      }
    } else {
      // reviewer asked for group-apply but the sale isn't (or is no longer) in
      // a bundle — report it rather than silently doing nothing
      groupApplyFailed = -1;
    }
  }

  logger.success('COMPLIANCE_REC', `sale ${saleId} ${append ? 'appended' : 'confirmed'} ${rows.length} clip(s) by ${req.user.id}${groupApplied ? ` (+${groupApplied} group sibling(s))` : ''}`);
  res.json({ ok: true, confirmations: data, group_applied: groupApplied, group_apply_failed: groupApplyFailed });
}));

// UNCONFIRM — send a sale back to the pending-review queue
router.delete('/recordings/confirm/:saleId', asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('sale_recording_confirmations').delete().eq('sale_id', req.params.saleId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
}));

// PORTAL CLIENTS — the client logins (for "attach a recording to a client's
// sale"). Read-only list with each client's assigned closers + client_names so
// the picker can scope the sale search exactly like the portal does.
router.get('/recordings/portal-clients', asyncHandler(async (req, res) => {
  const { data: clients } = await supabaseAdmin.from('portal_clients')
    .select('id, name, login_email, closer_ids, client_names, is_active')
    .order('name', { ascending: true });
  const closerIds = [...new Set((clients || []).flatMap(c => c.closer_ids || []))];
  const nameMap = {};
  if (closerIds.length) {
    const { data: profs } = await supabaseAdmin.from('user_profiles')
      .select('user_id, first_name, last_name').in('user_id', closerIds);
    (profs || []).forEach(p => { nameMap[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || '(unnamed)'; });
  }
  res.json({ clients: (clients || []).map(c => ({
    id: c.id, name: c.name, login_email: c.login_email, is_active: c.is_active,
    closer_ids: c.closer_ids || [], client_names: c.client_names || [],
    closer_names: (c.closer_ids || []).map(id => nameMap[id] || id),
  })) });
}));

// CLIENT SALES — sales VISIBLE to one portal client, scoped EXACTLY like the
// portal browse (closer_ids AND client_names when both set; post-date hidden).
// Optional ?search= over name / phone / reference. Powers the pick-client →
// pick-sale attach flow so the reviewer only ever attaches to a sale the chosen
// client can actually see.
router.get('/recordings/client-sales', asyncHandler(async (req, res) => {
  const clientId = req.query.client_id;
  if (!clientId) return res.status(400).json({ error: 'client_id is required' });
  const { data: pc } = await supabaseAdmin.from('portal_clients')
    .select('closer_ids, client_names').eq('id', clientId).maybeSingle();
  if (!pc) return res.status(404).json({ error: 'Client not found' });
  const closers = pc.closer_ids || [];
  const clients = pc.client_names || [];
  if (!closers.length && !clients.length) return res.json({ sales: [] });

  const search = String(req.query.search || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);

  let q = supabaseAdmin.from('sales')
    .select('id, customer_name, customer_phone, sale_date, closer_id, client_name, plan, reference_no')
    .order('sale_date', { ascending: false, nullsFirst: false }).limit(limit);
  if (closers.length) q = q.in('closer_id', closers);
  if (clients.length) q = q.in('client_name', clients);
  q = q.or('closer_disposition.is.null,closer_disposition.not.ilike.%post%date%');
  if (search) {
    const s = escapeOrValue(search);
    q = q.or(`customer_name.ilike.%${s}%,customer_phone.ilike.%${s}%,reference_no.ilike.%${s}%`);
  }
  const { data: sales, error } = await q;
  if (error) return res.status(500).json({ error: error.message });

  // annotate with closer name + whether it already has confirmed clips
  const ids = (sales || []).map(s => s.id);
  const closerIds = [...new Set((sales || []).map(s => s.closer_id).filter(Boolean))];
  const [{ data: profs }, { data: confs }] = await Promise.all([
    closerIds.length ? supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', closerIds) : Promise.resolve({ data: [] }),
    ids.length ? supabaseAdmin.from('sale_recording_confirmations').select('sale_id').in('sale_id', ids) : Promise.resolve({ data: [] }),
  ]);
  const nameOf = Object.fromEntries((profs || []).map(p => [p.user_id, `${p.first_name || ''} ${p.last_name || ''}`.trim() || '(unnamed)']));
  const clipCount = {};
  (confs || []).forEach(c => { clipCount[c.sale_id] = (clipCount[c.sale_id] || 0) + 1; });
  res.json({ sales: (sales || []).map(s => ({
    sale_id: s.id, customer_name: s.customer_name, customer_phone: s.customer_phone, sale_date: s.sale_date,
    closer_id: s.closer_id, closer_name: nameOf[s.closer_id] || null, client_name: s.client_name,
    plan: s.plan, reference_no: s.reference_no,
    clip_count: clipCount[s.id] || 0, confirmed: (clipCount[s.id] || 0) > 0,
  })) });
}));

// STREAM a candidate recording for the reviewer to listen (source hidden,
// nothing stored). Resolve by box_id+lead_id+recording_id (deterministic); a
// passed location is used as a fast path and re-derived if stale.
router.get('/recordings/stream', asyncHandler(async (req, res) => {
  if (!(await canViewRecordings(req))) return res.status(403).json({ error: 'Recording access is disabled for your account.' });
  const ref = { box_id: req.query.box_id, lead_id: req.query.lead_id, recording_id: req.query.recording_id };
  const reresolve = () => locationForRecording(ref);
  let url = req.query.location && /^https?:\/\//.test(req.query.location) ? req.query.location : await reresolve();
  if (!url) return res.status(404).json({ error: 'Recording not found' });
  const pipe = async (u, retry) => {
    try {
      const upstream = await axios.get(u, {
        responseType: 'stream', timeout: 30000,
        headers: req.headers.range ? { Range: req.headers.range } : {},
        validateStatus: s => s >= 200 && s < 400,
      });
      res.status(upstream.status === 206 ? 206 : 200);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-store');
      if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
      if (upstream.headers['content-range'])  res.setHeader('Content-Range', upstream.headers['content-range']);
      upstream.data.pipe(res);
      upstream.data.on('error', () => { try { res.end(); } catch { /* noop */ } });
    } catch (e) {
      if (!retry && !res.headersSent) { const fresh = await reresolve().catch(() => null); if (fresh && fresh !== u) return pipe(fresh, true); }
      if (!res.headersSent) res.status(502).json({ error: 'Could not load audio' });
    }
  };
  return pipe(url, false);
}));

// REVIEW QUEUE — eligible (coded+mapped) sales, filterable by confirmation
// status ('pending' default | 'confirmed' | 'all'), date range, closer, company,
// and free-text (name / phone / reference / lead code).
router.get('/recordings/queue', asyncHandler(async (req, res) => {
  if (!(await canViewRecordings(req))) return res.status(403).json({ error: 'Recording access is disabled for your account.' });
  const companyId = req.query.company_id || null;
  const status = ['pending', 'confirmed', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const SORTS = new Set(['sale_date', 'customer_name', 'customer_phone', 'closer_name', 'company_name', 'plan', 'monthly_payment', 'status', 'created_at']);
  const sort = SORTS.has(req.query.sort) ? req.query.sort : 'sale_date';
  const dir = req.query.dir === 'asc' ? 'asc' : 'desc';
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 300);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const params = {
    p_company_ids: companyId ? [companyId] : null,
    p_date_from: req.query.date_from || null,
    p_date_to: req.query.date_to || null,
    p_closer_id: req.query.closer_id || null,
    p_status: status,
    p_search: (req.query.search || '').trim() || null,
    p_sort: sort, p_dir: dir,
    p_limit: limit, p_offset: offset,
  };
  // FIX 1 — dead sale statuses drop out of the queue. Config-driven (same
  // pattern as resell.enabled_statuses) so compliance policy changes without a
  // migration; 166's RPC takes it as a param.
  const excluded = await getConfig(null, 'recording_review.excluded_statuses', RECORDING_DEAD_STATUSES);
  let { data, error } = await supabaseAdmin.rpc('app_recording_review_queue', {
    ...params,
    p_excluded_statuses: (Array.isArray(excluded) && excluded.length) ? excluded : null,
  });
  // Pre-166 fallback: the 163 signature has no p_excluded_statuses — retry
  // without it so the queue keeps working until the migration is applied.
  if (error && /p_excluded_statuses|function .* does not exist/i.test(error.message || '')) {
    ({ data, error } = await supabaseAdmin.rpc('app_recording_review_queue', params));
  }
  if (error) return res.status(500).json({ error: error.message });
  // Y3: the RPC only computes the window count on page 1 (offset 0); later pages
  // return 0. Send null past page 1 so the client keeps the page-1 total (same
  // "page 1 only" pattern as the sales/callbacks status_counts).
  const total = offset === 0 ? ((data && data.length) ? Number(data[0].total_count) : 0) : null;
  const queue = (data || []).map(({ total_count, ...r }) => r);
  res.json({ queue, total, status, limit, offset });
}));

async function enrichProfiles(records, userIdFn) {
  const ids = [...new Set(records.map(userIdFn).filter(Boolean))];
  if (!ids.length) return {};
  const { data } = await supabaseAdmin
    .from('user_profiles').select('user_id,first_name,last_name').in('user_id', ids);
  const map = {};
  (data || []).forEach(p => { map[p.user_id] = p; });
  return map;
}

async function enrichCompanies(records, companyIdFn) {
  const ids = [...new Set(records.map(companyIdFn).filter(Boolean))];
  if (!ids.length) return {};
  const { data } = await supabaseAdmin
    .from('companies').select('id,name,company_type').in('id', ids);
  const map = {};
  (data || []).forEach(c => { map[c.id] = c; });
  return map;
}

// ── GET /compliance/companies ─────────────────────────────────────────────────
// Optional ?date_from=&date_to= (YYYY-MM-DD, ET) filters the time-based KPI
// counts to the selected window. Sales + pending are filtered on the business
// SALE DATE (sale_date) — the day the deal happened — to match the All Sales
// tab and the closer's own numbers, NOT created_at (the upload/entry moment).
// Transfers have no sale_date, so they're filtered on created_at. User headcount
// is a live total and not date-bound. Every company is always returned (the
// counts shrink, the list does not) so the company dropdowns elsewhere keep working.
router.get('/companies', asyncHandler(async (req, res) => {
  const { date_from, date_to } = req.query;

  const { data: companies, error } = await supabaseAdmin
    .from('companies')
    .select('id, name, company_type, is_active, created_at')
    .order('name');
  if (error) return res.status(500).json({ error: error.message });

  const ids = (companies || []).map(c => c.id);
  if (!ids.length) return res.json({ companies: [], total: 0 });

  // Sales/pending → filter on sale_date (plain YYYY-MM-DD column, ET business day).
  const bySaleDate = (q) => {
    if (date_from) q = q.gte('sale_date', date_from);
    if (date_to)   q = q.lte('sale_date', date_to);
    return q;
  };
  // Transfers → filter on created_at (no sale_date on transfers).
  const byCreatedAt = (q) => {
    if (date_from) q = q.gte('created_at', etDateToUtcStart(date_from));
    if (date_to)   q = q.lte('created_at', etDateToUtcEnd(date_to));
    return q;
  };

  // One sales scan carries every per-company sales metric the Overview card
  // shows — total, pending, completed (approved), cancelled, and gross value
  // (sum of down payments). Cheaper than separate count round-trips.
  // PostgREST caps a single select at 1000 rows. These KPIs count rows in JS, so
  // a naive select silently truncated to the first 1000 — for "All Time" (10k+
  // transfers) that made high-volume companies undercount or show 0. Page through
  // every row instead.
  const userCount = {}, saleCount = {}, pendingCount = {}, completedCount = {}, cancelledCount = {}, grossValue = {}, transferCount = {};

  // Fast path: one grouped query per table inside the DB (migration 103) — reads
  // ~one row per company instead of paging every sale + transfer. Falls back to
  // the legacy page-everything-and-count-in-JS scan if the RPC isn't present yet.
  const { data: kpis, error: kpiErr } = await supabaseAdmin.rpc('compliance_company_kpis', {
    p_ids:       ids,
    p_sale_from: date_from || null,
    p_sale_to:   date_to   || null,
    p_xfer_from: date_from ? etDateToUtcStart(date_from) : null,
    p_xfer_to:   date_to   ? etDateToUtcEnd(date_to)     : null,
  });

  if (!kpiErr && Array.isArray(kpis)) {
    kpis.forEach(k => {
      userCount[k.company_id]      = Number(k.user_count) || 0;
      saleCount[k.company_id]      = Number(k.sale_count) || 0;
      pendingCount[k.company_id]   = Number(k.pending_review_count) || 0;
      completedCount[k.company_id] = Number(k.completed_count) || 0;
      cancelledCount[k.company_id] = Number(k.cancelled_count) || 0;
      grossValue[k.company_id]     = Number(k.gross_value) || 0;
      transferCount[k.company_id]  = Number(k.transfer_count) || 0;
    });
  } else {
    if (kpiErr) logger.warn('COMPLIANCE', `KPI RPC unavailable, falling back to scan: ${kpiErr.message}`);
    const fetchAll = async (build) => {
      const PAGE = 1000;
      let all = [], from = 0;
      for (;;) {
        const { data, error } = await build().range(from, from + PAGE - 1);
        if (error || !data) break;
        all = all.concat(data);
        if (data.length < PAGE) break;
        from += PAGE;
      }
      return all;
    };
    const [usersData, salesData, transfersData] = await Promise.all([
      fetchAll(() => supabaseAdmin.from('user_company_roles').select('company_id').eq('is_active', true).in('company_id', ids)),
      fetchAll(() => bySaleDate(supabaseAdmin.from('sales').select('company_id, status, down_payment, closer_disposition').in('company_id', ids))),
      fetchAll(() => byCreatedAt(supabaseAdmin.from('transfers').select('company_id').neq('vicidial_pending', true).in('company_id', ids))),
    ]);
    usersData.forEach(u => { userCount[u.company_id] = (userCount[u.company_id] || 0) + 1; });
    salesData.forEach(s => {
      const c = s.company_id;
      if (!isPostDateDispo(s.closer_disposition)) saleCount[c] = (saleCount[c] || 0) + 1;
      if (s.status === 'pending_review')                          pendingCount[c]   = (pendingCount[c]   || 0) + 1;
      if (s.status === 'closed_won' || s.status === 'sold')       completedCount[c] = (completedCount[c] || 0) + 1;
      if (s.status === 'cancelled' || s.status === 'compliance_cancelled') cancelledCount[c] = (cancelledCount[c] || 0) + 1;
      grossValue[c] = (grossValue[c] || 0) + (Number(s.down_payment) || 0);
    });
    transfersData.forEach(t => { transferCount[t.company_id] = (transferCount[t.company_id] || 0) + 1; });
  }

  const enriched = (companies || []).map(c => ({
    ...c,
    user_count:           userCount[c.id]      || 0,
    sale_count:           saleCount[c.id]      || 0,
    pending_review_count: pendingCount[c.id]   || 0,
    completed_count:      completedCount[c.id] || 0,
    cancelled_count:      cancelledCount[c.id] || 0,
    gross_value:          grossValue[c.id]     || 0,
    transfer_count:       transferCount[c.id]  || 0,
  }));

  logger.info('COMPLIANCE', `Loaded ${enriched.length} companies${date_from || date_to ? ` (${date_from || '…'} → ${date_to || '…'})` : ''}`);
  res.json({ companies: enriched, total: enriched.length });
}));

// ── GET /compliance/companies/:id/report — one company's deep-dive report ──────
// Sales scoped by type (closer → company_id; fronter → linked transfer's company),
// with agent (closer/fronter) leaderboard + per-client breakdown + funnel.
router.get('/companies/:id/report', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { date_from, date_to } = req.query;
  const { data: co } = await supabaseAdmin
    .from('companies').select('id, name, company_type, is_active, created_at').eq('id', id).maybeSingle();
  if (!co) return res.status(404).json({ error: 'Company not found' });
  const isFronter = co.company_type === 'fronter';

  const bySaleDate  = (q) => { if (date_from) q = q.gte('sale_date', date_from); if (date_to) q = q.lte('sale_date', date_to); return q; };
  const byCreatedAt = (q) => { if (date_from) q = q.gte('created_at', etDateToUtcStart(date_from)); if (date_to) q = q.lte('created_at', etDateToUtcEnd(date_to)); return q; };

  // Sales for this company. Un-charged post-dates (PDS) are not sales: they
  // stay out of every count below (total, approved, agents, clients) until the
  // charge turns them into one.
  let sq = isFronter
    ? supabaseAdmin.from('sales').select('id, status, client_name, closer_id, fronter_id, is_resell, cancellation_date, transfers!inner(company_id)').eq('transfers.company_id', id)
    : supabaseAdmin.from('sales').select('id, status, client_name, closer_id, fronter_id, is_resell, cancellation_date').eq('company_id', id);
  const { data: salesData } = await bySaleDate(countableSales(sq)).limit(20000);
  const S = salesData || [];

  // Transfers this company owns (fronter) / worked (closer).
  let transfers_total = 0;
  if (isFronter) {
    const { count } = await byCreatedAt(supabaseAdmin.from('transfers').select('id', { count: 'exact', head: true }).eq('company_id', id).neq('vicidial_pending', true));
    transfers_total = count || 0;
  } else {
    const { data: ucr } = await supabaseAdmin.from('user_company_roles').select('user_id').eq('company_id', id).eq('is_active', true);
    const uids = (ucr || []).map(u => u.user_id);
    if (uids.length) {
      const { count } = await byCreatedAt(supabaseAdmin.from('transfers').select('id', { count: 'exact', head: true }).in('assigned_closer_id', uids).neq('vicidial_pending', true));
      transfers_total = count || 0;
    }
  }

  const CANCEL = ['cancelled', 'compliance_cancelled', 'closed_lost', 'chargeback'];
  const isApproved  = s => s.status === 'closed_won';
  const isCancelled = s => s.cancellation_date || CANCEL.includes(s.status);
  const approved = S.filter(isApproved);

  const sales = {
    total: S.length, approved: approved.length,
    pending: S.filter(s => s.status === 'pending_review').length,
    cancelled: S.filter(isCancelled).length,
    resells: S.filter(s => s.is_resell).length,
  };

  // Agent leaderboard — closer co groups by closer, fronter co by fronter.
  const agentKey = isFronter ? 'fronter_id' : 'closer_id';
  const agentMap = new Map(), clientMap = new Map();
  S.forEach(s => {
    const ak = s[agentKey];
    if (ak) { const a = agentMap.get(ak) || { id: ak, sales: 0, approved: 0, cancelled: 0 }; a.sales++; if (isApproved(s)) a.approved++; if (isCancelled(s)) a.cancelled++; agentMap.set(ak, a); }
    const ck = (s.client_name || '').trim() || '—';
    const c = clientMap.get(ck) || { name: ck, sales: 0, approved: 0 }; c.sales++; if (isApproved(s)) c.approved++; clientMap.set(ck, c);
  });

  const agentIds = [...agentMap.keys()];
  const nameById = {};
  if (agentIds.length) {
    const { data: p } = await supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', agentIds);
    (p || []).forEach(x => { nameById[x.user_id] = [x.first_name, x.last_name].filter(Boolean).join(' ') || 'Unknown'; });
  }
  const agents  = [...agentMap.values()].map(a => ({ ...a, name: nameById[a.id] || 'Unknown' })).sort((a, b) => b.approved - a.approved || b.sales - a.sales).slice(0, 25);
  const clients = [...clientMap.values()].sort((a, b) => b.approved - a.approved || b.sales - a.sales).slice(0, 25);

  res.json({
    company: co,
    role_label: isFronter ? 'fronter' : 'closer',
    range: { date_from: date_from || null, date_to: date_to || null },
    sales, transfers_total,
    conversion_rate: transfers_total ? Math.round((sales.approved / transfers_total) * 1000) / 10 : null,
    agents, clients,
  });
}));

// ── GET /compliance/double-sold ───────────────────────────────────────────────
// Cross-closer double-selling report (issue #6): customers (customer_uuid) whose
// lead was closed_won by >= 2 distinct closer companies — a resold-lead / double
// -dip fraud signal. Reads v_double_sold_customers (mig 184); falls back to an
// inline group query if the view isn't applied yet (089 fallback pattern).
router.get('/double-sold', asyncHandler(async (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();

  let rows = null;
  const { data: viewRows, error: viewErr } = await supabaseAdmin
    .from('v_double_sold_customers')
    .select('*')
    .order('closer_company_count', { ascending: false })
    .order('last_sale_at', { ascending: false });
  if (!viewErr && Array.isArray(viewRows)) {
    rows = viewRows;
  } else {
    // Fallback: the view isn't there yet — page sales + group in JS.
    const all = [];
    let from = 0;
    for (;;) {
      const { data, error } = await supabaseAdmin
        .from('sales')
        .select('customer_uuid, company_id, customer_name, normalized_phone, created_at')
        .eq('status', 'closed_won')
        .not('customer_uuid', 'is', null)
        .range(from, from + 999);
      if (error) return res.status(500).json({ error: error.message });
      all.push(...(data || []));
      if (!data || data.length < 1000) break;
      from += 1000;
    }
    const byUuid = new Map();
    for (const s of all) {
      let g = byUuid.get(s.customer_uuid);
      if (!g) { g = { customer_uuid: s.customer_uuid, companies: new Set(), sale_count: 0, first: s.created_at, last: s.created_at, name: s.customer_name, phone: s.normalized_phone }; byUuid.set(s.customer_uuid, g); }
      g.companies.add(s.company_id);
      g.sale_count += 1;
      if (s.created_at < g.first) g.first = s.created_at;
      if (s.created_at > g.last) { g.last = s.created_at; g.name = s.customer_name; g.phone = s.normalized_phone; }
    }
    rows = [...byUuid.values()].filter(g => g.companies.size >= 2).map(g => ({
      customer_uuid: g.customer_uuid, closer_company_count: g.companies.size,
      closer_company_ids: [...g.companies], sale_count: g.sale_count,
      first_sale_at: g.first, last_sale_at: g.last, customer_name: g.name, normalized_phone: g.phone,
    })).sort((a, b) => b.closer_company_count - a.closer_company_count || (b.last_sale_at > a.last_sale_at ? 1 : -1));
  }

  // Resolve closer company ids → names (one batched read).
  const coIds = [...new Set(rows.flatMap(r => r.closer_company_ids || []))];
  let coName = {};
  if (coIds.length) {
    const { data: cos } = await supabaseAdmin.from('companies').select('id, name').in('id', coIds);
    coName = Object.fromEntries((cos || []).map(c => [c.id, c.name]));
  }

  let out = rows.map(r => ({
    customer_uuid: r.customer_uuid,
    customer_name: r.customer_name || null,
    phone: r.normalized_phone || null,
    closer_company_count: r.closer_company_count,
    closer_companies: (r.closer_company_ids || []).map(id => coName[id] || id),
    sale_count: r.sale_count,
    first_sale_at: r.first_sale_at,
    last_sale_at: r.last_sale_at,
  }));

  if (q) {
    out = out.filter(r =>
      (r.customer_name || '').toLowerCase().includes(q) ||
      (r.phone || '').includes(q) ||
      r.closer_companies.some(n => String(n).toLowerCase().includes(q)));
  }

  res.json({ customers: out, total: out.length });
}));

// ── GET /compliance/duplicate-sold ────────────────────────────────────────────
// The BROAD duplicate-sold report: every customer number (customer_uuid) with
// >= 2 real sales (status <> 'open'). Surfaces the whole picture compliance
// sorts/filters by — same number sold repeatedly (even in ONE company), the same
// number tied to DIFFERENT client names, the same number worked by DIFFERENT
// closers, cross-company double-sells — with the underlying sales for each group.
// Reads v_duplicate_sold_customers (mig 193); falls back to an inline group.
const DUP_SOLD_STATUSES = "('closed_won','pending_review','cancelled')";
router.get('/duplicate-sold', asyncHandler(async (req, res) => {
  const minSales = Math.max(2, parseInt(req.query.min_sales, 10) || 2);

  // 1) the grouped signal rows (view first, inline fallback)
  let groups = null;
  const { data: viewRows, error: viewErr } = await supabaseAdmin
    .from('v_duplicate_sold_customers').select('*');
  if (!viewErr && Array.isArray(viewRows)) {
    groups = viewRows;
  } else {
    const all = [];
    let from = 0;
    for (;;) {
      const { data, error } = await supabaseAdmin.from('sales')
        .select('customer_uuid, company_id, closer_id, client_name, customer_name, normalized_phone, reference_no, status, created_at')
        .not('customer_uuid', 'is', null).neq('status', 'open').range(from, from + 999);
      if (error) return res.status(500).json({ error: error.message });
      all.push(...(data || []));
      if (!data || data.length < 1000) break;
      from += 1000;
    }
    const m = new Map();
    for (const s of all) {
      let g = m.get(s.customer_uuid);
      if (!g) { g = { customer_uuid: s.customer_uuid, rows: [] }; m.set(s.customer_uuid, g); }
      g.rows.push(s);
    }
    groups = [...m.values()].filter(g => g.rows.length >= 2).map(g => {
      const active = g.rows.filter(r => r.status === 'closed_won' || r.status === 'pending_review');
      const newest = g.rows.reduce((a, b) => (a.created_at > b.created_at ? a : b));
      return {
        customer_uuid: g.customer_uuid, sale_count: g.rows.length,
        active_sale_count: active.length,
        closed_won_count: g.rows.filter(r => r.status === 'closed_won').length,
        pending_count: g.rows.filter(r => r.status === 'pending_review').length,
        cancelled_count: g.rows.filter(r => r.status === 'cancelled').length,
        company_count: new Set(g.rows.map(r => r.company_id)).size,
        closer_count: new Set(g.rows.map(r => r.closer_id).filter(Boolean)).size,
        client_count: new Set(g.rows.map(r => (r.client_name || '').trim().toLowerCase()).filter(Boolean)).size,
        reference_count: new Set(g.rows.map(r => (r.reference_no || '').trim().toUpperCase()).filter(Boolean)).size,
        company_ids: [...new Set(g.rows.map(r => r.company_id))],
        first_sale_at: g.rows.reduce((a, b) => (a.created_at < b.created_at ? a : b)).created_at,
        last_sale_at: newest.created_at,
        customer_name: newest.customer_name, normalized_phone: newest.normalized_phone,
      };
    });
  }
  groups = groups.filter(g => g.sale_count >= minSales);
  if (!groups.length) return res.json({ customers: [], total: 0 });

  // 2) pull the underlying sales for each group (compact) — for the drill-down +
  //    the closer/client/company lists. Chunk the .in() to stay under the URL cap.
  const uuids = groups.map(g => g.customer_uuid);
  const sales = [];
  for (let i = 0; i < uuids.length; i += 100) {
    const { data } = await supabaseAdmin.from('sales')
      .select('id, customer_uuid, company_id, closer_id, client_name, reference_no, status, sale_date, created_at, monthly_payment')
      .in('customer_uuid', uuids.slice(i, i + 100)).neq('status', 'open')
      .order('created_at', { ascending: false });
    if (data) sales.push(...data);
  }

  // 3) resolve company + closer names in one batch each
  const coIds = [...new Set(sales.map(s => s.company_id).filter(Boolean))];
  const clIds = [...new Set(sales.map(s => s.closer_id).filter(Boolean))];
  const [{ data: cos }, { data: profs }] = await Promise.all([
    coIds.length ? supabaseAdmin.from('companies').select('id, name').in('id', coIds) : Promise.resolve({ data: [] }),
    clIds.length ? supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', clIds) : Promise.resolve({ data: [] }),
  ]);
  const coName = Object.fromEntries((cos || []).map(c => [c.id, c.name]));
  const clName = Object.fromEntries((profs || []).map(p => [p.user_id, `${p.first_name || ''} ${p.last_name || ''}`.trim() || null]));

  const salesByUuid = new Map();
  for (const s of sales) {
    if (!salesByUuid.has(s.customer_uuid)) salesByUuid.set(s.customer_uuid, []);
    salesByUuid.get(s.customer_uuid).push({
      id: s.id, company: coName[s.company_id] || null, closer: clName[s.closer_id] || null,
      client_name: s.client_name || null, reference_no: s.reference_no || null,
      status: s.status, sale_date: s.sale_date, created_at: s.created_at,
      monthly_payment: s.monthly_payment,
    });
  }

  const out = groups.map(g => {
    const rows = salesByUuid.get(g.customer_uuid) || [];
    return {
      customer_uuid: g.customer_uuid,
      customer_name: g.customer_name || null,
      phone: g.normalized_phone || null,
      sale_count: g.sale_count,
      active_sale_count: g.active_sale_count,
      closed_won_count: g.closed_won_count,
      pending_count: g.pending_count,
      cancelled_count: g.cancelled_count,
      company_count: g.company_count,
      closer_count: g.closer_count,
      client_count: g.client_count,
      reference_count: g.reference_count,
      companies: [...new Set(rows.map(r => r.company).filter(Boolean))],
      closers: [...new Set(rows.map(r => r.closer).filter(Boolean))],
      clients: [...new Set(rows.map(r => r.client_name).filter(Boolean))],
      references: [...new Set(rows.map(r => r.reference_no).filter(Boolean))],
      first_sale_at: g.first_sale_at,
      last_sale_at: g.last_sale_at,
      sales: rows,
    };
  });

  res.json({ customers: out, total: out.length });
}));

// ── GET /compliance/users ─────────────────────────────────────────────────────
// Returns all users (or filtered by company) for export user-selector.
router.get('/users', asyncHandler(async (req, res) => {
  const { company_id } = req.query;

  let query = supabaseAdmin
    .from('user_company_roles')
    .select('user_id, company_id, custom_roles(level), companies(name)')
    .eq('is_active', true);
  if (company_id) query = query.eq('company_id', company_id);

  const { data: ucr, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  const userIds = [...new Set((ucr || []).map(r => r.user_id))];
  const profileMap = {};
  if (userIds.length) {
    const { data: profiles } = await supabaseAdmin
      .from('user_profiles').select('user_id,first_name,last_name').in('user_id', userIds);
    (profiles || []).forEach(p => { profileMap[p.user_id] = p; });
  }

  // Deduplicate — one entry per user per company
  const seen = new Set();
  const users = (ucr || [])
    .filter(r => { const k = `${r.user_id}:${r.company_id}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map(r => ({
      user_id:      r.user_id,
      company_id:   r.company_id,
      company_name: r.companies?.name || null,
      role_level:   r.custom_roles?.level || null,
      full_name:    profileMap[r.user_id]
        ? `${profileMap[r.user_id].first_name || ''} ${profileMap[r.user_id].last_name || ''}`.trim() || 'Unknown'
        : 'Unknown',
    }));

  res.json({ users, total: users.length });
}));

// ── GET /compliance/clients ────────────────────────────────────────────────────
// Distinct client_name values actually present on sales, for the All Sales
// "Client" filter dropdown. client_name is free text (not FK'd to a catalog —
// see sale_configs, which is per-company and can miss legacy/renamed values),
// so the real values on real records are the only accurate vocabulary. Sales
// is a small table (~7k rows — see recordColumns.js's per-table posture note),
// so a full-column scan here is cheap and needs no new index.
router.get('/clients', asyncHandler(async (req, res) => {
  let query = supabaseAdmin.from('sales').select('client_name').not('client_name', 'is', null);
  const roAllowed = await readonlyAllowedCompanyIds(req);
  if (Array.isArray(roAllowed)) query = scopeToCompanies(query, roAllowed);
  const { data, error } = await query.limit(20000);
  if (error) return res.status(500).json({ error: error.message });

  const seen = new Set();
  const clients = [];
  for (const r of (data || [])) {
    const v = (r.client_name || '').trim();
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    clients.push(v);
  }
  clients.sort((a, b) => a.localeCompare(b));
  res.json({ clients });
}));

// ── GET /compliance/sales ─────────────────────────────────────────────────────
// The support desk's retention case on a sale (mig 355). The screen says
// in_progress / saved / lost; the table says open / saved / lost.
const SUPPORT_CASE_STATUS = { in_progress: 'open', saved: 'saved', lost: 'lost' };
const SUPPORT_CASE_KEY = { open: 'in_progress', saved: 'saved', lost: 'lost' };
const SUPPORT_FILTER_MAX = 1000;                        // sale ids one support filter may carry

router.get('/sales', asyncHandler(async (req, res) => {
  const { company_id, user_ids, status, disposition, exclude_post_date, charge_from, charge_to, date_from, date_to, search, page = 1, limit = 50, sort_by, sort_dir, filters,
    // Payout section (mig 243/244) — merged into this list from the former
    // standalone Payout tab. payout_status = DP Status (pending/paid/reverted);
    // payout_confirmed = Payout Status, a manual tri-state (pending/yes/no).
    payout_status, payout_confirmed,
    // The support desk's work on a policy: in_progress / saved / lost (comma list).
    support_status,
    // Payment (Support) column: 'Y' = payment charged by support (mig 373);
    // 'N' = everything else. Absent = no filter.
    support_payment,
    // Paid to closer / Paid to Partner (mig 246/249) — plain booleans, the
    // Payout section's two count tiles double as filters: 'true' narrows the
    // list to that flag, any other value (including absent) is "no filter".
    paid_to_closer: paidToCloserFilter, paid_to_partner: paidToPartnerFilter } = req.query;

  // Company / Status / DP Status / Payout Status all became multi-select in
  // the Sales tab filter bar — comma-separated on the wire, same convention
  // user_ids already used (closer filter). Empty string/absent → [] → the
  // .eq()/.in() calls below just skip that filter, unchanged from before.
  const companyIds          = company_id       ? company_id.split(',').filter(Boolean)       : [];
  const statusList          = status           ? status.split(',').filter(Boolean)           : [];
  const payoutStatusList    = payout_status    ? payout_status.split(',').filter(Boolean)    : [];
  const payoutConfirmedList = payout_confirmed ? payout_confirmed.split(',').filter(Boolean) : [];
  const supportStatusList   = support_status
    ? [...new Set(String(support_status).split(',').map(k => SUPPORT_CASE_STATUS[k]).filter(Boolean))] : [];

  // Which columns THIS caller may sort/filter on (narrowed for a masked RO).
  const access = await resolveColumnAccess(req, COMPLIANCE_SALE_COLUMNS);

  // "Search anything": resolve the term to matching sale ids (full id + every
  // form_data cell + key columns). null = RPC missing → legacy column search.
  const saleSearchIds = search ? await searchRecordIds('sales', search) : null;
  const applySaleSearch = (q) => {
    if (!search) return q;
    // Use the RPC's id list only when it actually returned matches. Empty/null
    // (RPC not applied, errored, or no any-field hit) → fall back to the legacy
    // name/phone/reference search so the bar is never silently blank.
    if (saleSearchIds && saleSearchIds.length) return q.in('id', saleSearchIds);
    const s = escapeOrValue(search);
    return q.or(`customer_name.ilike.%${s}%,customer_phone.ilike.%${s}%,reference_no.ilike.%${s}%`);
  };

  // Company filter — match sales.company_id directly, for every company type.
  //
  // This used to branch on company_type and, for a FRONTER company, match via
  // the LINKED TRANSFER's company_id instead (a transfers!inner join) — on the
  // assumption "sales are stored under the CLOSER company; a fronter owns
  // transfers, not sales." That's not what this business's data shows: fronter
  // companies routinely close their own sales, so sales.company_id is already
  // a reliable "who owns this sale right now" column. Measured before
  // changing it: of 7,246 sales with a linked transfer, sales.company_id and
  // the transfer's company_id disagree on exactly 2 (both deliberate
  // superadmin /sales/:id/reassign moves), and 0 sales have company_id NULL
  // while carrying a transfer — so this is a safe simplification, not a guess.
  //
  // The transfer-join version had a real bug: after a sale is reassigned to a
  // different company, it kept matching its OLD company's filter (because the
  // linked transfer's company_id never changes), so picking "Mejor" surfaced
  // a sale that had been moved to Onyx. Matching sales.company_id directly
  // fixes that — a reassigned sale now lives only under its current owner.
  let query = supabaseAdmin.from('sales').select('*', { count: 'exact' });

  query = applySort(query, sort_by, sort_dir, access.sortMap, { col: 'created_at', asc: false });

  if (companyIds.length) query = query.in('company_id', companyIds);

  // readonly_admin company isolation (server-enforced). null = unrestricted;
  // an array = only those companies. Any selected company outside scope 403s
  // the whole request; the global (no company selected) view is clamped to
  // the allowed closer companies.
  const roAllowed = await readonlyAllowedCompanyIds(req);
  if (Array.isArray(roAllowed)) {
    if (companyIds.length && companyIds.some(id => !companyInScope(roAllowed, id))) {
      return res.status(403).json({ error: 'That company is outside your allowed scope.' });
    }
    if (!companyIds.length) query = scopeToCompanies(query, roAllowed);
  }

  if (user_ids) {
    const ids = user_ids.split(',').filter(Boolean);
    if (ids.length) query = query.in('closer_id', ids);
  }
  if (statusList.length) query = query.in('status', statusList);
  // Disposition tab filter (closer_disposition) — drives the dynamic per-
  // disposition tabs (e.g. "Post Date") in compliance.
  if (disposition) {
    query = query.eq('closer_disposition', disposition);
  } else if (exclude_post_date) {
    // All Sales + the review Queue hide un-charged post-date sales. A post-date
    // sale lives ONLY in its Post Date tab until "Charge → Sale" flips
    // closer_disposition to 'sale' (and clears charge_at); only then is it
    // eligible for review/approval. NULL-safe (keeps rows with no/other
    // disposition) and mirrors isPostDateDispo() on the frontend
    // (/post[\s_-]?date|postdate/i ≈ ilike '%post%date%').
    query = query.or('closer_disposition.is.null,closer_disposition.not.ilike.%post%date%');
  }
  // Charge-date window for the Post Date tab.
  if (charge_from) query = query.gte('charge_at', charge_from);
  if (charge_to)   query = query.lte('charge_at', charge_to);
  // Date filter keys on sale_date (the business day the sale happened) so the
  // From/To range matches the UI Sale Date column. A bulk-imported April
  // workbook landed today would otherwise leak into May 1-31 selections
  // because its created_at is the upload day, not the file's date.
  // EXCEPT under the support filter: there the range means WHEN THE SUPPORT
  // DESK SAVED / LOST the policy (below). A policy saved this month was sold
  // months ago, so "This month" by sale date showed 4 of 18 saved policies.
  // The Payment = Y list is the same case: a policy charged this month was
  // usually sold earlier, so the sale-date range is not applied.
  const paymentFilter = ['Y', 'N'].includes(String(support_payment || '').toUpperCase())
    ? String(support_payment).toUpperCase() : '';
  if (!supportStatusList.length && paymentFilter !== 'Y') {
    if (date_from) query = query.gte('sale_date', date_from);
    if (date_to)   query = query.lte('sale_date', date_to);
  }
  // Payout section filters — DP Status (pending/paid/reverted) and the manual
  // Payout Status yes/no. Harmless for any caller; only the superadmin UI
  // exposes controls that send these.
  if (payoutStatusList.length)    query = query.in('payout_status', payoutStatusList);
  if (payoutConfirmedList.length) query = query.in('payout_confirmed', payoutConfirmedList);
  if (paidToCloserFilter === 'true')  query = query.eq('paid_to_closer', true);
  if (paidToPartnerFilter === 'true') query = query.eq('paid_to_partner', true);
  // Support desk filter: the sales whose retention case is in a picked status.
  // Read from retention_cases (the desk never writes a sale), newest first.
  if (supportStatusList.length) {
    const { data: cs, error: csErr } = await supabaseAdmin.from('retention_cases')
      .select('sale_id, updated_at').in('status', supportStatusList).not('sale_id', 'is', null)
      .order('updated_at', { ascending: false }).limit(SUPPORT_FILTER_MAX);
    if (csErr) return res.status(500).json({ error: csErr.message });
    // The date range, on the day the case last changed (US Eastern, like the desk).
    const etDay = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const from = date_from ? String(date_from).slice(0, 10) : null;
    const to = date_to ? String(date_to).slice(0, 10) : null;
    const inRange = (c) => { if (!from && !to) return true; const d = etDay(c.updated_at); return (!from || d >= from) && (!to || d <= to); };
    const ids = [...new Set((cs || []).filter(inRange).map(c => c.sale_id))];
    query = ids.length ? query.in('id', ids) : query.eq('id', '00000000-0000-0000-0000-000000000000');
  }
  // Payment (Support) filter. The Y set is small (ticked by hand), so it is
  // resolved to sale ids: the charged mark is ON -- the same rule the column
  // prints. It does NOT need a saved retention case (2026-12-20): 202 of the
  // 227 policies support had ticked were first-monthly charges with no case at
  // all, so "saved AND charged" showed 19 of them.
  if (paymentFilter) {
    const { data: ch, error: chErr } = await supabaseAdmin.from('support_payment_charged')
      .select('sale_id').eq('charged', true).limit(SUPPORT_FILTER_MAX);
    if (chErr) return res.status(500).json({ error: chErr.message });
    const yIds = (ch || []).map(x => x.sale_id);
    if (paymentFilter === 'Y') {
      query = yIds.length ? query.in('id', yIds) : query.eq('id', '00000000-0000-0000-0000-000000000000');
    } else if (yIds.length) {
      query = query.not('id', 'in', `(${yIds.join(',')})`);
    }
  }
  query = applySaleSearch(query);

  // Per-column header filters LAST, so they narrow inside the company scope and
  // the readonly allow-list rather than around them. access.blocked keeps a
  // masked column out of the filter path entirely.
  query = applyColumnFilters(query, filters, COMPLIANCE_SALE_COLUMNS, access.blocked);

  const offset = (parseInt(page) - 1) * parseInt(limit);
  query = query.range(offset, offset + parseInt(limit) - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // Pre-compute a fallback: when sales.fronter_id is null (legacy rows
  // created before that column was populated, or bulk-uploaded sales whose
  // file didn't carry a fronter), fall back to the LINKED TRANSFER's
  // created_by — that IS the fronter for the lead by definition. Without
  // this, the SuperAdmin sales table shows "—" for the fronter column on
  // every legacy row.
  const transferIds = [...new Set((data || []).map(s => s.transfer_id).filter(Boolean))];
  const transferCreatedBy = {};
  if (transferIds.length) {
    const { data: tfs } = await supabaseAdmin
      .from('transfers').select('id, created_by').in('id', transferIds);
    (tfs || []).forEach(t => { transferCreatedBy[t.id] = t.created_by; });
  }
  const resolvedFronterId = (s) => s.fronter_id || (s.transfer_id ? transferCreatedBy[s.transfer_id] : null) || null;

  const fronterIds = [...new Set((data || []).map(resolvedFronterId).filter(Boolean))];
  const [profileMap, companyMap] = await Promise.all([
    enrichProfiles(data || [], s => s.closer_id),
    enrichCompanies(data || [], s => s.company_id),
  ]);
  const fronterProfileMap = {};
  if (fronterIds.length) {
    const { data: fp } = await supabaseAdmin
      .from('user_profiles').select('user_id,first_name,last_name').in('user_id', fronterIds);
    (fp || []).forEach(p => { fronterProfileMap[p.user_id] = p; });
  }

  const enriched = (data || []).map(s => {
    const frId = resolvedFronterId(s);
    return {
      ...s,
      // Surface the resolved id too so downstream UIs that link to the
      // fronter's profile don't need to repeat the fallback themselves.
      fronter_id:    s.fronter_id || frId,
      closer_name:   profileName(profileMap, s.closer_id),
      fronter_name:  profileName(fronterProfileMap, frId),
      companies:     companyMap[s.company_id] || null,
      user_profiles: profileMap[s.closer_id] || null,
    };
  });

  // What the support desk did with each sale on this page (in progress /
  // saved / not saved, and who). Best-effort: the list never fails for it.
  try {
    const pageIds = enriched.map(s => s.id);
    if (pageIds.length) {
      const { data: cs } = await supabaseAdmin.from('retention_cases')
        .select('sale_id, status, agent_id, updated_at').in('sale_id', pageIds)
        .order('updated_at', { ascending: true });
      const bySale = {};
      (cs || []).forEach(c => { if (SUPPORT_CASE_KEY[c.status]) bySale[c.sale_id] = c; });   // the latest wins
      const agentIds = [...new Set(Object.values(bySale).map(c => c.agent_id).filter(Boolean))];
      const names = {};
      if (agentIds.length) {
        const { data: ps } = await supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', agentIds);
        (ps || []).forEach(p => { names[p.user_id] = [p.first_name, p.last_name].filter(Boolean).join(' '); });
      }
      // Payment column (mig 373): Y = an agent ticked "payment charged by
      // support", whether or not the policy has a retention case. Else N.
      const charged = new Set();
      {
        const { data: ch } = await supabaseAdmin.from('support_payment_charged')
          .select('sale_id').eq('charged', true).in('sale_id', pageIds);
        (ch || []).forEach(x => charged.add(x.sale_id));
      }
      // Days (Support): the support desk's own Days count (First Monthly),
      // from the POLICY date, shown only where the payment is N, and only
      // where support sees one: a 1st Monthly Status of Approved (counts to
      // the day it became Approved) or a declined one (counts to today). No
      // status, Cancelled or Other = no count. Days are US Eastern.
      const paidOn = {};
      const declined = new Set();
      {
        const { data: st } = await supabaseAdmin.from('first_monthly_steps')
          .select('sale_id, result, done_at').eq('step', 'final').in('sale_id', pageIds);
        (st || []).forEach(x => {
          const g = x.result ? fmFinalGroup(x.result) : null;
          if (g === 'approved' && x.done_at) paidOn[x.sale_id] = etDayOf(x.done_at);
          else if (g === 'declined') declined.add(x.sale_id);
        });
      }
      const todayEt = etDayOf(new Date());
      for (const s of enriched) {
        const c = bySale[s.id];
        if (c) s.support_case = { status: SUPPORT_CASE_KEY[c.status], agent_name: names[c.agent_id] || null, updated_at: c.updated_at };
        s.support_payment = charged.has(s.id) ? 'Y' : 'N';
        s.support_days = null;
        s.support_days_text = '';
        const from = String(s.sale_date || '').slice(0, 10);
        if (s.support_payment === 'N' && (paidOn[s.id] || declined.has(s.id)) && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
          const to = paidOn[s.id] || todayEt;
          const n = Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000));
          if (Number.isFinite(n)) {
            // The number alone: the operator did not want the wording.
            s.support_days = n;
            s.support_days_text = String(n);
          }
        }
      }
    }
  } catch (_) { /* no badge, list still answers */ }

  // Duplicate-sale highlight: how many sales share this customer's number, and
  // how many are LIVE (closed_won / pending_review). Read from the duplicate view
  // which is recomputed on every read — so cancelling a sale drops the active
  // count and the row's highlight changes on the next load. Best-effort.
  try {
    const dupUuids = [...new Set(enriched.map(s => s.customer_uuid).filter(Boolean))];
    const dupBy = {};
    for (let i = 0; i < dupUuids.length; i += 100) {
      const { data: dv } = await supabaseAdmin.from('v_duplicate_sold_customers')
        .select('customer_uuid, sale_count, active_sale_count, cancelled_count')
        .in('customer_uuid', dupUuids.slice(i, i + 100));
      for (const r of (dv || [])) dupBy[r.customer_uuid] = r;
    }
    for (const s of enriched) {
      const d = dupBy[s.customer_uuid];
      const live = s.status === 'closed_won' || s.status === 'pending_review';
      s.dupe_sale_count   = d ? d.sale_count : 1;
      s.dupe_active_count = d ? d.active_sale_count : (live ? 1 : 0);
    }
  } catch { /* highlight is best-effort — never fail the list over it */ }

  // Same highlight, keyed by VIN instead of customer number (mig 230) — the
  // Sale Highlight business rule lets the superadmin pick which field drives
  // the tint, so both counts travel on every row regardless of which is active.
  try {
    const dupVins = [...new Set(enriched.map(s => s.car_vin).filter(v => v && String(v).trim()))];
    const dupBy = {};
    for (let i = 0; i < dupVins.length; i += 100) {
      const { data: dv } = await supabaseAdmin.from('v_duplicate_sold_vins')
        .select('car_vin, sale_count, active_sale_count')
        .in('car_vin', dupVins.slice(i, i + 100));
      for (const r of (dv || [])) dupBy[r.car_vin] = r;
    }
    for (const s of enriched) {
      const d = s.car_vin ? dupBy[s.car_vin] : null;
      const live = s.status === 'closed_won' || s.status === 'pending_review';
      s.vin_dupe_sale_count   = d ? d.sale_count : (s.car_vin ? 1 : 0);
      s.vin_dupe_active_count = d ? d.active_sale_count : (s.car_vin && live ? 1 : 0);
    }
  } catch { /* highlight is best-effort — never fail the list over it */ }

  // True per-status totals for the WHOLE filtered set (so the stats strip is
  // consistent across pages — page-only counts made "Today" look bigger than
  // "This Month"). One light single-column query, only when no status filter is
  // active (when one is, the `total` above is already that status's true count).
  // Additive + fault-tolerant: any error → omit, UI falls back to page counts.
  // Only on page 1 (filters reset to page 1) — the totals don't change between
  // pages, so paging never re-runs this. null on later pages → UI keeps it.
  let status_counts = null;
  if (!status && parseInt(page) === 1) {
    // Fresh HEAD-count query per status (immune to PostgREST's 5000-row cap that
    // truncated the old fetch-and-tally). Same filters as the list, minus status.
    const makeSaleBase = () => {
      let q = supabaseAdmin.from('sales').select('*', { count: 'exact', head: true });
      if (companyIds.length) q = q.in('company_id', companyIds);
      if (!companyIds.length && Array.isArray(roAllowed)) q = scopeToCompanies(q, roAllowed);
      if (user_ids) { const ids = user_ids.split(',').filter(Boolean); if (ids.length) q = q.in('closer_id', ids); }
      if (disposition) q = q.eq('closer_disposition', disposition);
      else if (exclude_post_date) q = q.or('closer_disposition.is.null,closer_disposition.not.ilike.%post%date%');
      if (charge_from) q = q.gte('charge_at', charge_from);
      if (charge_to)   q = q.lte('charge_at', charge_to);
      if (date_from)   q = q.gte('sale_date', date_from);
      if (date_to)     q = q.lte('sale_date', date_to);
      // Header filters count too — otherwise the strip totals describe a wider
      // set than the rows on screen, which reads as a bug the moment somebody
      // filters one column and the tab counts don't move.
      q = applyColumnFilters(q, filters, COMPLIANCE_SALE_COLUMNS, access.blocked);
      return applySaleSearch(q);
    };
    status_counts = await statusCountsExact(makeSaleBase, SALE_STATUSES);
  }

  // Mask PII / financial for a readonly_admin whose superadmin turned those off.
  const sales = await maskForReadonly(enriched, 'sales', req);

  // The Client column filter (TqTh header popover on "Client") arrives as
  // {"client_name":{"op":"eq","v":"..."}} inside the same `filters` JSON the
  // list query already applies via applyColumnFilters — the KPI RPCs below
  // used to hardcode p_client_name: null, so picking a client narrowed the
  // table but left every KPI tile showing the totals for ALL clients.
  const parsedFiltersForKpis = parseFilters(filters);
  // client_name filter arrives as {op:'eq', v:'x'} (legacy single) or
  // {op:'in', v:['x','y']} (multi-select) — normalize both to an array or
  // null, matching mig 248's p_client_names text[] (NULL = no filter).
  const kpiClientNameRaw = parsedFiltersForKpis?.client_name?.v;
  const kpiClientNames = kpiClientNameRaw ? (Array.isArray(kpiClientNameRaw) ? kpiClientNameRaw : [kpiClientNameRaw]) : null;
  const kpiCompanyIds = companyIds.length ? companyIds : null;

  // Payout KPI sums (DP Status: pending/paid/reverted → $ + count each) —
  // superadmin only, matching the merged section's original superadmin-only
  // scope. Reuses the payout_kpis() RPC from mig 243, scoped by the same
  // company/client/date/search filters as the list above (not the DP/Payout
  // status filters themselves, so all buckets stay comparable while the
  // table narrows to one).
  let payout_kpis = null;
  if (req.user.role === 'superadmin') {
    payout_kpis = { pending: { count: 0, gross: 0 }, paid: { count: 0, gross: 0 }, reverted: { count: 0, gross: 0 } };
    try {
      const { data: kpiRows } = await supabaseAdmin.rpc('payout_kpis', {
        p_company_ids: kpiCompanyIds, p_client_names: kpiClientNames,
        p_date_from: date_from || null, p_date_to: date_to || null, p_search: search || null,
      });
      for (const row of (kpiRows || [])) {
        if (payout_kpis[row.payout_status]) payout_kpis[row.payout_status] = { count: Number(row.cnt) || 0, gross: Number(row.gross) || 0 };
      }
    } catch { /* mig 243's RPC not applied yet — KPI tiles just read zero */ }
  }

  // Payout Status KPIs (the manual tri-state, mig 244) — pending/yes/no →
  // $ + count each, same company/client/date/search scope as payout_kpis
  // above. Reuses payout_confirmed_kpis() from mig 244, same pattern.
  let payout_confirmed_kpis = null;
  if (req.user.role === 'superadmin') {
    payout_confirmed_kpis = { pending: { count: 0, gross: 0 }, yes: { count: 0, gross: 0 }, no: { count: 0, gross: 0 } };
    try {
      const { data: pcRows } = await supabaseAdmin.rpc('payout_confirmed_kpis', {
        p_company_ids: kpiCompanyIds, p_client_names: kpiClientNames,
        p_date_from: date_from || null, p_date_to: date_to || null, p_search: search || null,
      });
      for (const row of (pcRows || [])) {
        if (payout_confirmed_kpis[row.payout_confirmed]) payout_confirmed_kpis[row.payout_confirmed] = { count: Number(row.cnt) || 0, gross: Number(row.gross) || 0 };
      }
    } catch { /* mig 244's RPC not applied yet — tiles just read zero */ }
  }

  // Per-client DP Status breakdown (mig 247) — one card per client the
  // superadmin ticked in Business Rules → DP Status Clients
  // (business_config 'compliance.dp_status_clients'). Deliberately does NOT
  // use kpiClientName (the sales-list Client column filter) — the whole
  // point is to show every configured client side by side regardless of
  // which single client is currently filtered on screen. Company/date/search
  // still narrow it, same as payout_kpis above. Empty/unconfigured → [].
  let payout_kpis_by_client = [];
  if (req.user.role === 'superadmin') {
    try {
      const dpStatusClients = await getConfig(null, 'compliance.dp_status_clients', []);
      if (Array.isArray(dpStatusClients) && dpStatusClients.length) {
        const { data: pcbRows } = await supabaseAdmin.rpc('payout_kpis_by_client', {
          p_company_ids: kpiCompanyIds, p_client_names: dpStatusClients,
          p_date_from: date_from || null, p_date_to: date_to || null, p_search: search || null,
        });
        const byClient = {};
        for (const row of (pcbRows || [])) {
          const c = byClient[row.client_name] || (byClient[row.client_name] = { pending: { count: 0, gross: 0 }, paid: { count: 0, gross: 0 }, reverted: { count: 0, gross: 0 } });
          if (c[row.payout_status]) c[row.payout_status] = { count: Number(row.cnt) || 0, gross: Number(row.gross) || 0 };
        }
        // Keep the order the superadmin configured, not whatever GROUP BY returned.
        payout_kpis_by_client = dpStatusClients.map(client => ({
          client,
          ...(byClient[client] || { pending: { count: 0, gross: 0 }, paid: { count: 0, gross: 0 }, reverted: { count: 0, gross: 0 } }),
        }));
      }
    } catch { /* mig 247's RPC not applied yet — no per-client cards render */ }
  }

  // Paid to closer / Paid to Partner counts (mig 246/249) — plain head-counts,
  // not an RPC (no GROUP BY needed for a single boolean-true count). Same
  // company/client/date/search scope as payout_kpis above — not status or
  // disposition, this is the payout section's own scope.
  let paid_flags = null;
  if (req.user.role === 'superadmin') {
    paid_flags = { paid_to_closer: 0, paid_to_partner: 0 };
    try {
      const scopedPaidCount = (field) => {
        // Approved, not merely stamped — a sale can reach closed_won through
        // the generic update route without ever getting compliance_reviewed_at,
        // and counting it as approved in the list while dropping it here is
        // what made the payout tiles disagree with MATCHES (mig 309).
        // excludePostDate: a post-date is not money owed until it is charged —
        // same rule as payout_kpis (mig 353) and the payout write gate.
        let q = excludePostDate(supabaseAdmin.from('sales').select('id', { count: 'exact', head: true })
          .or('compliance_reviewed_at.not.is.null,status.eq.closed_won'))
          .eq(field, true);
        if (kpiCompanyIds)  q = q.in('company_id', kpiCompanyIds);
        if (kpiClientNames) q = q.in('client_name', kpiClientNames);
        if (date_from) q = q.gte('sale_date', date_from);
        if (date_to)   q = q.lte('sale_date', date_to);
        if (search) { const s = escapeOrValue(search); q = q.or(`customer_name.ilike.%${s}%,customer_phone.ilike.%${s}%,reference_no.ilike.%${s}%`); }
        return q;
      };
      const [{ count: ptc }, { count: ptp }] = await Promise.all([
        scopedPaidCount('paid_to_closer'), scopedPaidCount('paid_to_partner'),
      ]);
      paid_flags = { paid_to_closer: ptc || 0, paid_to_partner: ptp || 0 };
    } catch { /* mig 246/249 not applied yet — tiles just read zero */ }
  }

  res.json({ sales, total: count || 0, page: parseInt(page), limit: parseInt(limit), status_counts, columns: access.catalog, payout_kpis, payout_confirmed_kpis, payout_kpis_by_client, paid_flags });
}));

// ── GET /compliance/transfers ─────────────────────────────────────────────────
router.get('/transfers', asyncHandler(async (req, res) => {
  const { company_id, user_ids, closer_id, status, date_from, date_to, search, page = 1, limit = 50, sort_by, sort_dir, filters } = req.query;

  const access = await resolveColumnAccess(req, TRANSFER_COLUMNS);

  // "Search anything" → matching transfer ids (full id + every form_data cell +
  // normalized_phone). null = RPC missing → legacy column search.
  const transferSearchIds = search ? await searchRecordIds('transfers', search) : null;
  const applyTransferSearch = (q) => {
    if (!search) return q;
    // Only filter by the RPC ids when it actually matched; otherwise fall back to
    // the legacy column search so the bar never goes silently blank.
    if (transferSearchIds && transferSearchIds.length) return q.in('id', transferSearchIds);
    const s = escapeOrValue(search);
    return q.or(`normalized_phone.ilike.%${s}%,form_data->>customer_name.ilike.%${s}%,form_data->>customer_phone.ilike.%${s}%,form_data->>Phone.ilike.%${s}%,form_data->>FirstName.ilike.%${s}%,form_data->>LastName.ilike.%${s}%`);
  };

  // Compliance reconciliation: by default list from the view that also exposes
  // invisible 'refresh' duplicate attempts (migration 089), so every VICIDIAL
  // transfer attempt is a visible, countable, exportable record. Pass
  // include_duplicates=false to read the bare transfers table instead.
  // Global duplicate-handling switch. When OFF, compliance shows NO duplicate UI
  // at all — no synthetic in-place rows, no pills — even for already-flagged
  // records. Reverts to the plain transfers list.
  const { getConfig } = require('../utils/businessConfig');
  const dedupV = await getConfig(null, 'dedup.enabled', true);
  const dedupEnabled = !(dedupV === false || dedupV === 'false' || dedupV === 0 || dedupV === '0');
  const includeDuplicates = dedupEnabled && req.query.include_duplicates !== 'false';
  const offset = (parseInt(page) - 1) * parseInt(limit);

  // readonly_admin company isolation (transfers.company_id = fronter company).
  const roAllowed = await readonlyAllowedCompanyIds(req);
  if (Array.isArray(roAllowed) && company_id && !companyInScope(roAllowed, company_id)) {
    return res.status(403).json({ error: 'That company is outside your allowed scope.' });
  }

  // Same filters either way — built against whichever relation we read from.
  // Free-text search hits normalized_phone + the JSONB form_data keys that
  // hold the customer name / phone (parity with the closer-side phone search).
  const buildQuery = (from) => {
    let q = applySort(
      supabaseAdmin.from(from).select('*', { count: 'exact' }),
      sort_by, sort_dir, access.sortMap, { col: 'created_at', asc: false },
    );
    if (company_id) q = q.eq('company_id', company_id);
    if (!company_id && Array.isArray(roAllowed)) q = scopeToCompanies(q, roAllowed);
    if (user_ids) {
      const ids = user_ids.split(',').filter(Boolean);
      if (ids.length) q = q.in('created_by', ids);
    }
    if (closer_id) q = q.eq('assigned_closer_id', closer_id);
    if (status)    q = q.eq('status', status);
    if (date_from) q = q.gte('created_at', etDateToUtcStart(date_from));
    if (date_to)   q = q.lte('created_at', etDateToUtcEnd(date_to));
    q = applyTransferSearch(q);
    q = applyColumnFilters(q, filters, TRANSFER_COLUMNS, access.blocked);
    // Hide UNCONFIRMED pending-from-dialer rows (lead_id + phone only) — they are
    // not real transfers until the fronter confirms. Mirrors transfers.js. The
    // view exposes the flag after migration 142; before that, the view query
    // errors on the missing column and falls back to the bare table (which has
    // it), so unconfirmed rows are hidden either way.
    q = q.neq('vicidial_pending', true);
    // Dialer ghosts too (mig 271/272): rows the recycled-lead re-arm path
    // created with no customer, no closer and a non-transfer dispo. Clearing
    // vicidial_pending to kill the bogus confirm card had made them look like
    // ordinary transfers here — 8 rows listed for an agent who made 4.
    q = q.eq('dialer_ghost', false);
    return q.range(offset, offset + parseInt(limit) - 1);
  };

  // Fresh HEAD-count query per status (same filters minus status + paging) for
  // the true per-status totals on the stats strip — consistent across pages and
  // immune to PostgREST's 5000-row cap (pending transfers alone exceed 60k).
  const makeTransferBase = (from) => {
    let q = supabaseAdmin.from(from).select('*', { count: 'exact', head: true });
    if (company_id) q = q.eq('company_id', company_id);
    if (!company_id && Array.isArray(roAllowed)) q = scopeToCompanies(q, roAllowed);
    if (user_ids) { const ids = user_ids.split(',').filter(Boolean); if (ids.length) q = q.in('created_by', ids); }
    if (closer_id) q = q.eq('assigned_closer_id', closer_id);
    if (date_from) q = q.gte('created_at', etDateToUtcStart(date_from));
    if (date_to)   q = q.lte('created_at', etDateToUtcEnd(date_to));
    q = applyTransferSearch(q);
    q = applyColumnFilters(q, filters, TRANSFER_COLUMNS, access.blocked);
    return q.neq('vicidial_pending', true)     // unconfirmed pending-from-dialer
             .eq('dialer_ghost', false);      // and rows that were never transfers (mig 271)
  };

  let data, error, count;
  if (includeDuplicates) {
    ({ data, error, count } = await buildQuery('v_compliance_transfer_records'));
    // Deploy-safe: if the view is missing (089 not applied yet) fall back to
    // the bare table so the compliance tab never breaks.
    if (error) ({ data, error, count } = await buildQuery('transfers'));
  } else {
    ({ data, error, count } = await buildQuery('transfers'));
  }
  if (error) return res.status(500).json({ error: error.message });

  let status_counts = null;
  if (!status && parseInt(page) === 1) {
    const src = includeDuplicates ? 'v_compliance_transfer_records' : 'transfers';
    status_counts = await statusCountsExact(() => makeTransferBase(src), TRANSFER_STATUSES);
    // View missing (089 not applied) or empty → fall back to the bare table.
    if (!Object.keys(status_counts).length && src !== 'transfers')
      status_counts = await statusCountsExact(() => makeTransferBase('transfers'), TRANSFER_STATUSES);
  }

  // Fetch profiles for both creator and assigned closer in one query
  const allUserIds = [...new Set([
    ...(data || []).map(t => t.created_by).filter(Boolean),
    ...(data || []).map(t => t.assigned_closer_id).filter(Boolean),
  ])];
  const profileMap = allUserIds.length
    ? await (async () => {
        const { data: p } = await supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', allUserIds);
        const m = {}; (p || []).forEach(x => { m[x.user_id] = x; }); return m;
      })()
    : {};
  const companyMap = await enrichCompanies(data || [], t => t.company_id);

  // Enrich with linked sale data + latest disposition. Include the refreshed
  // original's id too, so a synthetic 'Duplicate · in-place' row can borrow the
  // disposition of the transfer it merged into (the synthetic row has none of
  // its own — that's why the dispo column was blank on those rows).
  const transferIds = [...new Set([
    ...(data || []).map(t => t.id),
    ...(data || []).map(t => t.refreshed_transfer_id),
  ].filter(Boolean))];
  let saleMap = {};
  let latestDispoMap = {};
  if (transferIds.length > 0) {
    const [salesRes, dispoRes] = await Promise.all([
      supabaseAdmin.from('sales')
        .select('id, transfer_id, status, compliance_note, reference_no')
        .in('transfer_id', transferIds),
      supabaseAdmin.from('disposition_actions')
        .select('transfer_id, disposition_name, color, created_at, user_id, setter_role')
        .in('transfer_id', transferIds)
        .order('created_at', { ascending: false }),
    ]);
    (salesRes.data || []).forEach(s => { saleMap[s.transfer_id] = s; });

    const setterIds = [...new Set((dispoRes.data || []).map(d => d.user_id).filter(Boolean))];
    let setterMap = {};
    if (setterIds.length > 0) {
      const { data: sp } = await supabaseAdmin
        .from('user_profiles').select('user_id, first_name, last_name').in('user_id', setterIds);
      (sp || []).forEach(p => { setterMap[p.user_id] = p; });
    }
    (dispoRes.data || []).forEach(d => {
      if (!latestDispoMap[d.transfer_id]) {
        const p = setterMap[d.user_id];
        latestDispoMap[d.transfer_id] = {
          ...d,
          setter_name: p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() || null : null,
        };
      }
    });
  }

  // Duplicate-attempt origin. A transfer is flagged "duplicate" when it's the
  // NEW row a dedup event created — 'reengage' (re-submitted past the dedup
  // window) or 'sale_overlap' (a completed sale already existed on the prior
  // lead). 'refresh' updates an existing row in place, so it isn't a new entry
  // and is intentionally not flagged. Duplicates stay in the normal list so the
  // tab still shows every transfer created (real + duplicate) for easy counting.
  let dupMap = {};
  if (dedupEnabled && transferIds.length > 0) {
    const { data: dedup } = await supabaseAdmin
      .from('transfer_dedup_events')
      .select('transfer_id, prior_transfer_id, event_type, created_at')
      .in('transfer_id', transferIds)
      .in('event_type', ['reengage', 'sale_overlap'])
      .order('created_at', { ascending: false });

    const priorIds = [...new Set((dedup || []).map(d => d.prior_transfer_id).filter(Boolean))];
    let priorMap = {};
    if (priorIds.length) {
      const { data: priors } = await supabaseAdmin
        .from('transfers').select('id, created_at, created_by, status').in('id', priorIds);
      (priors || []).forEach(p => { priorMap[p.id] = p; });
      // Pull in any prior-creator names not already in profileMap.
      const missing = [...new Set((priors || []).map(p => p.created_by).filter(id => id && !profileMap[id]))];
      if (missing.length) {
        const { data: mp } = await supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', missing);
        (mp || []).forEach(p => { profileMap[p.user_id] = p; });
      }
    }
    (dedup || []).forEach(d => {
      if (dupMap[d.transfer_id]) return;   // keep the most recent event per transfer
      const prior = d.prior_transfer_id ? priorMap[d.prior_transfer_id] : null;
      dupMap[d.transfer_id] = {
        duplicate_reason:      d.event_type,
        duplicate_detected_at: d.created_at,
        original_transfer: prior ? {
          id: prior.id,
          created_at: prior.created_at,
          created_by_name: profileName(profileMap, prior.created_by),
          status: prior.status,
        } : (d.prior_transfer_id ? { id: d.prior_transfer_id } : null),
      };
    });
  }

  // Synthetic 'refresh' duplicate rows (from the view) carry the id of the lead
  // they refreshed in refreshed_transfer_id. Resolve those originals so the
  // modal can show the same "original transfer" context as reengage/sale_overlap.
  let refreshedMap = {};
  const refreshedIds = [...new Set((data || [])
    .filter(t => t.record_type === 'duplicate_refresh' && t.refreshed_transfer_id)
    .map(t => t.refreshed_transfer_id))];
  if (refreshedIds.length) {
    const { data: rts } = await supabaseAdmin
      .from('transfers').select('id, created_at, created_by, status').in('id', refreshedIds);
    (rts || []).forEach(p => { refreshedMap[p.id] = p; });
    const missing = [...new Set((rts || []).map(p => p.created_by).filter(id => id && !profileMap[id]))];
    if (missing.length) {
      const { data: mp } = await supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', missing);
      (mp || []).forEach(p => { profileMap[p.user_id] = p; });
    }
  }

  // For ANY duplicate row with no closer/disposition of its own — the in-place
  // refresh rows AND a re-transfer flagged against a prior lead (e.g. a customer
  // already sold) — borrow the closer + disposition from that related ORIGINAL
  // transfer, so the record shows who worked it and how instead of a blank row.
  const originalIds = [...new Set([
    ...Object.keys(refreshedMap),
    ...Object.values(dupMap).map(d => d.original_transfer?.id),
  ].filter(Boolean))];
  const borrowDispo = {}, borrowCloser = {};
  if (originalIds.length) {
    const [bd, bt] = await Promise.all([
      supabaseAdmin.from('disposition_actions')
        .select('transfer_id, disposition_name, color, user_id, setter_role, created_at')
        .in('transfer_id', originalIds).order('created_at', { ascending: false }),
      supabaseAdmin.from('transfers').select('id, assigned_closer_id').in('id', originalIds),
    ]);
    const need = [...new Set([
      ...(bd.data || []).map(a => a.user_id),
      ...(bt.data || []).map(t => t.assigned_closer_id),
    ].filter(id => id && !profileMap[id]))];
    if (need.length) {
      const { data: np } = await supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', need);
      (np || []).forEach(p => { profileMap[p.user_id] = p; });
    }
    (bd.data || []).forEach(a => { if (!borrowDispo[a.transfer_id]) borrowDispo[a.transfer_id] = { ...a, setter_name: profileName(profileMap, a.user_id) }; });
    (bt.data || []).forEach(t => { if (t.assigned_closer_id) borrowCloser[t.id] = t.assigned_closer_id; });
  }

  const enriched = (data || []).map(t => {
    const sale = saleMap[t.id] || null;
    const dup  = dupMap[t.id] || null;
    // A synthetic refresh row IS the duplicate record — flag it directly rather
    // than via dupMap (which only covers reengage / sale_overlap real rows).
    const isRefreshDup = t.record_type === 'duplicate_refresh';
    const refreshed = isRefreshDup && t.refreshed_transfer_id ? refreshedMap[t.refreshed_transfer_id] : null;
    // The related original (refresh target or prior lead) to borrow from.
    const relatedId = t.refreshed_transfer_id || dup?.original_transfer?.id || null;
    const borrowedCloserId = (!t.assigned_closer_id && relatedId) ? borrowCloser[relatedId] : null;
    return {
      ...t,
      created_by_name:       profileName(profileMap, t.created_by),
      assigned_closer_name:  profileName(profileMap, t.assigned_closer_id) || (borrowedCloserId ? profileName(profileMap, borrowedCloserId) : null),
      company_name:          companyMap[t.company_id]?.name || null,
      sale_id:               sale?.id || null,
      sale_status:           sale?.status || null,
      sale_compliance_note:  sale?.compliance_note || null,
      sale_reference_no:     sale?.reference_no || null,
      // A duplicate row has no disposition of its own → fall back to the original
      // transfer it refreshed / duplicates, so the record isn't blank.
      latest_disposition:    latestDispoMap[t.id] || (relatedId ? (latestDispoMap[relatedId] || borrowDispo[relatedId]) : null) || null,
      is_duplicate:          isRefreshDup ? true : !!dup,
      duplicate_reason:      isRefreshDup ? 'refresh' : (dup?.duplicate_reason || null),
      duplicate_detected_at: isRefreshDup ? t.created_at : (dup?.duplicate_detected_at || null),
      original_transfer:     isRefreshDup
        ? (refreshed
            ? { id: refreshed.id, created_at: refreshed.created_at, created_by_name: profileName(profileMap, refreshed.created_by), status: refreshed.status }
            : (t.refreshed_transfer_id ? { id: t.refreshed_transfer_id } : null))
        : (dup?.original_transfer || null),
    };
  });

  const transfers = await maskForReadonly(enriched, 'transfers', req);
  res.json({ transfers, total: count || 0, page: parseInt(page), limit: parseInt(limit), status_counts, dedup_enabled: dedupEnabled, columns: access.catalog });
}));

// ── GET /compliance/callbacks ─────────────────────────────────────────────────
// company_type=fronter|closer filters callbacks from companies of that type
router.get('/callbacks', asyncHandler(async (req, res) => {
  const { company_id, user_ids, status, priority, date_from, date_to, created_from, created_to, company_type, search, page = 1, limit = 50, sort_by, sort_dir, filters } = req.query;

  const access = await resolveColumnAccess(req, CALLBACK_COLUMNS);

  let scopeCompanyIds = null;
  if (company_type) {
    const { data: typeCompanies } = await supabaseAdmin
      .from('companies').select('id').eq('company_type', company_type);
    scopeCompanyIds = (typeCompanies || []).map(c => c.id);
    if (!scopeCompanyIds.length) {
      return res.json({ callbacks: [], total: 0, page: 1, limit: parseInt(limit) });
    }
  }

  // readonly_admin company isolation — fold the allow-list into scopeCompanyIds
  // so both the list query and the status-count base honour it (intersect with
  // any company_type scope). A specific ?company_id outside scope 403s.
  const roAllowed = await readonlyAllowedCompanyIds(req);
  if (Array.isArray(roAllowed)) {
    if (company_id && !companyInScope(roAllowed, company_id)) return res.status(403).json({ error: 'That company is outside your allowed scope.' });
    scopeCompanyIds = scopeCompanyIds ? scopeCompanyIds.filter(id => roAllowed.includes(id)) : roAllowed.slice();
  }

  let query = applySort(
    supabaseAdmin.from('callbacks').select('*', { count: 'exact' }),
    sort_by, sort_dir, access.sortMap, { col: 'callback_at', asc: false },
  );

  if (company_id) {
    query = query.eq('company_id', company_id);
  } else if (scopeCompanyIds) {
    query = query.in('company_id', scopeCompanyIds);
  }

  if (user_ids) {
    const ids = user_ids.split(',').filter(Boolean);
    if (ids.length) query = query.in('user_id', ids);
  }
  if (status)       query = query.eq('status', status);
  if (priority)     query = query.eq('priority', priority);
  if (date_from)    query = query.gte('callback_at', etDateToUtcStart(date_from));
  if (date_to)      query = query.lte('callback_at', etDateToUtcEnd(date_to));
  if (created_from) query = query.gte('created_at',  etDateToUtcStart(created_from));
  if (created_to)   query = query.lte('created_at',  etDateToUtcEnd(created_to));
  if (search)     { const s = escapeOrValue(search); query = query.or(`customer_name.ilike.%${s}%,customer_phone.ilike.%${s}%`); }
  query = applyColumnFilters(query, filters, CALLBACK_COLUMNS, access.blocked);

  const offset = (parseInt(page) - 1) * parseInt(limit);
  query = query.range(offset, offset + parseInt(limit) - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // True per-status totals for the strip (same filters minus status + paging).
  // Page 1 only — totals are page-independent, so paging never re-runs this.
  let status_counts = null;
  if (!status && parseInt(page) === 1) {
    const makeCallbackBase = () => {
      let q = supabaseAdmin.from('callbacks').select('*', { count: 'exact', head: true });
      if (company_id) q = q.eq('company_id', company_id);
      else if (scopeCompanyIds) q = q.in('company_id', scopeCompanyIds);
      if (user_ids) { const ids = user_ids.split(',').filter(Boolean); if (ids.length) q = q.in('user_id', ids); }
      if (priority)     q = q.eq('priority', priority);
      if (date_from)    q = q.gte('callback_at', etDateToUtcStart(date_from));
      if (date_to)      q = q.lte('callback_at', etDateToUtcEnd(date_to));
      if (created_from) q = q.gte('created_at',  etDateToUtcStart(created_from));
      if (created_to)   q = q.lte('created_at',  etDateToUtcEnd(created_to));
      if (search) { const s = escapeOrValue(search); q = q.or(`customer_name.ilike.%${s}%,customer_phone.ilike.%${s}%`); }
      return applyColumnFilters(q, filters, CALLBACK_COLUMNS, access.blocked);
    };
    status_counts = await statusCountsExact(makeCallbackBase, CALLBACK_STATUSES);
  }

  const [profileMap, companyMap] = await Promise.all([
    enrichProfiles(data || [], c => c.user_id),
    enrichCompanies(data || [], c => c.company_id),
  ]);

  const enriched = (data || []).map(c => ({
    ...c,
    user_name:    profileName(profileMap, c.user_id),
    company_name: companyMap[c.company_id]?.name         || null,
    company_type: companyMap[c.company_id]?.company_type || null,
  }));

  const callbacks = await maskForReadonly(enriched, 'callbacks', req);
  res.json({ callbacks, total: count || 0, page: parseInt(page), limit: parseInt(limit), status_counts, columns: access.catalog });
}));

// ── GET /compliance/callbacks/phone-history ──────────────────────────────────
// All callbacks for a given phone number across all companies + agents.
// Sorted oldest-first so "first" is index 0.
router.get('/callbacks/phone-history', asyncHandler(async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'phone required' });

  const { data, error } = await supabaseAdmin
    .from('callbacks')
    .select('*')
    .eq('customer_phone', phone)
    .order('created_at', { ascending: true });

  if (error) return res.status(500).json({ error: error.message });

  const rows = data || [];

  // Enrich user + company in one pass
  const userIds    = [...new Set(rows.map(r => r.user_id).filter(Boolean))];
  const companyIds = [...new Set(rows.map(r => r.company_id).filter(Boolean))];

  const [profileMap, companyMap2] = await Promise.all([
    enrichProfiles(rows, r => r.user_id),
    companyIds.length
      ? supabaseAdmin.from('companies').select('id,name').in('id', companyIds)
          .then(({ data: co }) => Object.fromEntries((co || []).map(c => [c.id, c.name])))
      : Promise.resolve({}),
  ]);

  const enriched = rows.map((r, i) => ({
    ...r,
    agent_name:   profileName(profileMap, r.user_id)  || 'Unknown',
    company_name: companyMap2[r.company_id]            || null,
    is_first:     i === 0,
  }));

  // Stats
  const pending_count  = enriched.filter(r => r.status === 'pending').length;
  const first          = enriched[0] || null;

  res.json({
    phone,
    total:         enriched.length,
    pending_count,
    first_agent:   first?.agent_name   || null,
    first_company: first?.company_name || null,
    first_at:      first?.created_at   || null,
    callbacks:     enriched,
  });
}));

// ── GET /compliance/callback-numbers ─────────────────────────────────────────
router.get('/callback-numbers', asyncHandler(async (req, res) => {
  const { company_id, status, search, page = 1, limit = 50 } = req.query;

  let query = supabaseAdmin
    .from('callback_numbers')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (company_id) query = query.eq('company_id', company_id);
  if (status)     query = query.eq('status', status);
  if (search) {
    const s = escapeOrValue(search);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(search).trim());
    query = query.or(
      `phone_number.ilike.%${s}%,customer_name.ilike.%${s}%` + (isUuid ? `,id.eq.${String(search).trim()}` : '')
    );
  }

  const offset = (parseInt(page) - 1) * parseInt(limit);
  query = query.range(offset, offset + parseInt(limit) - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  if (!data?.length) return res.json({ numbers: [], total: 0, page: parseInt(page), limit: parseInt(limit) });

  // Owner profiles
  const ownerIds = [...new Set(data.map(n => n.owner_id).filter(Boolean))];
  const profileMap = {};
  if (ownerIds.length) {
    const { data: profiles } = await supabaseAdmin
      .from('user_profiles').select('user_id,first_name,last_name').in('user_id', ownerIds);
    (profiles || []).forEach(p => { profileMap[p.user_id] = p; });
  }

  const companyMap = await enrichCompanies(data, n => n.company_id);

  // Attempt counts per number (single bulk query)
  const numberIds = data.map(n => n.id);
  const { data: attemptRows } = await supabaseAdmin
    .from('callback_number_attempts')
    .select('callback_number_id, outcome')
    .in('callback_number_id', numberIds)
    .order('attempted_at', { ascending: false });

  const attemptMap = {};
  (attemptRows || []).forEach(a => {
    if (!attemptMap[a.callback_number_id]) {
      attemptMap[a.callback_number_id] = { count: 0, last_outcome: a.outcome };
    }
    attemptMap[a.callback_number_id].count++;
  });

  // Claim counts
  const { data: claimRows } = await supabaseAdmin
    .from('callback_number_claims')
    .select('callback_number_id')
    .in('callback_number_id', numberIds);
  const claimMap = {};
  (claimRows || []).forEach(c => { claimMap[c.callback_number_id] = (claimMap[c.callback_number_id] || 0) + 1; });

  const numbers = data.map(n => ({
    ...n,
    owner_name:    profileName(profileMap, n.owner_id),
    company_name:  companyMap[n.company_id]?.name || null,
    attempt_count: attemptMap[n.id]?.count || 0,
    last_outcome:  attemptMap[n.id]?.last_outcome || null,
    owner_count:   claimMap[n.id] || 0,
  }));

  res.json({ numbers, total: count || 0, page: parseInt(page), limit: parseInt(limit) });
}));

// ── GET /compliance/callback-numbers/:id ──────────────────────────────────────
router.get('/callback-numbers/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [numberRes, claimsRes, attemptsRes, historyRes] = await Promise.all([
    supabaseAdmin.from('callback_numbers').select('*').eq('id', id).single(),
    supabaseAdmin.from('callback_number_claims')
      .select('*').eq('callback_number_id', id).order('owned_from', { ascending: false }),
    supabaseAdmin.from('callback_number_attempts')
      .select('*').eq('callback_number_id', id).order('attempted_at', { ascending: false }),
    supabaseAdmin.from('callback_number_history')
      .select('*').eq('callback_number_id', id).order('created_at', { ascending: false }),
  ]);

  if (numberRes.error || !numberRes.data) return res.status(404).json({ error: 'Number not found' });

  const number   = numberRes.data;
  const claims   = claimsRes.data   || [];
  const attempts = attemptsRes.data || [];
  const history  = historyRes.data  || [];

  // Bulk enrich all user IDs in one query
  const allUserIds = [...new Set([
    number.owner_id,
    ...claims.map(c => c.owner_id),
    ...attempts.map(a => a.caller_id),
    ...history.map(h => h.actor_id),
  ].filter(Boolean))];

  const profileMap = {};
  if (allUserIds.length) {
    const { data: profiles } = await supabaseAdmin
      .from('user_profiles').select('user_id,first_name,last_name').in('user_id', allUserIds);
    (profiles || []).forEach(p => { profileMap[p.user_id] = p; });
  }

  // Linked transfer
  let transfer = null;
  if (number.source === 'transfer' && number.source_id) {
    const { data: tr } = await supabaseAdmin
      .from('transfers').select('id,form_data,status,created_at').eq('id', number.source_id).single();
    transfer = tr || null;
  }

  const companyMap = await enrichCompanies([number], n => n.company_id);

  res.json({
    number: {
      ...number,
      owner_name:   profileName(profileMap, number.owner_id),
      company_name: companyMap[number.company_id]?.name || null,
    },
    claims: claims.map(c => ({
      ...c,
      owner_name: profileName(profileMap, c.owner_id) || 'Unknown',
    })),
    attempts: attempts.map(a => ({
      ...a,
      caller_name: profileName(profileMap, a.caller_id) || 'Unknown',
    })),
    history: history.map(h => ({
      ...h,
      actor_name: h.actor_id ? (profileName(profileMap, h.actor_id) || 'Unknown') : 'System',
    })),
    transfer,
  });
}));

// ── GET /compliance/callback-audit-log ───────────────────────────────────────
// Full status-change audit trail for callbacks. Supports company/actor/date filters.
router.get('/callback-audit-log', asyncHandler(async (req, res) => {
  const { company_id, actor_id, date_from, date_to, page = 1, limit = 50 } = req.query;
  const lim = Math.min(parseInt(limit) || 50, 500);
  const off = (parseInt(page) - 1) * lim;

  let query = supabaseAdmin
    .from('callback_audit_log')
    .select('*, companies(name)', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(off, off + lim - 1);

  if (company_id) query = query.eq('company_id', company_id);
  if (actor_id)   query = query.eq('actor_id', actor_id);
  if (date_from)  query = query.gte('created_at', etDateToUtcStart(date_from));
  if (date_to)    query = query.lte('created_at', etDateToUtcEnd(date_to));

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // Enrich with actor display names
  const actorIds = [...new Set((data || []).map(e => e.actor_id).filter(Boolean))];
  let actorMap = {};
  if (actorIds.length) {
    const { data: profiles } = await supabaseAdmin
      .from('user_profiles')
      .select('user_id, first_name, last_name')
      .in('user_id', actorIds);
    (profiles || []).forEach(p => {
      actorMap[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown';
    });
  }

  const entries = (data || []).map(e => ({
    ...e,
    actor_name:   actorMap[e.actor_id] || 'System',
    company_name: e.companies?.name   || null,
    callback_deleted: e.callback_id === null,
  }));

  res.json({ entries, total: count || 0, page: parseInt(page), limit: lim });
}));

// ============================================================================
// Bulk status update — search by reference / policy numbers, preview, apply
//
//   POST /compliance/sales/bulk-search
//     body: { refs: string[] }   (max 500 entries, whitespace-trimmed)
//     resp: { matched: SaleSummary[], unmatched: string[], duplicates: string[] }
//
//   POST /compliance/sales/bulk-status
//     body: { ids: string[], new_status: string, reason?: string }
//     resp: { updated: number, skipped: [{id, reason}], results: [{id, status}] }
//
// Reference matching is exact (case-insensitive). The lookup tries each ref
// against three columns in order: sales.reference_no, sales.form_data->>'SaleReferenceNo',
// and sales.form_data->>'PolicyNumber' (plus snake_case + lowercase variants
// admins commonly use in Form Builder). First hit wins.
//
// The "reason" body field is required when the new_status belongs to a
// cancellation/loss category (cancelled, compliance_cancelled, closed_lost,
// chargeback, dispute) so the compliance team always records *why* a
// cancellation happened. The reason is appended to compliance_note + the
// edit_history audit entry.
// ============================================================================

const POLICY_KEYS = ['PolicyNumber', 'policy_number', 'policy_no', 'PolicyNo'];
const REF_KEYS    = ['SaleReferenceNo', 'sale_reference_no', 'reference_no', 'ReferenceNo'];

// Status keys that require a reason. Catalog-driven would be cleaner but we
// keep it static here so the rule survives even if business_config is
// unreachable; the legacy lifecycle keys cover the cancellation cases.
const CANCEL_LIKE_STATUSES = new Set([
  'cancelled', 'compliance_cancelled', 'closed_lost', 'chargeback', 'dispute',
]);

// Module-level guard: tracks whether sales.cancellation_date has been seen.
// PostgREST returns code 42703 / message contains "cancellation_date" when
// the column is missing (mig 075 not yet applied). We flip this flag and
// stop selecting/writing the column until the process restarts. Restart
// after applying the migration re-probes on the first read.
let _hasCancellationDate = true;
const looksLikeMissingCancelCol = (e) =>
  e && typeof e === 'object' && (
    e.code === '42703' ||
    /cancellation_date/i.test(String(e.message || '')) ||
    /column.*does not exist/i.test(String(e.message || ''))
  );

// Strip characters that PostgREST .in() and .or() treat as syntax. We never
// permit them inside ref/policy strings (they're not valid identifiers in
// practice) so dropping them is safer than escaping and avoids 400s caused
// by user input like "P-001, P-002" being pasted into a single cell.
const sanitizeRef = (s) => String(s ?? '').replace(/[,()'"\\]/g, '').trim();

// Chunk so a single PostgREST URL never exceeds the safe length (the
// .in() filter and .or() filter both get embedded in the query string).
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

router.post('/sales/bulk-search', asyncHandler(async (req, res) => {
  const rawRefs = Array.isArray(req.body?.refs) ? req.body.refs : [];
  // Sanitize first so duplicate-detection runs on the cleaned-up form.
  const cleaned = rawRefs.map(sanitizeRef).filter(Boolean);
  if (!cleaned.length) return res.status(400).json({ error: 'No reference numbers provided.' });
  if (cleaned.length > 500) return res.status(400).json({ error: 'Too many references in one batch (max 500). Split the list.' });

  const refs = [];
  const duplicates = [];
  const seen = new Set();
  for (const r of cleaned) {
    const k = r.toLowerCase();
    if (seen.has(k)) duplicates.push(r);
    else { seen.add(k); refs.push(r); }
  }

  const SELECT_COLS = _hasCancellationDate
    ? 'id, reference_no, status, customer_name, customer_phone, sale_date, monthly_payment, company_id, fronter_id, closer_id, plan, form_data, compliance_note, edit_history, transfer_id, cancellation_date'
    : 'id, reference_no, status, customer_name, customer_phone, sale_date, monthly_payment, company_id, fronter_id, closer_id, plan, form_data, compliance_note, edit_history, transfer_id';
  const chunks = chunk(refs, 50);
  const saleById = new Map();

  // For each chunk, run TWO targeted reads:
  //  1. reference_no exact match (case-insensitive via .or ilike).
  //  2. form_data JSON-key match across REF_KEYS + POLICY_KEYS.
  // Each chunk wrapped in try/catch so one bad batch doesn't kill the rest.
  for (const batch of chunks) {
    try {
      // Direct column — single .or() with ilike per ref keeps it case-insensitive
      // and uses the trgm index when present.
      const refOr = batch.map(r => `reference_no.ilike.${r}`).join(',');
      if (refOr) {
        const { data, error } = await supabaseAdmin.from('sales').select(SELECT_COLS).or(refOr);
        if (error) {
          if (looksLikeMissingCancelCol(error)) {
            _hasCancellationDate = false;
            // Retry without the column.
            const fallbackCols = 'id, reference_no, status, customer_name, customer_phone, sale_date, monthly_payment, company_id, fronter_id, closer_id, plan, form_data, compliance_note, edit_history, transfer_id';
            const r2 = await supabaseAdmin.from('sales').select(fallbackCols).or(refOr);
            if (r2.error) logger.warn('BULK_SEARCH_REF', r2.error.message);
            (r2.data || []).forEach(r => saleById.set(r.id, r));
          } else {
            logger.warn('BULK_SEARCH_REF', error.message);
          }
        } else {
          (data || []).forEach(r => saleById.set(r.id, r));
        }
      }

      // JSON-key matches — one .or() per JSON key so the query stays in a
      // single URL even at 50 refs × 7 keys.
      for (const key of [...REF_KEYS, ...POLICY_KEYS]) {
        const jsonOr = batch.map(r => `form_data->>${key}.ilike.${r}`).join(',');
        if (!jsonOr) continue;
        const { data, error } = await supabaseAdmin.from('sales').select(SELECT_COLS).or(jsonOr);
        if (error) { logger.warn(`BULK_SEARCH_${key}`, error.message); continue; }
        (data || []).forEach(r => saleById.set(r.id, r));
      }
    } catch (e) {
      logger.error('BULK_SEARCH_CHUNK', `Chunk failed`, e);
    }
  }
  const sales = [...saleById.values()];

  // Hydrate human-readable company / closer / fronter names in one round-trip.
  const companyIds = [...new Set(sales.map(s => s.company_id).filter(Boolean))];
  const userIds    = [...new Set(sales.flatMap(s => [s.fronter_id, s.closer_id]).filter(Boolean))];
  const [{ data: cos }, { data: profiles }] = await Promise.all([
    companyIds.length
      ? supabaseAdmin.from('companies').select('id, name').in('id', companyIds)
      : Promise.resolve({ data: [] }),
    userIds.length
      ? supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', userIds)
      : Promise.resolve({ data: [] }),
  ]);
  const coName  = Object.fromEntries((cos || []).map(c => [c.id, c.name]));
  const usrName = Object.fromEntries((profiles || []).map(p => [p.user_id, `${p.first_name || ''} ${p.last_name || ''}`.trim()]));

  // Resolve which input ref produced each sale (so the UI can show
  // "P-100 → matched", "P-999 → not found"). A sale may match more than one
  // ref (rare); we attribute it to the first match.
  const matchedRefSet = new Set();
  const summaries = sales.map(s => {
    const fdRefs = []
      .concat(...REF_KEYS.map(k => [s.form_data?.[k]]))
      .concat(...POLICY_KEYS.map(k => [s.form_data?.[k]]))
      .map(v => (v == null ? '' : String(v).toLowerCase()));
    const all = new Set([String(s.reference_no || '').toLowerCase(), ...fdRefs].filter(Boolean));
    const matchedRef = refs.find(r => all.has(r.toLowerCase())) || s.reference_no || null;
    if (matchedRef) matchedRefSet.add(matchedRef.toLowerCase());
    return {
      id:              s.id,
      reference_no:    s.reference_no,
      policy_number:   POLICY_KEYS.map(k => s.form_data?.[k]).find(Boolean) || null,
      matched_via:     matchedRef,
      status:          s.status,
      customer_name:   s.customer_name,
      customer_phone:  s.customer_phone,
      sale_date:       s.sale_date,
      monthly_payment: s.monthly_payment,
      plan:            s.plan,
      company_id:      s.company_id,
      company_name:    coName[s.company_id] || null,
      fronter_name:    usrName[s.fronter_id] || null,
      closer_name:     usrName[s.closer_id]  || null,
      compliance_note: s.compliance_note || null,
    };
  });

  const unmatched = refs.filter(r => !matchedRefSet.has(r.toLowerCase()));
  res.json({ matched: summaries, unmatched, duplicates });
}));

// Normalize a date input to YYYY-MM-DD. Accepts ISO timestamp, YYYY-MM-DD,
// MM/DD/YYYY, Excel-serial numbers, or empty string. Returns null when the
// input is empty or unparseable so a bad date never silently overwrites.
function normalizeDate(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (!s) return null;
  // ISO 8601 first (covers YYYY-MM-DD and full timestamp).
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return isoMatch.slice(1).join('-');
  // M/D/YYYY or MM/DD/YYYY.
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2,'0')}-${us[2].padStart(2,'0')}`;
  // Excel serial — number of days since 1899-12-30.
  if (/^\d+(\.\d+)?$/.test(s)) {
    const ms = (parseFloat(s) - 25569) * 86400 * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

router.post('/sales/bulk-status', asyncHandler(async (req, res) => {
  // Wrap the whole handler in an explicit try/catch and return the actual
  // failure to the client. The default errorHandler buries the message
  // behind "Internal server error" which makes diagnosing field-shape /
  // schema / catalog issues impossible from the browser. This is a
  // compliance-only route (already permission-gated), so leaking the error
  // text to the operator is acceptable + necessary.
  try {
  const userId = req.user.id;
  const role   = req.user.role;
  const body   = req.body || {};

  // The endpoint accepts either:
  //   - { ids: ["uuid", "uuid"], new_status, reason, cancellation_date }
  //   - { updates: [{ id, cancellation_date?, reason? }], new_status, reason, cancellation_date }
  // Per-row fields override the top-level ones. The bulk fields stay as the
  // fallback so the operator can apply the same date/reason to every row
  // without typing it 50 times.
  const new_status          = String(body.new_status || '').trim();
  const bulkReason          = String(body.reason || '').trim();
  const bulkReasonKey       = String(body.cancellation_reason_key || '').trim() || null;
  const bulkCancelDate      = normalizeDate(body.cancellation_date);
  const bulkChargebackDate  = normalizeDate(body.chargeback_date);
  const bulkChargebackAmt   = Number.isFinite(parseFloat(body.chargeback_amount)) ? parseFloat(body.chargeback_amount) : null;
  let updates             = Array.isArray(body.updates) ? body.updates : null;
  if (!updates) {
    const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
    updates = ids.map(id => ({ id }));
  }
  updates = updates.filter(u => u && u.id);

  if (!updates.length)       return res.status(400).json({ error: 'No sale ids provided.' });
  if (updates.length > 500)  return res.status(400).json({ error: 'Too many ids in one batch (max 500).' });
  if (!new_status)           return res.status(400).json({ error: 'new_status is required.' });

  const isCancelLike = CANCEL_LIKE_STATUSES.has(new_status);
  if (isCancelLike && !bulkReason && !updates.every(u => String(u.reason || '').trim())) {
    return res.status(400).json({ error: 'A reason is required when applying a cancellation status (either bulk-level or on every row).' });
  }
  if (bulkCancelDate === null && body.cancellation_date) {
    return res.status(400).json({ error: 'The bulk cancellation_date could not be parsed. Use YYYY-MM-DD or MM/DD/YYYY.' });
  }

  const { getConfig } = require('../utils/businessConfig');
  const catalog = await getConfig(null, 'compliance.status_catalog', null);
  // Defensive: filter out null/undefined entries before .map() — a
  // malformed catalog row would otherwise throw "Cannot read properties
  // of null (reading 'enabled')" and 500 the whole request.
  const allowed = Array.isArray(catalog) && catalog.length
    ? new Set(catalog.filter(s => s && s.key && s.enabled !== false).map(s => s.key))
    : new Set(['open','sold','cancelled','follow_up','closed_won','closed_lost','pending_review','needs_revision','compliance_cancelled','chargeback','dispute']);
  if (!allowed.has(new_status)) {
    return res.status(400).json({ error: `"${new_status}" is not an allowed status. Allowed: ${[...allowed].join(', ')}` });
  }

  const ids = updates.map(u => u.id);
  const now = new Date().toISOString();
  // Wider SELECT — we need the prior-state for each affected row so the
  // batch payload can replay it on revert.
  const fetchCols = () => _hasCancellationDate
    ? 'id, status, edit_history, compliance_note, cancellation_date, cancellation_reason_key, chargeback_date, chargeback_amount, compliance_locked_at'
    : 'id, status, edit_history, compliance_note';

  // Chunked SELECT — .in('id', list) embeds every UUID in the URL query
  // string. 500 × ~37 chars + encoding crosses the ~16KB PostgREST URL
  // ceiling and shows up as "TypeError: fetch failed" with no useful
  // .cause. Batch 100 IDs per request — well clear of any proxy limit.
  const rows = [];
  const idChunks = chunk(ids, 100);
  for (const batch of idChunks) {
    let { data, error } = await supabaseAdmin
      .from('sales').select(fetchCols()).in('id', batch);
    if (error && looksLikeMissingCancelCol(error)) {
      _hasCancellationDate = false;
      const r2 = await supabaseAdmin.from('sales').select(fetchCols()).in('id', batch);
      data = r2.data; error = r2.error;
    }
    if (error) return res.status(500).json({ error: error.message, code: error.code || null });
    if (data?.length) rows.push(...data);
  }

  const byId = new Map((rows || []).map(r => [r.id, r]));
  const results = [];
  const skipped = [];
  // Prior-state payload for the batch row — captured BEFORE the patch
  // mutates each sale so the revert flow can replay precisely. We only
  // push entries for rows that actually got updated (no payload for
  // skipped rows).
  const batchPayload = [];

  for (const upd of updates) {
    const sale = byId.get(upd.id);
    if (!sale) { skipped.push({ id: upd.id, reason: 'Not found' }); continue; }

    // Per-row overrides win; bulk values are the fallback.
    const rowReason = String(upd.reason || '').trim() || bulkReason;
    const rowDateRaw = upd.cancellation_date !== undefined && upd.cancellation_date !== null && upd.cancellation_date !== ''
      ? upd.cancellation_date
      : (bulkCancelDate || null);
    const rowDate = rowDateRaw ? normalizeDate(rowDateRaw) : null;
    if (upd.cancellation_date && rowDate === null) {
      skipped.push({ id: upd.id, reason: `Bad cancellation_date "${upd.cancellation_date}"` });
      continue;
    }
    if (isCancelLike && !rowReason) {
      skipped.push({ id: upd.id, reason: 'Reason required for cancellation status' });
      continue;
    }

    const existingCancelDate = sale.cancellation_date ?? null;
    if (sale.status === new_status && (!rowDate || existingCancelDate === rowDate)) {
      skipped.push({ id: sale.id, reason: `Already ${new_status}${rowDate ? ` on ${rowDate}` : ''}` });
      continue;
    }

    const history = Array.isArray(sale.edit_history) ? sale.edit_history : [];
    const noteLine = rowReason
      ? `${now.slice(0,10)} · ${new_status}${rowDate ? ` (eff ${rowDate})` : ''}: ${rowReason}`
      : null;
    const newNote = noteLine
      ? (sale.compliance_note ? `${sale.compliance_note}\n${noteLine}` : noteLine)
      : sale.compliance_note;

    const patch = {
      status: new_status,
      updated_at: now,
      compliance_note: newNote,
      edit_history: [...history, {
        editor_id: userId,
        role,
        action: 'bulk_status_update',
        previous_status: sale.status,
        new_status,
        reason: rowReason || null,
        cancellation_date: rowDate,
        edited_at: now,
      }],
    };
    // cancellation_date semantics: write it when the status is cancel-like
    // OR when the caller explicitly sent one (so admins can backfill).
    if ((isCancelLike || rowDate) && _hasCancellationDate) patch.cancellation_date = rowDate;
    // Cancellation reason key — per-row override wins, else bulk-level.
    const rowReasonKey = String(upd.cancellation_reason_key || '').trim() || bulkReasonKey;
    if (rowReasonKey) patch.cancellation_reason_key = rowReasonKey;
    // Chargeback fields — only meaningful when status === 'chargeback'.
    if (new_status === 'chargeback') {
      const rowCbDate = normalizeDate(upd.chargeback_date) || bulkChargebackDate || rowDate;
      const rowCbAmt  = Number.isFinite(parseFloat(upd.chargeback_amount)) ? parseFloat(upd.chargeback_amount) : bulkChargebackAmt;
      if (rowCbDate) patch.chargeback_date = rowCbDate;
      if (rowCbAmt !== null && rowCbAmt !== undefined) patch.chargeback_amount = rowCbAmt;
    }
    if (['closed_won', 'closed_lost', 'cancelled', 'compliance_cancelled', 'needs_revision', 'chargeback', 'dispute'].includes(new_status)) {
      patch.compliance_reviewed_by = userId;
      patch.compliance_reviewed_at = now;
    }
    let { error: updateErr } = await supabaseAdmin.from('sales').update(patch).eq('id', sale.id);
    if (updateErr && looksLikeMissingCancelCol(updateErr) && 'cancellation_date' in patch) {
      // Race: column was present at SELECT but missing here (or schema cache
      // stale). Strip it and retry once so the rest of the patch still lands.
      _hasCancellationDate = false;
      const { cancellation_date, ...patchWithout } = patch;
      const r2 = await supabaseAdmin.from('sales').update(patchWithout).eq('id', sale.id);
      updateErr = r2.error;
    }
    if (updateErr) { skipped.push({ id: sale.id, reason: updateErr.message }); continue; }
    results.push({ id: sale.id, previous_status: sale.status, new_status, cancellation_date: _hasCancellationDate ? rowDate : null });
    batchPayload.push({
      sale_id:                          sale.id,
      previous_status:                  sale.status,
      previous_compliance_note:         sale.compliance_note ?? null,
      previous_cancellation_date:       sale.cancellation_date ?? null,
      previous_cancellation_reason_key: sale.cancellation_reason_key ?? null,
      previous_chargeback_date:         sale.chargeback_date ?? null,
      previous_chargeback_amount:       sale.chargeback_amount ?? null,
      previous_compliance_locked_at:    sale.compliance_locked_at ?? null,
    });
  }

  // Create the batch row so the operator can list past operations + revert
  // any of them. Fire-and-forget on failure: a missing batch row never
  // blocks the actual status updates (which already landed).
  let batchId = null;
  if (results.length) {
    try {
      const { data: actor } = await supabaseAdmin.auth.admin.getUserById(userId);
      const actorName = actor?.user?.user_metadata?.first_name
        ? `${actor.user.user_metadata.first_name} ${actor.user.user_metadata.last_name || ''}`.trim()
        : (actor?.user?.email || null);
      const { data: batchRow } = await supabaseAdmin.from('compliance_status_batches').insert({
        created_by:              userId,
        created_by_name:         actorName,
        new_status,
        reason:                  bulkReason || null,
        cancellation_reason_key: bulkReasonKey || null,
        cancellation_date:       bulkCancelDate || null,
        chargeback_date:         bulkChargebackDate || null,
        chargeback_amount:       bulkChargebackAmt || null,
        applied_count:           results.length,
        payload:                 batchPayload,
      }).select('id').single();
      batchId = batchRow?.id || null;
    } catch (e) {
      logger.warn('COMPLIANCE_BULK_STATUS_BATCH', `batch insert failed: ${e.message}`);
    }
  }

  // Sale statuses just changed → bust the SPIFF auto-metric cache so live
  // progress (e.g. revenue / approved-sale counters) reflects this immediately
  // when the SpiffWidget refetches on its sales-realtime tick.
  if (results.length) { try { await spiffOnSalesChanged(); } catch { /* non-critical */ } }

  logger.success('COMPLIANCE_BULK_STATUS', `User ${userId} → ${new_status} on ${results.length} sale(s) · batch ${batchId || '(skipped)'}`);
  res.json({ updated: results.length, results, skipped, batch_id: batchId });
  } catch (e) {
    logger.error('COMPLIANCE_BULK_STATUS', 'Handler threw', e);
    // undici wraps the real failure in e.cause — surface it so "fetch failed"
    // doesn't hide an ECONNREFUSED / EAI_AGAIN / URL-too-long.
    const cause = e?.cause;
    return res.status(500).json({
      error:    e?.message || 'Bulk status update failed',
      code:     e?.code     || cause?.code     || null,
      errno:    cause?.errno || null,
      syscall:  cause?.syscall || null,
      hostname: cause?.hostname || null,
      cause:    cause ? (cause.message || String(cause)) : null,
      where:    e?.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : null,
    });
  }
}));

// ============================================================================
// Bulk-status batches — list + revert.
//
//   GET    /compliance/bulk-status/batches            list (last 200, newest first)
//   GET    /compliance/bulk-status/batches/:id        one batch w/ payload
//   DELETE /compliance/bulk-status/batches/:id        revert + mark reverted
//
// Revert replays the prior-state snapshots in the payload back onto each
// sale. Only un-reverted batches can be reverted (idempotency). Audit log
// gets a 'bulk_status_reverted' entry on every affected sale.
// ============================================================================
router.get('/bulk-status/batches', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('compliance_status_batches')
    .select('id, created_by, created_by_name, created_at, new_status, reason, cancellation_reason_key, cancellation_date, chargeback_date, chargeback_amount, applied_count, reverted_at, reverted_by')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ batches: data || [] });
}));

router.get('/bulk-status/batches/:id', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('compliance_status_batches')
    .select('*').eq('id', req.params.id).maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data)  return res.status(404).json({ error: 'Batch not found' });
  res.json({ batch: data });
}));

router.delete('/bulk-status/batches/:id', asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const role = req.user.role;
  // Only superadmin + compliance_manager can revert.
  if (role !== 'superadmin' && role !== 'compliance_manager') {
    return res.status(403).json({ error: 'Only compliance_manager or superadmin can revert a batch.' });
  }

  const { data: batch, error: fetchErr } = await supabaseAdmin
    .from('compliance_status_batches').select('*').eq('id', req.params.id).single();
  if (fetchErr || !batch) return res.status(404).json({ error: 'Batch not found' });
  if (batch.reverted_at)  return res.status(409).json({ error: 'Batch already reverted', reverted_at: batch.reverted_at });

  const payload = Array.isArray(batch.payload) ? batch.payload : [];
  const now = new Date().toISOString();
  const restored = [];
  const skipped = [];

  for (const snap of payload) {
    if (!snap?.sale_id) { skipped.push({ id: null, reason: 'No sale_id in snapshot' }); continue; }
    const { data: current } = await supabaseAdmin
      .from('sales').select('id, status, edit_history').eq('id', snap.sale_id).maybeSingle();
    if (!current) { skipped.push({ id: snap.sale_id, reason: 'Sale no longer exists' }); continue; }

    const history = Array.isArray(current.edit_history) ? current.edit_history : [];
    const revertPatch = {
      status:                  snap.previous_status,
      compliance_note:         snap.previous_compliance_note,
      cancellation_date:       snap.previous_cancellation_date,
      cancellation_reason_key: snap.previous_cancellation_reason_key,
      chargeback_date:         snap.previous_chargeback_date,
      chargeback_amount:       snap.previous_chargeback_amount,
      compliance_locked_at:    snap.previous_compliance_locked_at,
      updated_at:              now,
      edit_history: [...history, {
        editor_id: userId, role,
        action: 'bulk_status_reverted',
        batch_id: batch.id,
        previous_status: current.status,
        new_status: snap.previous_status,
        edited_at: now,
      }],
    };
    let { error: updErr } = await supabaseAdmin.from('sales').update(revertPatch).eq('id', snap.sale_id);
    if (updErr && /cancellation_date|chargeback_date|chargeback_amount|cancellation_reason_key|compliance_locked_at/i.test(String(updErr.message || ''))) {
      // Strip newer columns + retry once for deployments where a column is missing.
      const minimal = { status: snap.previous_status, compliance_note: snap.previous_compliance_note, updated_at: now, edit_history: revertPatch.edit_history };
      const r2 = await supabaseAdmin.from('sales').update(minimal).eq('id', snap.sale_id);
      updErr = r2.error;
    }
    if (updErr) { skipped.push({ id: snap.sale_id, reason: updErr.message }); continue; }
    restored.push(snap.sale_id);
  }

  await supabaseAdmin.from('compliance_status_batches')
    .update({ reverted_at: now, reverted_by: userId })
    .eq('id', batch.id);

  if (restored.length) { try { await spiffOnSalesChanged(); } catch { /* non-critical */ } }

  logger.success('COMPLIANCE_BULK_STATUS_REVERT', `User ${userId} reverted batch ${batch.id} — ${restored.length} restored, ${skipped.length} skipped`);
  res.json({ batch_id: batch.id, restored: restored.length, skipped });
}));

module.exports = router;
