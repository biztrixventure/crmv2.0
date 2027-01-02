/**
 * VICIdial -> CRM integration (one-directional).
 *
 * Ingest (no CRM session — the VICIdial server fires these; guarded by a shared
 * token in the URL, set VICIDIAL_INGEST_TOKEN):
 *   GET|POST /api/vicidial/fronter-xfer  ?key=&code=&phone=&agent=
 *       On XFER → create a PENDING transfer (code + phone), routed to the CRM
 *       user mapped from the VICIdial agent.
 *   GET|POST /api/vicidial/closer-dispo   ?key=&code=&dispo=&talk_time=&agent=
 *       On a closer disposition → match the code → record the disposition onto
 *       that transfer so the fronter sees the outcome.
 *
 * API (CRM session — the fronter's app):
 *   GET  /api/vicidial/pending            — my pending-from-dialer transfers
 *   POST /api/vicidial/pending/:id/confirm— fill remaining fields + confirm
 *
 * Matching is exact on transfers.vicidial_vendor_code (idempotent — a duplicate
 * fire updates, never duplicates). Routing is by user_profiles.vicidial_agent_id.
 */
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { normPhone } = require('../utils/uploadService');
const { titleCaseFormData } = require('../utils/titleCase');
const { expandStateInFormData } = require('../utils/stateMap');
const { isSuperAdmin, getCounterpartCompanyIds, activeUserNames } = require('../models/helpers');
const { latestDisposition, leadStatusByCode, leadAgentByCode, boxPrefixes, refreshBoxes, resolveLeadIdByAgentDate, fetchAgentRoster, getBoxes, lookupCallsByPhone, lookupCallsByPhoneDiag, normalizeLeadCode, leadFieldCustomer, parseVendorCode, boxForCode } = require('../utils/dialerBoxes');
const notifications = require('../utils/notificationService');
const { getConfig } = require('../utils/businessConfig');

const ingest = express.Router();
const api = express.Router();

// ── shared-secret guard for the public ingest endpoints ──────────────────────
const requireToken = (req, res, next) => {
  const expected = process.env.VICIDIAL_INGEST_TOKEN;
  const got = req.query.key || req.headers['x-vici-key'];
  if (!expected || got !== expected) return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
};

// Resolve a dialer agent id → CRM user + their (active) company.
//
// VICIdial agents live on user_profiles.vicidial_agent_ids and that stays the
// first answer. Any OTHER dialer (migration 320) maps its agents in
// dialer_agent_links instead, because a CallTools login is not a VICIdial agent
// id and putting both in one column would make "TMC100789" ambiguous across
// products. The fallback is checked only when the profile columns miss, so no
// existing resolution changes. opts.accountId scopes the fallback to one dialer
// when the caller knows it (two dialers may both have an agent called "1001").
async function resolveAgent(agentId, opts = {}) {
  if (!agentId) return { userId: null, companyId: null };
  const a = String(agentId).trim();
  // A user may have several dialer ids (one per box) in vicidial_agent_ids[];
  // match any of them. CASE-INSENSITIVE: the dialer can send an id in a different
  // case than was mapped (Tmc100789 vs TMC100789) — try the original + uppercase
  // (CRM ids are stored uppercase by migration 121 + the save endpoint). Falls
  // back to the legacy single column if the array isn't migrated (111).
  const variants = [...new Set([a, a.toUpperCase()])];
  // Gather EVERY profile carrying this dialer id — the same id can (wrongly) sit on
  // several profiles (duplicate/split people, or two people sharing a dialer login).
  // Picking one at random (the old `.limit(1)` with no ORDER) made a transfer land
  // in a different company run-to-run — the source of the small day-to-day count
  // drift between companies. Resolve it DETERMINISTICALLY below.
  const userIds = new Set();
  for (const v of variants) {
    const { data } = await supabaseAdmin.from('user_profiles').select('user_id').contains('vicidial_agent_ids', [v]);
    for (const p of (data || [])) userIds.add(p.user_id);
  }
  if (!userIds.size) {   // legacy single-column fallback (pre-migration 111)
    for (const v of variants) {
      const { data } = await supabaseAdmin.from('user_profiles').select('user_id').eq('vicidial_agent_id', v);
      for (const p of (data || [])) userIds.add(p.user_id);
    }
  }
  const ids = [...userIds];
  let linkedCompanyId = null;
  if (!ids.length) {
    // Generic dialer agent map. Wrapped: before migration 320 is applied the
    // table does not exist, and a dialer webhook must degrade to "agent not
    // mapped" rather than 500 and be retried for ever.
    try {
      let q = supabaseAdmin.from('dialer_agent_links')
        .select('user_id, company_id, account_id, created_at')
        .ilike('external_agent_id', a)          // no wildcards = case-insensitive equality
        .not('user_id', 'is', null)
        .order('created_at', { ascending: true });
      if (opts.accountId) q = q.eq('account_id', opts.accountId);
      const { data: links } = await q;
      const link = (links || [])[0];
      if (link) { ids.push(link.user_id); linkedCompanyId = link.company_id || null; }
    } catch { /* table not there yet — fall through to "not mapped" */ }
  }
  if (!ids.length) return { userId: null, companyId: null };
  // A link that names its own company is the answer: that is an operator
  // saying "this dialer agent works for THIS company", which outranks whatever
  // role order the user happens to have.
  if (linkedCompanyId) return { userId: ids[0], companyId: linkedCompanyId };
  // Among all matching profiles, keep only those with an ACTIVE company role and
  // pick the one whose active role is OLDEST (stable) — so a no-company duplicate
  // never wins (which would drop the transfer to company=null) and the choice is
  // the same every time. A genuinely shared id still needs the duplicate profiles
  // cleaned up in the CRM, but attribution no longer flip-flops.
  const { data: roles } = await supabaseAdmin
    .from('user_company_roles').select('user_id, company_id, created_at')
    .in('user_id', ids).eq('is_active', true)
    .order('created_at', { ascending: true });
  if (roles && roles.length) return { userId: roles[0].user_id, companyId: roles[0].company_id };
  return { userId: ids.sort()[0], companyId: null };   // matched a person but no active company
}

// Is this CRM user closer-side? Guards the one field that must never hold a
// fronter: transfers.assigned_closer_id. Cached briefly because it runs on the
// closer-dispo webhook, which is a hot path — a role change taking a minute to
// propagate here is harmless, whereas a query per disposition is not.
const _closerSideCache = new Map();   // userId → { ok, until }
const CLOSER_SIDE_TTL = 60 * 1000;
const CLOSER_SIDE_LEVELS = new Set(['closer', 'closer_manager']);

async function isCloserSideUser(userId) {
  if (!userId) return false;
  const hit = _closerSideCache.get(userId);
  if (hit && hit.until > Date.now()) return hit.ok;
  let ok = false;
  try {
    const { data } = await supabaseAdmin
      .from('user_company_roles')
      .select('custom_roles(level)')
      .eq('user_id', userId).eq('is_active', true);
    ok = (data || []).some(r => CLOSER_SIDE_LEVELS.has(r.custom_roles?.level));
  } catch { ok = false; }   // fail closed: don't stamp a closer we can't verify
  _closerSideCache.set(userId, { ok, until: Date.now() + CLOSER_SIDE_TTL });
  if (_closerSideCache.size > 2000) {
    const now = Date.now();
    for (const [k, v] of _closerSideCache) if (v.until <= now) _closerSideCache.delete(k);
  }
  return ok;
}

// A GLOBAL dispo-map row (company_id IS NULL) applies to every company — map a
// dialer code once and it resolves regardless of which company the closer's
// agent lands in. Company-specific rows still win when present.
async function globalDispoName(rawCode) {
  if (!rawCode) return null;
  const { data } = await supabaseAdmin.from('vicidial_dispo_map')
    .select('disposition_name').is('company_id', null).eq('vici_code', rawCode).not('disposition_name', 'is', null).maybeSingle();
  return data?.disposition_name || null;
}

// Resolve a raw dialer code → mapped CRM disposition, bumping the per-company hit
// counter (auto-records unmapped codes for the inbox). Falls back to a global
// mapping when the company has none. Returns { disposition_name } or null.
async function bumpDispoMap(companyId, rawCode) {
  if (!rawCode) return null;
  const now = new Date().toISOString();
  let companyRow = null;
  if (companyId) {
    const { data: m } = await supabaseAdmin.from('vicidial_dispo_map')
      .select('id, disposition_name, hits').eq('company_id', companyId).eq('vici_code', rawCode).maybeSingle();
    companyRow = m || null;
    if (companyRow) {
      // Hit counter is analytics only — don't block the webhook response on it (Y1).
      supabaseAdmin.from('vicidial_dispo_map').update({ hits: (companyRow.hits || 0) + 1, last_seen_at: now }).eq('id', companyRow.id).then(() => {}, () => {});
    } else {
      await supabaseAdmin.from('vicidial_dispo_map')
        .insert({ company_id: companyId, vici_code: rawCode, hits: 1, last_seen_at: now }).then(() => {}, () => {});
    }
  }
  if (companyRow?.disposition_name) return { disposition_name: companyRow.disposition_name };
  const g = await globalDispoName(rawCode);
  return g ? { disposition_name: g } : null;
}

// Does this disposition require the closer to fill the sale form before it
// counts (disposition_configs.opens_sale_form)? Company-specific row wins, else
// global. Drives the "Confirm → open sale form" closer flow instead of auto-apply.
async function dispoOpensSaleForm(companyId, dispoName) {
  if (!dispoName) return false;
  const { data } = await supabaseAdmin.from('disposition_configs')
    .select('opens_sale_form, company_id').eq('name', dispoName).eq('is_active', true)
    .or(`company_id.is.null,company_id.eq.${companyId}`)
    .order('company_id', { ascending: true, nullsFirst: false }).limit(1).maybeSingle();
  return !!data?.opens_sale_form;
}

// Timing-race reconcile: a closer can disposition a transferred call BEFORE the
// fronter dispositions their leg (which is what fires fronter-xfer + creates the
// transfer). That dispo queues with no transfer. When the transfer finally
// lands, attach the most recent pending dispo for the same phone. Fault-tolerant
// — never blocks the transfer write.
async function reconcileQueuedDispoForTransfer(transfer, norm) {
  if (!norm || !transfer?.id) return;
  try {
    const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data: pend } = await supabaseAdmin.from('vicidial_closer_dispo_queue')
      .select('*').eq('status', 'pending').is('transfer_id', null)
      .eq('normalized_phone', norm).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!pend) return;
    // A sale-form disposition just links to the transfer → the closer still gets
    // the "Confirm → open sale form" prompt. Everything else applies straight.
    if (await dispoOpensSaleForm(pend.company_id, pend.disposition_name)) {
      await supabaseAdmin.from('vicidial_closer_dispo_queue').update({ transfer_id: transfer.id }).eq('id', pend.id);
    } else {
      // Use the transfer's REAL state so applyCloserDispo never overwrites an
      // existing closer or downgrades a completed/rejected transfer to assigned
      // (the new manual-create / confirm call sites can pass a worked transfer).
      const { data: real } = await supabaseAdmin.from('transfers')
        .select('id, company_id, created_by, assigned_closer_id, status').eq('id', transfer.id).maybeSingle();
      const tgt = real || { id: transfer.id, company_id: transfer.company_id, assigned_closer_id: null, status: 'pending' };
      await applyCloserDispo({
        transfer: tgt,
        dispoCompanyId: pend.company_id, closerUserId: pend.closer_user_id,
        dispoName: pend.disposition_name, rawDispo: pend.raw_dispo,
      });
      await supabaseAdmin.from('vicidial_closer_dispo_queue')
        .update({ status: 'applied', transfer_id: transfer.id }).eq('id', pend.id);
    }
    logger.success('VICIDIAL_XFER', `Reconciled queued dispo ${pend.id} → transfer ${transfer.id} (phone ${norm})`);
  } catch { /* non-critical */ }
}

// Read-only mapped-name lookup (no hit bump) — company-specific then global.
async function lookupDispoName(companyId, rawCode) {
  if (!rawCode) return null;
  if (companyId) {
    const { data: m } = await supabaseAdmin.from('vicidial_dispo_map')
      .select('disposition_name').eq('company_id', companyId).eq('vici_code', rawCode).maybeSingle();
    if (m?.disposition_name) return m.disposition_name;
  }
  return await globalDispoName(rawCode);
}

// ── Transfers waiting on a dialer id (mig 382) ──────────────────────────────
// A closer disposition whose dialer id was on no profile left the transfer with
// no closer. The id is kept on the row (closer_dispo_agent); this credits every
// such transfer once the id resolves to a closer, by the SAME two rules
// applyCloserDispo uses: resolveAgent names the person, and only a closer-side
// user who did not create the transfer may be its closer. It fills empty closer
// fields only -- it never replaces a closer already there.
// Returns { credited, unknown: [{ agent, transfers, first_at, last_at }] }, where
// unknown = ids that still resolve to nobody.
async function creditCloserDispoAgents({ onlyAgents = null } = {}) {
  const out = { credited: 0, unknown: [] };
  const { data, error } = await supabaseAdmin.rpc('app_uncredited_closer_agents');
  if (error) return { ...out, skipped: error.message };   // backend ahead of mig 382
  const want = onlyAgents ? new Set(onlyAgents.map(a => String(a).toUpperCase())) : null;
  for (const row of (data || [])) {
    if (want && !want.has(row.agent)) continue;
    const { userId } = await resolveAgent(row.agent);
    if (!userId) { out.unknown.push(row); continue; }
    if (!(await isCloserSideUser(userId))) continue;      // a fronter's own id: not a closer
    // A still-pending transfer becomes "assigned", as it would have live.
    const a = await supabaseAdmin.from('transfers')
      .update({ assigned_closer_id: userId, assigned_to: userId, status: 'assigned' })
      .eq('closer_dispo_agent', row.agent).is('assigned_closer_id', null)
      .or(`created_by.is.null,created_by.neq.${userId}`).eq('status', 'pending').select('id');
    const b = await supabaseAdmin.from('transfers')
      .update({ assigned_closer_id: userId, assigned_to: userId })
      .eq('closer_dispo_agent', row.agent).is('assigned_closer_id', null)
      .or(`created_by.is.null,created_by.neq.${userId}`).select('id');
    const n = (a.data || []).length + (b.data || []).length;
    if (a.error || b.error) logger.warn('VICIDIAL_CREDIT', `${row.agent}: ${(a.error || b.error).message}`);
    if (n) { out.credited += n; logger.success('VICIDIAL_CREDIT', `${n} transfer(s) credited to ${userId} from dialer id ${row.agent}`); }
  }
  return out;
}

// Apply a closer disposition onto a transfer: stamp vicidial fields, claim the
// closer (so the fronter sees the name), and log a disposition_action with the
// matching config's colour/id (mirrors a manual CRM disposition).
async function applyCloserDispo({ transfer, dispoCompanyId, closerUserId, dispoName, rawDispo, talk, agent }) {
  const now = new Date().toISOString();
  const updates = {
    vicidial_dispo: rawDispo || null,
    vicidial_dispo_at: now,
    vicidial_talk_time: Number.isFinite(talk) ? talk : null,
    vicidial_agent: undefined,
  };
  // Only a CLOSER may be stamped as the transfer's closer. The dispo webhook
  // accepts whatever agent id the dialer sends, and a fronter dispositioning
  // their own lead (very common — they mark NI seconds after transferring)
  // fires it too. With no check, resolveAgent turned that fronter into the
  // "closer" of their own transfer, so the fronter's name showed where the
  // closer's should be. 2,472 transfers are in that state, 519 in the last 30
  // days. The disposition itself is still recorded against whoever set it —
  // only the closer field is protected.
  const closerOk = !!closerUserId
    && closerUserId !== transfer.created_by
    && await isCloserSideUser(closerUserId);
  if (closerOk && !transfer.assigned_closer_id) {
    updates.assigned_closer_id = closerUserId;
    updates.assigned_to = closerUserId;
    // Mirror the manual flow: a transfer a closer has worked is "assigned", not
    // "pending" — so it shows in the closer's assigned tab + compliance + admin.
    // Only promote a still-pending transfer (never downgrade completed/rejected).
    if (!transfer.status || transfer.status === 'pending') updates.status = 'assigned';
  }
  // Keep the dialer id that set this disposition (mig 382). When the id is not
  // on any profile yet, the closer cannot be credited now -- but with the id
  // kept on the row, creditCloserDispoAgents credits it the day the id is
  // added. An id that resolves to someone who may NOT be the closer (a fronter
  // marking their own lead) is never kept: it would overwrite a real closer's.
  const agentId = String(agent || '').trim().toUpperCase();
  if (agentId && (!closerUserId || closerOk)) updates.closer_dispo_agent = agentId.slice(0, 40);
  // The transfers UPDATE, the dispo-config lookup, and the duplicate check are all
  // independent (none reads another's result) — run them together (Y1) instead of
  // three serial round-trips on the hot webhook path.
  const cfgQuery = dispoName
    ? supabaseAdmin.from('disposition_configs')
        .select('id, color').eq('name', dispoName).eq('is_active', true)
        .or(`company_id.is.null,company_id.eq.${dispoCompanyId}`)
        .order('company_id', { ascending: true, nullsFirst: false }).limit(1).maybeSingle()
    : Promise.resolve({ data: null });
  // Y2 — VICIdial re-fires the Dispo URL for the same call. Skip the INSERT if an
  // IDENTICAL disposition already landed on this transfer in the last 12s (a
  // retry). A DIFFERENT dispo (a genuine quick correction) has a different
  // disposition_name → not matched here → proceeds normally (original Fix A design).
  // Index-backed on transfer_id (idx_disp_actions_transfer).
  const dupQuery = dispoName
    ? supabaseAdmin.from('disposition_actions')
        .select('id').eq('transfer_id', transfer.id).eq('disposition_name', dispoName)
        .gte('created_at', new Date(Date.now() - 12_000).toISOString()).limit(1).maybeSingle()
    : Promise.resolve({ data: null });

  // Deploy-order safe: before mig 382 the column is not there, and a closer's
  // disposition must still land.
  const saveTransfer = async () => {
    let r = await supabaseAdmin.from('transfers').update(updates).eq('id', transfer.id);
    if (r.error && updates.closer_dispo_agent && /closer_dispo_agent/.test(r.error.message || '')) {
      const { closer_dispo_agent: _drop, ...rest } = updates;
      r = await supabaseAdmin.from('transfers').update(rest).eq('id', transfer.id);
    }
    return r;
  };
  const [{ error }, { data: cfg }, { data: dupe }] = await Promise.all([
    saveTransfer(),
    cfgQuery,
    dupQuery,
  ]);
  if (error) throw new Error(error.message);

  if (dispoName) {
    if (dupe) { logger.info('VICIDIAL_DISPO', `Skipped duplicate "${dispoName}" on ${transfer.id} (<12s dialer retry)`); return; }
    try {
      // NEVER send a null color (column is NOT NULL → silent insert failure = the
      // dispo "fetched" but never shows). Default to grey. user_id falls back to
      // the transfer's closer; genuinely-unknown setter needs migration 119.
      // Same guard as assigned_closer_id above (closerOk), not just the raw
      // resolved agent — a fronter re-dialling her own recycled lead must never
      // be recorded here either. Before this, assigned_closer_id stayed correctly
      // protected (null) while THIS row silently took the fronter's id anyway —
      // her own re-dial ended up in the CRM as if a closer had worked the call.
      const { error: insErr } = await supabaseAdmin.from('disposition_actions').insert({
        transfer_id: transfer.id, company_id: dispoCompanyId,
        user_id: (closerOk ? closerUserId : null) || transfer.assigned_closer_id || null,
        disposition_config_id: cfg?.id || null, disposition_name: dispoName,
        color: cfg?.color || '#6b7280', note: `From dialer (${rawDispo})`, setter_role: 'closer',
      });
      if (insErr) logger.warn('VICIDIAL_DISPO', `disposition_actions insert failed for ${transfer.id}: ${insErr.message}`);
    } catch (e) { logger.warn('VICIDIAL_DISPO', `dispo insert error ${transfer.id}: ${e.message}`); }
  }
}

// VICIdial recycles lead_id (and therefore our vendor_lead_code) for a genuinely
// NEW contact attempt weeks/months later. Without this, the code below treated a
// recycled lead as "the same transfer already exists" and only patched
// vicidial_agent/normalized_phone — assigned_closer_id/status/vicidial_dispo stayed
// frozen from the FIRST time it was ever transferred, so a stale (possibly
// off-shift) closer's name kept showing on the fronter dashboard forever, no
// matter who actually worked today's call.
//
// This is now the CLOSER path only. A fronter XFER on a recycled lead no longer
// comes through here at all: since migration 291 it inserts its own transfer
// (xfer_seq + 1) and leaves the earlier row completely untouched, which is the
// only way the fronter gets credit for a call they really made and the only way
// the earlier call's history survives. What remains here is the case where the
// CLOSER dialled an existing lead again: the fronter created nothing, so only
// the stale closer attribution is cleared — the disposition re-attributes to
// whoever actually took THIS call — and status/vicidial_pending are left exactly
// as they are. Re-arming the confirm card here would pop "complete the transfer"
// onto a fronter's dashboard for a transfer they never made (migrations 267/272).
//
// Never touches a lead that already produced a real sale.
const STALE_HOURS = 20;   // dialer-day boundary — matches fetchAndApplyDispo's "oldish" cutoff
async function resetIfStale(tr) {
  const last = tr.vicidial_dispo_at || tr.created_at;
  if (!last) return tr;
  const ageHours = (Date.now() - new Date(last).getTime()) / 3600000;
  if (ageHours < STALE_HOURS) return tr;
  if (!tr.assigned_closer_id && !tr.vicidial_dispo) return tr;   // nothing stale to clear
  const { data: sold } = await supabaseAdmin.from('sales').select('id').eq('transfer_id', tr.id).limit(1).maybeSingle();
  if (sold) return tr;   // this lead already converted — never rewrite sold history
  // Always safe to clear: the previous call's closer + dialer outcome.
  const resetFields = {
    assigned_closer_id: null, assigned_to: null,
    vicidial_dispo: null, vicidial_dispo_at: null, vicidial_talk_time: null,
  };
  await supabaseAdmin.from('transfers').update(resetFields).eq('id', tr.id);
  logger.info('VICIDIAL_XFER', `Recycled lead — cleared stale closer on transfer ${tr.id} (${ageHours.toFixed(0)}h idle) (closer re-call — pending untouched)`);
  return { ...tr, ...resetFields };
}

// How close together two XFER webhooks for the same (code, fronter) must land to
// be the SAME transfer event fired twice rather than a genuine re-transfer of a
// recycled lead. The dialer retries within seconds; a fronter re-transferring a
// customer takes a full call cycle at minimum. Two minutes sits well clear of
// both. This is the ONLY thing that collapses two XFERs onto one row now — see
// the long note in /fronter-xfer.
const XFER_DEDUP_MS = 2 * 60 * 1000;

// Drop null/undefined/blank values from a patch. The dialer sends every token in
// the Dispo Call URL whether or not the lead has it, so roughly one XFER in six
// arrives with empty first/last/car fields. Spreading those straight over an
// existing row ERASES real customer data — the reported "the info disappeared
// and it just says Lead". A blank from the dialer means "no news", never "clear
// this field", so it must not survive into an UPDATE.
const stripBlank = (obj) => Object.fromEntries(
  Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
);

// A LEAD CODE, OR NOTHING — never a template that failed to resolve.
//
// Every dialer builds these URLs by substitution, and every dialer sends the
// LITERAL placeholder when a token is wrong or the field is empty: VICIdial
// sends "--A--vendor_lead_code--B--", CallTools' connector buttons send
// "CT{id}". Treated as a code, that text becomes the vendor_lead_code of every
// affected transfer — so they all share one "code", and a later disposition
// matches whichever of them it finds first, attaching a closer's outcome to a
// stranger's lead. An unresolved token means the dialer told us nothing, and
// nothing is exactly what it should be worth.
const realCode = (v) => {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (/[{}]/.test(s)) return '';                 // {id}, {{lead_id}}, CT{id}
  if (/--[AB]--/i.test(s)) return '';            // VICIdial's own --A--token--B--
  if (/^(null|undefined|none|n\/a)$/i.test(s)) return '';
  return s;
};

// WHAT NAMES THIS TRANSFER — A LEAD CODE, OR FAILING THAT THE CALL ITSELF.
//
// The handler used to demand a lead code and refuse without one. Measured on
// the live CallTools tenant: the last five real XFER presses all arrived with
// `code: null`, because the automation's contact merge fields resolve to
// nothing in the disposition trigger — only call-level fields (call_id,
// call_at) and the phone came through. Each of those was a fronter who pressed
// transfer, watched the CRM and got NOTHING: no card, no bell, no push. The
// webhook answers 200 so the dialer will not retry, which is what made the
// failure silent rather than noisy.
//
// A lead code was never the point. It is a stable NAME for the call, and the
// dialer's own per-call id is just as stable and is there when the lead code is
// not. Nothing downstream changes: duplicate webhooks for one press carry the
// same call id so they still collapse on the existing (code, created_by)
// dedup, and a genuine re-transfer weeks later is a different call, which is
// exactly what migration 291 wants.
//
// realCode() guards both inputs, because an unrendered `{{call_id}}` or a
// literal "None" is not an id. The CALL- prefix is claimed by no dialer box, so
// parseVendorCode reports exact:false and nothing ever tries to resolve one of
// these against a VICIdial cluster as though it were a lead.
function xferCode(p, agent) {
  const code = normalizeLeadCode(realCode(p && p.code), agent);
  if (code) return { code, fromCall: false };
  // press_id is the connector-button event's own id. It is deliberately NOT
  // sent as call_id: the id of the call a button press belongs to points at the
  // PREVIOUS call in CallTools, which had QA scoring the wrong recording. This
  // names the transfer without going anywhere near the recording lookup.
  const callId = realCode((p && (p.call_id || p.uniqueid || p.press_id)) || '');
  if (!callId) return { code: '', fromCall: false };
  return { code: `CALL-${callId.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 16)}`, fromCall: true };
}

// ASK THE DIALER FOR THE CUSTOMER WHEN THE WEBHOOK DIDN'T CARRY THEM.
//
// Roughly one XFER in six arrives with empty first/last tokens, and the fronter
// dashboard then renders the literal word "Lead" with no other detail. Filling
// from another CRM row only works when this customer has been transferred
// before — measured on the live data, most of these have NEVER been seen here
// (the three numbers reported had zero sibling rows in any company), so there is
// nothing in the CRM to copy from. VICIdial itself always holds the lead: the
// webhook simply didn't send it.
//
// So go and get it. lead_field_info by lead_id is the authoritative source and
// dialerBoxes.leadFieldCustomer already wraps it (parallel per-field, cached,
// falls back across boxes, returns null for a down box rather than throwing).
//
// Best-effort by construction: only ever FILLS blanks, never overwrites, and any
// failure leaves the transfer exactly as it was.
const DIALER_FIELD_MAP = {
  customer_name:    'customer_name',
  customer_address: 'Address',
  customer_state:   'State',
  customer_zip:     'Zip',
};
async function enrichFromDialer(transferId, code, phone) {
  const parsed = parseVendorCode(code);
  // `exact` false means the prefix named no box — a bare lead_id is unique only
  // per box, so looking it up could name a different customer entirely.
  if (!parsed || !parsed.exact || !parsed.leadId) return false;
  // The same holds for a prefix two boxes share (wavetechpk + wti_flexo on WTI):
  // boxes[0] would write the OTHER box's customer into this transfer. The phone
  // settles which box it is; no phone, no fill.
  const box = await boxForCode(parsed, phone);
  if (!box) return false;
  const cust = await leadFieldCustomer(box, parsed.leadId);
  if (!cust || !cust.customer_name) return false;

  const { data: tr } = await supabaseAdmin
    .from('transfers').select('form_data').eq('id', transferId).maybeSingle();
  if (!tr) return false;
  const fd = tr.form_data || {};
  const blank = (k) => String(fd[k] ?? '').trim() === '';

  const patch = {};
  for (const [from, to] of Object.entries(DIALER_FIELD_MAP)) {
    if (cust[from] && blank(to)) patch[to] = cust[from];
  }
  // The dashboard reads FirstName before customer_name, so split the name across
  // both — otherwise the card still falls through to "Lead".
  if (cust.customer_name && blank('FirstName')) {
    const [f, ...rest] = String(cust.customer_name).trim().split(/\s+/);
    patch.FirstName = f;
    if (rest.length && blank('LastName')) patch.LastName = rest.join(' ');
  }
  if (!Object.keys(patch).length) return false;

  await supabaseAdmin.from('transfers')
    .update({ form_data: { ...fd, ...patch } }).eq('id', transferId);
  logger.success('VICIDIAL_XFER', `Filled ${Object.keys(patch).join('/')} on transfer ${transferId} from dialer lead ${parsed.leadId}`);
  return true;
}

// Ring buffer of recent fronter-xfer hits — the symmetric diagnostic to
// dispo-debug, so we can SEE which fronter transfers did/didn't create a CRM
// transfer (agent not mapped / non-transfer dispo / created). In-memory only.
const recentXfer = [];
ingest.get('/xfer-debug', requireToken, (req, res) => res.json({ recent: recentXfer }));

// ── INGEST: fronter XFER → pending transfer (code + phone only) ──────────────
//
// Held in a named const, not written inline on the route, because ANOTHER
// dialer's webhook runs this exact handler. /api/dialer/hook/:token (migration
// 320) normalizes a CallTools / generic payload into these same parameters and
// invokes this function directly — so the dedup window, the XFER gate, the
// hand-entered merge, the recycled-lead sequence and the queued-dispo reconcile
// are the SAME code for every dialer, not a second implementation that drifts.
const fronterXferHandler = asyncHandler(async (req, res) => {
  const p = { ...req.query, ...req.body };
  const agent = String(p.agent || '').trim();
  const rawCode = String(p.code || '').trim();
  const { code, fromCall: codeFromCall } = xferCode(p, agent);
  const phone = String(p.phone || '').trim();
  const norm  = normPhone(phone);
  // Full lead detail — matches the Dispo Call URL template in
  // docs/VICIDIAL_CRM_INTEGRATION.md §8. Previously only code/phone/agent/dispo
  // were read, so the fronter's pending-transfer card could only ever show a bare
  // phone number even though the dialer already sends all of this.
  const first    = String(p.first || '').trim();
  const last     = String(p.last || '').trim();
  const carMake  = String(p.car_make || '').trim();
  const carModel = String(p.car_model || '').trim();
  const carYear  = String(p.car_year || '').trim();
  const address  = String(p.address || '').trim();
  const city     = String(p.city || '').trim();
  const state    = String(p.state || '').trim();
  const zip      = String(p.zip || '').trim();
  const email    = String(p.email || '').trim();
  // THE PENDING CARD PREFILLS THE PHONE ONLY. The fronter is on the call and
  // types the customer's details themselves; dialer list data is often stale or
  // junk ("Hhhh Fghhh") and must not land in the form fields. Everything the
  // dialer sent is kept verbatim under form_data.dialer — QA's call context and
  // the closer can read it — and on Confirm any field the fronter left blank is
  // filled from it (see /pending/:id/confirm). Nothing is thrown away; nothing
  // is pre-typed into the form except the number.
  const leadFormData = {
    cli_number: norm || null, customer_phone: phone, Phone: phone,
    dialer: {
      FirstName: first || null, LastName: last || null,
      CarMake: carMake || null, CarModel: carModel || null, CarYear: carYear || null,
      Address: address || null, City: city || null, State: state || null, Zip: zip || null,
      Email: email || null,
      Comments: String(p.comments || '').trim() || null,
      AltPhone: String(p.alt_phone || '').trim() || null,
      ListId: String(p.list_id || '').trim() || null,
      Campaign: String(p.campaign || '').trim() || null,
      UniqueId: String(p.uniqueid || p.call_id || '').trim() || null,   // the dialer's own per-call id
      Term: String(p.term || p.term_reason || '').trim().toUpperCase() || null,
    },
  };
  const xdbg = {
    at: new Date().toISOString(), code, phone, normalized: norm || '',
    agent, dispo: String(p.dispo || ''), agent_mapped: null, company_id: null,
    code_from_call: false, outcome: 'pending',
  };
  recentXfer.unshift(xdbg); if (recentXfer.length > 500) recentXfer.pop();
  if (codeFromCall) {
    xdbg.code_from_call = true;
    logger.warn('VICIDIAL_XFER', `No lead code on this XFER — naming it by call id (${code}). The dialer is not sending a lead/contact id; the card will carry the phone only.`);
  }
  if (!code || !phone) {
    xdbg.outcome = `rejected — need a phone and either a lead code or a call id (phone ${phone ? 'ok' : 'MISSING'}, code/call id MISSING)`;
    return res.status(400).json({ ok: false, error: 'phone plus a lead code or call id required' });
  }

  // Route to the fronter the VICIdial agent maps to. This MUST happen before the
  // idempotency lookup: a lead_id identifies a LEAD, not a transfer event, so
  // when the dialer recycles a lead a different fronter can send the same code.
  // Keying idempotency on the code alone made that second fronter's XFER update
  // the FIRST fronter's transfer — no card and no credit for the person who
  // actually made the call, and the closer's disposition landed on the wrong
  // agent's dashboard. Idempotency is per (code, fronter) now; see migration 250.
  // Unmapped agent → capture is skipped (200 so the dialer doesn't retry).
  const { userId, companyId } = await resolveAgent(agent);
  xdbg.agent_mapped = !!userId; xdbg.company_id = companyId;
  if (!userId || !companyId) {
    logger.warn('VICIDIAL_XFER', `Unmapped agent "${agent}" (code ${code}) — pending transfer not created`);
    xdbg.outcome = `NO TRANSFER — fronter agent "${agent}" not mapped`;
    return res.json({ ok: false, reason: 'agent not mapped', code });
  }

  // THE XFER GATE RUNS FIRST — before the idempotency lookup, not after it.
  //
  // The fronter campaign's Dispo Call URL fires on EVERY disposition. This check
  // used to sit BELOW the "existing transfer" branch, so a non-transfer dispo on
  // a lead that already had a transfer row never reached it: the branch called
  // resetIfStale({ rearmPending: true }) and returned. A fronter re-dialling a
  // recycled lead and marking it Manual Answering / Callback / Cx Hang up got
  // the "complete the transfer" card pushed back onto their dashboard for a
  // transfer they never made. 3,077 stale cards across four companies, every
  // single one carrying a non-transfer dispo (N, A, NI, WN, DNC, DAIR...).
  //
  // A configured list requires the dispo to be present AND listed: a blank dispo
  // must not slip through.
  //
  // NO list configured falls back to ['XFER'], it does NOT accept anything. The
  // old accept-any back-compat was the second half of this bug: 1-Vertex has no
  // vicidial_config row, so every dispo it ever fired passed the gate and armed a
  // card — 2,010 of them, N 915, WN 175, A 174, DEADA 142, NI 87. XFER is the
  // transfer dispo on every company that IS configured, so it is the honest
  // default for one that is not. A company that transfers on some other code
  // needs a config row; that is a one-field setting, not a reason to let every
  // disposition through.
  const dispo = String(p.dispo || '').trim().toUpperCase();
  const { data: cfg } = await supabaseAdmin
    .from('vicidial_config').select('field_map').eq('company_id', companyId).maybeSingle();
  const configured = Array.isArray(cfg?.field_map?.xfer_dispos)
    ? cfg.field_map.xfer_dispos.map(s => String(s).trim().toUpperCase()).filter(Boolean) : [];
  const xferDispos = configured.length ? configured : ['XFER'];
  // A NON-VICIDIAL DIALER BRINGS ITS OWN TRANSFER DISPOSITIONS. CallTools calls
  // it "Transferred", the next dialer will call it something else, and those
  // names are configured on the dialer ACCOUNT (dialer_accounts.settings
  // .xfer_dispos), which is where the operator sets them. The bridge has
  // already applied that gate before it gets here, so re-testing the payload
  // against this company's VICIdial list would reject every CallTools transfer.
  // `__dialerBridge` is set in-process by utils/dialers/bridge.js and can never
  // arrive over HTTP — a query parameter cannot reach it.
  // The bridge has ALREADY applied the account's own gate, so it states the
  // verdict (__dialerXfer) rather than letting this company's VICIdial list
  // decide a second time — which could both reject a real CallTools transfer
  // and, worse, promote a non-transfer CallTools dispo that happens to share a
  // name with a VICIdial transfer code.
  const gateOk = req.__dialerBridge === true ? req.__dialerXfer === true : xferDispos.includes(dispo);
  if (!gateOk) {
    xdbg.outcome = `NO TRANSFER — "${dispo || '(none)'}" not in xfer_dispos [${xferDispos.join(',')}]`;
    return res.json({ ok: false, reason: 'non-transfer disposition', dispo });   // 200 → no dialer retry
  }

  // A RE-TRANSFERRED LEAD IS A NEW TRANSFER — IT NEVER EDITS THE OLD ROW.
  //
  // A VICIdial lead_id identifies a LEAD, not a transfer EVENT. The dialer
  // recycles it, so the same fronter transferring the same customer again weeks
  // later sends the same code. This branch used to UPDATE that earlier transfer:
  // resetIfStale() wiped its closer/status/dispo and the form_data merge below
  // could blank customer fields the old row already had (an XFER webhook whose
  // first/last tokens are empty — about one in six — merged nulls straight over
  // good data). The fronter's new transfer never appeared at all, and history
  // that belonged to the earlier call was rewritten in place.
  //
  // Now: the earlier row is left EXACTLY as it is and the new XFER inserts its
  // own transfer, carrying the same code with the next xfer_seq (migration 291).
  // Every transfer the fronter actually made is kept and countable.
  //
  // Idempotency is still real, just narrower — it now keys on TIME rather than
  // on the code alone, because that is what actually distinguishes the two cases:
  // a duplicate webhook fire for the SAME event arrives within seconds, while a
  // genuine re-transfer of a recycled lead is minutes to weeks later. Without
  // this window a dialer retry would mint a second transfer and inflate counts.
  //
  // WITH NO LEAD CODE, THE PHONE IS THE KEY. A code-less transfer has nothing
  // to match on, and the same call can be reported twice by two different
  // automations: CallTools fires one webhook when the fronter PRESSES transfer
  // and another when they SET the disposition. When the call has a contact
  // record both carry the same contact id and collapse here. When it does NOT
  // — a manual dial, an inbound with no contact — each names the call by its
  // own id, those ids differ, and the fronter would be credited twice for one
  // transfer. Same fronter, same number, inside the window IS the same
  // transfer, which is the rule the hand-entered merge below already uses.
  const idemp = supabaseAdmin
    .from('transfers').select('id, created_at, form_data, xfer_seq')
    .eq('created_by', userId)
    .order('created_at', { ascending: false }).limit(1);
  const { data: existing } = await (codeFromCall && norm
    ? idemp.eq('normalized_phone', norm)
    : idemp.eq('vicidial_vendor_code', code)).maybeSingle();

  // A CONNECTED DIALER CAN REPORT THE SAME TRANSFER TWICE, MINUTES APART.
  //
  // CallTools reports one transfer two ways: the fronter PRESSES "transfer to
  // closer", and separately SETS a disposition when they finish wrapping up.
  // Both describe the same transfer, but the gap between them is however long
  // the agent takes — routinely more than the two minutes that separate a
  // retried webhook from a genuinely recycled lead on VICIdial. Left at two
  // minutes, the second report mints a second transfer and the fronter is
  // credited twice for one call.
  //
  // So the window belongs to the ACCOUNT (settings.dedup_ms), and only the
  // bridge can set it. VICIdial keeps the 2-minute rule exactly as it was.
  const dedupMs = Number.isFinite(req.__dialerDedupMs) ? req.__dialerDedupMs : XFER_DEDUP_MS;
  if (existing && Date.now() - new Date(existing.created_at).getTime() < dedupMs) {
    // Same event, fired twice. Touch only the two correlation fields, and only
    // when the payload actually carries them — never overwrite what is already
    // there with a blank, and never touch form_data (the fronter may have edited
    // it in the seconds since the first fire).
    const updates = stripBlank({ vicidial_agent: agent, normalized_phone: norm });
    if (Object.keys(updates).length) {
      await supabaseAdmin.from('transfers').update(updates).eq('id', existing.id);
    }
    await reconcileQueuedDispoForTransfer({ id: existing.id }, norm);
    xdbg.outcome = `duplicate webhook within ${Math.round(dedupMs / 1000)}s — kept transfer ${existing.id}`;
    return res.json({ ok: true, transfer_id: existing.id, updated: true, duplicate: true });
  }
  // Past the window → genuine new transfer. `existing` is deliberately NOT
  // updated; it only tells us which sequence number this new row takes.
  //
  // The sequence counts re-transfers OF ONE LEAD CODE (migration 291). A code
  // named after the call is unique to that call by construction, so it is
  // always the first of its own sequence — and `existing` was matched on the
  // phone there, not the code, so its sequence belongs to a different lead.
  const nextSeq = codeFromCall ? 1 : (existing ? (existing.xfer_seq || 1) + 1 : 1);

  // DEDUP: a fronter who ALSO typed the transfer into the CRM by hand creates a
  // richer, code-less transfer seconds before the dialer's XFER fires here. Those
  // two never merged (idempotency keys on the code, which the manual one lacks),
  // so the lead showed up twice. Before inserting, look for that just-created
  // hand-entered transfer (same phone + company, NO dialer code, last 30 min) and
  // STAMP the code onto it instead of making a second row. We keep its richer
  // form_data/status untouched — only attach the code + agent so closer-dispos
  // can match it. Scoped tight (code-less + 30 min) so it never merges a genuine
  // separate transfer or a repeat customer from another day.
  if (norm) {
    const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data: manual, error: mergeLookupErr } = await supabaseAdmin
      .from('transfers')
      .select('id')
      .eq('company_id', companyId)
      // Only THIS fronter's own hand-entered row. Matching on company+phone alone
      // could adopt a colleague's transfer for the same customer and stamp our
      // code + agent onto it — crediting this XFER to the wrong person and
      // sending the closer's disposition to their dashboard instead.
      .eq('created_by', userId)
      .eq('normalized_phone', norm)
      // CODE-LESS, or named after the call rather than after a lead.
      //
      // The hand-entered row has no code at all. A row this dialer created from
      // a code-less press has a CALL- name, which is a placeholder for the same
      // thing — and leaving it out here would reintroduce the duplicate by the
      // back door: CallTools reports one transfer twice, and the call can
      // acquire a contact record BETWEEN the two reports (the agent links one
      // mid-call). The press then arrives code-less and the disposition arrives
      // with a real contact id, they match nothing in common, and the fronter
      // is credited twice. Adopting the CALL- row and stamping the real code on
      // it is an upgrade, not a second lead.
      // `%`, not `*`. PostgREST accepts both in a pattern, but every other or()
      // in this codebase uses `%` (compliance.js:344 is this exact shape), and a
      // wildcard that failed to translate would match nothing and quietly
      // reopen the duplicate this filter exists to close.
      .or('vicidial_vendor_code.is.null,vicidial_vendor_code.like.CALL-%')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    // A broken lookup here is invisible otherwise: `manual` comes back empty,
    // we insert, and the duplicate this branch exists to prevent appears with
    // nothing in the log to explain it.
    if (mergeLookupErr) {
      logger.error('VICIDIAL_XFER', `merge lookup failed (${mergeLookupErr.code || '?'}): ${mergeLookupErr.message} — inserting, a duplicate is possible`);
    }
    if (manual) {
      // The sequence has to come with the code. Uniqueness is
      // (code, created_by, xfer_seq) — migration 291 — so stamping a code this
      // fronter has used before onto a row still carrying seq 1 collides with
      // their earlier transfer of that lead and the update fails. nextSeq was
      // already computed against this very code.
      const { error: mergeErr } = await supabaseAdmin.from('transfers')
        .update({ vicidial_vendor_code: code, vicidial_agent: agent || null, xfer_seq: nextSeq })
        .eq('id', manual.id);
      // Only claim the merge if it actually happened. Saying "merged" over a
      // failed update leaves a transfer with no code, which is exactly the row
      // a later closer disposition cannot match.
      if (mergeErr) {
        logger.error('VICIDIAL_XFER', `merge into ${manual.id} failed (${mergeErr.code || '?'}): ${mergeErr.message} — inserting instead`);
      } else {
        await reconcileQueuedDispoForTransfer({ id: manual.id }, norm);
        logger.success('VICIDIAL_XFER', `Merged dialer XFER into earlier transfer ${manual.id} (code ${code})`);
        xdbg.outcome = `merged into earlier transfer ${manual.id} (no duplicate)`;
        return res.json({ ok: true, transfer_id: manual.id, merged: true });
      }
    }
  }

  // NAME THE CUSTOMER FROM WHAT WE ALREADY KNOW. Roughly one XFER in six arrives
  // with empty first/last tokens (the lead list simply has no name on it), and
  // the fronter dashboard then renders the literal word "Lead" instead of a
  // person — the reported "it is showing as the lead there". We hold the answer
  // more than half the time: the same customer phone has an earlier transfer that
  // DID carry a name. Seed the blank fields from it so the card opens with the
  // real customer. Only ever FILLS blanks — never overrides what this XFER sent.
  // No name seeding at insert any more — the card must open with the phone only
  // (user decision 2026-08-25). Blanks are filled AFTER the fronter confirms:
  // first from form_data.dialer, then from the dialer itself if still empty.
  const seededForm = leadFormData;

  const row = {
    company_id: companyId,
    created_by: userId,
    status: 'pending',
    vicidial_pending: true,
    vicidial_vendor_code: code,
    xfer_seq: nextSeq,
    vicidial_agent: agent || null,
    normalized_phone: norm || null,
    form_data: seededForm,
  };
  let { data, error } = await supabaseAdmin.from('transfers').insert(row).select('id').single();
  // DEPLOY-ORDER SAFETY. xfer_seq arrives with migration 291. This is the live
  // dialer ingest path — if the backend ships before the migration is applied,
  // an unknown-column error here would reject EVERY fronter transfer, which is a
  // far worse outcome than the bug being fixed. Retry once without the column so
  // the two can be rolled out in either order. Degrades to the old behaviour
  // (the pre-291 unique index then rejects the second row and the 23505 branch
  // below dedupes it) rather than dropping the transfer on the floor.
  if (error && (error.code === '42703' || error.code === 'PGRST204')) {
    logger.warn('VICIDIAL_XFER', `transfers.xfer_seq missing — migration 291 not applied yet; inserting without it (recycled-lead transfers will still collapse until it is)`);
    delete row.xfer_seq;
    ({ data, error } = await supabaseAdmin.from('transfers').insert(row).select('id').single());
  }
  if (error) {
    // A concurrent XFER webhook for the SAME code raced us: both passed the
    // existence check above and both computed the same nextSeq → the unique
    // index rejects the loser (23505). Not an error — re-fetch the row the winner
    // created and treat this call as the idempotent duplicate.
    if (error.code === '23505') {
      // The unique key is (vicidial_vendor_code, created_by, xfer_seq) — see
      // migration 291 — so re-fetch on code + creator, newest first. Scoping to
      // the creator matters: a second fronter holding the same recycled lead code
      // must not be mistaken for our own concurrent insert.
      const { data: dup } = await supabaseAdmin
        .from('transfers').select('id')
        .eq('vicidial_vendor_code', code).eq('created_by', userId)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (dup) {
        // Blank-safe for the same reason as the duplicate-window path above.
        const updates = stripBlank({ vicidial_agent: agent, normalized_phone: norm });
        if (Object.keys(updates).length) {
          await supabaseAdmin.from('transfers').update(updates).eq('id', dup.id);
        }
        await reconcileQueuedDispoForTransfer({ id: dup.id }, norm);
        xdbg.outcome = `race — deduped into concurrent transfer ${dup.id}`;
        return res.json({ ok: true, transfer_id: dup.id, deduped: true });
      }
    }
    xdbg.outcome = `DB error: ${error.message}`; return res.status(500).json({ ok: false, error: error.message });
  }

  logger.success('VICIDIAL_XFER', `Pending transfer ${data.id} for agent ${agent} (code ${code}${nextSeq > 1 ? ` #${nextSeq} — recycled lead, earlier transfer left intact` : ''})`);
  await reconcileQueuedDispoForTransfer({ id: data.id }, norm);
  xdbg.outcome = `created transfer ${data.id}`;

  // Deliberately NO name lookup here: it would land in the card's form fields
  // before the fronter has typed anything. It runs on Confirm instead.

  // Ping the fronter instantly (notification row → Supabase realtime + web push)
  // so they know a dialer transfer is waiting to be completed.
  notifications.notifyUsers([userId], {
    type: 'pending_transfer',
    title: 'New transfer to complete',
    message: `A transfer just came in from the dialer (${phone}). Open it to complete.`,
    companyId,
    data: { transfer_id: data.id, phone, kind: 'vicidial_xfer' },
    dedupBase: `pendingxfer_${data.id}`,   // one notification per transfer (guards create-race)
  }).catch(() => {});

  // Optionally mirror the ping to the company's QA team so Quality can start
  // listening the moment a transfer lands. Default OFF — flip qa.live_notify per
  // company; the QA "Live" tab already surfaces it via polling regardless, so this
  // is only for teams that want an OS/bell alert too. Fire-and-forget, never blocks.
  (async () => {
    try {
      if (!(await getConfig(companyId, 'qa.live_notify', false))) return;
      const qaIds = await notifications.getUserIdsByLevel(companyId, ['qa_manager', 'qa_agent']);
      if (!qaIds.length) return;
      notifications.notifyUsers(qaIds, {
        type: 'qa_new_transfer',
        title: 'New transfer to review',
        message: `A transfer just landed from the dialer (${phone}). Open QA · Live to score it.`,
        companyId,
        data: { transfer_id: data.id, phone, kind: 'qa_live' },
        dedupBase: `qalive_${data.id}`,   // one QA ping per transfer
      }).catch(() => {});
    } catch { /* non-critical */ }
  })();

  res.json({ ok: true, transfer_id: data.id });
});
ingest.all('/fronter-xfer', requireToken, fronterXferHandler);

// Ring buffer of the last 20 closer-dispo hits — lets the superadmin SEE exactly
// what the dialer sent (token substitution + match outcome) without server logs.
const recentDispo = [];
ingest.get('/dispo-debug', requireToken, (req, res) => res.json({ recent: recentDispo }));

// ── INGEST: closer disposition → map onto the transfer ───────────────────────
// Named for the same reason as fronterXferHandler above: every dialer's closer
// disposition goes through this one matcher (exact code → prefixed bare id +
// phone → phone → queue), so a CallTools dispo lands on the right transfer by
// exactly the rules a VICIdial one does.
const closerDispoHandler = asyncHandler(async (req, res) => {
  const p = { ...req.query, ...req.body };
  const dispo = String(p.dispo || '').trim();
  // Rich debug entry — captures exactly what the dialer sent + how it resolved,
  // so the dispo-debug URL alone explains every match/queue. In-memory only.
  const dbg = {
    at: new Date().toISOString(),
    code: String(p.code || ''), alt_code: String(p.alt_code || ''),
    phone: String(p.phone || ''), normalized: normPhone(String(p.phone || '')) || '',
    dispo, agent: String(p.agent || ''),
    agent_mapped: null, closer_company_id: null,
    outcome: 'pending',
  };
  recentDispo.unshift(dbg); if (recentDispo.length > 500) recentDispo.pop();
  // One closer URL works for both topologies: it sends vendor_lead_code (set on
  // different-box leads) AND lead_id as a fallback (matches same-box leads).
  // Try each in order; first hit wins.
  // No code/alt_code is normal for the closer URL (dispo+agent only) — VICIdial
  // can't send lead tokens for the closer's calls. We fall through to the queue.
  const inCode  = realCode(p.code);
  const inAlt   = realCode(p.alt_code);
  // Exact codes carry the box prefix (WTI/ETC/TMC + lead_id) → globally unique.
  const exactCodes = [...new Set([inCode, inAlt].filter(Boolean))];
  // Prefixed variants of a BARE numeric id — used when the fronter never pressed
  // the webform so vendor_lead_code is empty and the dialer only sent the bare
  // lead_id. The bare id is NOT unique across boxes, so these are matched ONLY
  // together with the customer phone (below), never on their own.
  const prefixes = boxPrefixes();   // live from vicidial_boxes (WTI/ETC/TMC/…)
  const prefixedCodes = [...new Set(
    [inCode, inAlt].filter(v => /^\d+$/.test(v)).flatMap(v => prefixes.map(pfx => pfx + v))
  )];
  const candidates = [...new Set([...exactCodes, ...prefixedCodes])];
  logger.info('VICIDIAL_DISPO_IN', `code="${p.code || ''}" alt_code="${p.alt_code || ''}" dispo="${dispo}" agent="${p.agent || ''}"`);

  // Closer identity from the dialing agent — drives company scoping + the queue.
  // Agent resolution and the exact-code transfer match are independent — run them
  // together (Y1) so the webhook doesn't pay two serial round-trips.
  const closerAgent = String(p.agent || '').trim();
  const [agentRes, exactRes] = await Promise.all([
    closerAgent ? resolveAgent(closerAgent) : Promise.resolve({ userId: null, companyId: null }),
    exactCodes.length
      ? supabaseAdmin.from('transfers').select('id, company_id, created_by, assigned_closer_id, status, vicidial_vendor_code, normalized_phone, created_at, vicidial_dispo, vicidial_dispo_at')
          .in('vicidial_vendor_code', exactCodes).order('created_at', { ascending: false }).limit(5)
      : Promise.resolve({ data: null }),
  ]);
  let closerUserId = agentRes.userId, closerCompanyId = agentRes.companyId;
  dbg.agent_mapped = !!closerUserId;
  dbg.closer_company_id = closerCompanyId;

  let tr = null, code = candidates[0];
  // 1. Exact (prefixed) code — unique when ONE box carries the prefix, so trust
  //    it directly. Two boxes on the prefix (wavetechpk + wti_flexo both send
  //    WTI, each numbering leads from 1) make the same code two customers: a
  //    dispo for the new box's WTI264204 must not land on — and resetIfStale
  //    must not wipe the closer off — an old WTI264204 transfer for someone
  //    else. There the phones must agree when both sides have one; a mismatch
  //    falls through to the phone match below.
  if (exactRes.data && exactRes.data.length) {
    const ph = normPhone(String(p.phone || ''));
    const hit = exactRes.data.find(t => {
      const pv = parseVendorCode(t.vicidial_vendor_code);
      const shared = !!(pv && pv.boxes.length > 1);
      return !shared || !ph || !t.normalized_phone || t.normalized_phone === ph;
    });
    if (hit) { tr = hit; code = hit.vicidial_vendor_code; }
  }
  // 2. Prefixed bare lead_id — ambiguous across boxes, so REQUIRE the customer
  //    phone to also match (lead_id + phone together is unambiguous). Prevents a
  //    same numeric lead_id on another box stealing this disposition.
  if (!tr && prefixedCodes.length) {
    const ph = normPhone(String(p.phone || ''));
    if (ph) {
      const { data } = await supabaseAdmin
        .from('transfers').select('id, company_id, created_by, assigned_closer_id, status, vicidial_vendor_code, created_at, vicidial_dispo, vicidial_dispo_at')
        .in('vicidial_vendor_code', prefixedCodes).eq('normalized_phone', ph)
        .order('created_at', { ascending: false }).limit(1);
      if (data && data.length) { tr = data[0]; code = data[0].vicidial_vendor_code; }
    }
  }
  // Phone fallback — the customer phone is identical on both sides even when the
  // closer's lead_id differs (same-box transfers that spawn a fresh closer lead).
  if (!tr) {
    const ph = normPhone(String(p.phone || ''));
    if (ph) {
      const { data: byPhone } = await supabaseAdmin
        .from('transfers').select('id, company_id, created_by, assigned_closer_id, status, created_at, vicidial_dispo, vicidial_dispo_at')
        .eq('normalized_phone', ph).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (byPhone) { tr = byPhone; code = `phone:${ph}`; }
    }
  }
  // Whichever path matched, clear a stale CLOSER before applying today's dispo —
  // a recycled lead's old attribution must never survive into a new contact
  // attempt. It clears the stale closer ONLY: the closer dialling again is NOT a
  // new fronter transfer, so the fronter's "complete the transfer" card must not
  // reappear for something they never created. No-op for an already-fresh match.
  if (tr) tr = await resetIfStale(tr);
  // NOTE: a "recency" fallback used to live here — attach the dispo to the most
  // recent in-flight lead from any linked fronter company. REMOVED: that pool is
  // shared across ALL closers, so with concurrent calls one closer's disposition
  // landed on another closer's lead (cross-contamination). The in-group Dispo URL
  // reliably sends vendor_lead_code + phone now, so matching is keyed on the lead
  // id / the customer's own number above. If neither matches we queue it (below)
  // for the closer to attach to the right lead by hand — never guess.

  const talk = parseInt(p.talk_time, 10);
  const rawCode = dispo.toUpperCase();

  // No lead context (no code AND no phone) — the dialer fired the URL with no
  // lead tokens. ONLY ignore the clearly no-customer-contact codes (answering
  // machine / no-answer / dead air / busy / disconnected …). A REAL outcome
  // (SALE, CALLBK, NI, DNC, post-date…) must NEVER be silently dropped — it
  // falls through to the queue so the closer can attach it to a lead by hand.
  const NO_CONNECT = new Set([
    'A', 'N', 'NA', 'DAIR', 'DROP', 'AFTHRS', 'B', 'DC', 'AB', 'ADC',
    'PDROP', 'AA', 'NANQUE', 'TIMEOT', 'CXHNGP',
  ]);
  if (!tr && !candidates.length && !dbg.normalized && NO_CONNECT.has(rawCode)) {
    dbg.outcome = `ignored — no-connect "${dispo}" (no customer contact, no code/phone)`;
    return res.json({ ok: true, ignored: true });
  }

  // ── matched a lead → apply straight away (scoped to the closer's company) ──
  if (tr) {
    // If this matched a MANUAL lead (by phone, so no dialer code yet) and the
    // closer's dispo carried a prefixed vendor_lead_code (WTI/ETC/TMC + id),
    // stamp it — the lead is now fully coded + identical to the dialer, and the
    // next fetch uses the reliable code path. Free (no extra dialer call).
    if (!tr.vicidial_vendor_code) {
      const pfxRe = new RegExp('^(' + boxPrefixes().join('|') + ')\\d+$', 'i');
      const realCode = [inCode, inAlt].map(c => String(c || '').toUpperCase()).find(c => pfxRe.test(c));
      if (realCode) {
        await supabaseAdmin.from('transfers').update({ vicidial_vendor_code: realCode })
          .eq('id', tr.id).is('vicidial_vendor_code', null).then(() => {}, () => {});
      }
    }
    const dispoCompanyId = closerCompanyId || tr.company_id;
    const mapped = await bumpDispoMap(dispoCompanyId, rawCode);
    const dispoName = mapped?.disposition_name || dispo || rawCode || null;

    // Sale-form dispositions (admin toggle) don't auto-apply: drop a
    // "Confirm → open sale form" item (WITH the matched transfer) into the
    // closer's dialer-dispositions banner. The closer fills the sale + submits
    // to compliance, exactly like the manual search → sale flow.
    if (closerUserId && await dispoOpensSaleForm(dispoCompanyId, dispoName)) {
      const { data: q } = await supabaseAdmin.from('vicidial_closer_dispo_queue').insert({
        closer_user_id: closerUserId, company_id: dispoCompanyId,
        vici_code: rawCode, disposition_name: dispoName, raw_dispo: dispo, transfer_id: tr.id,
      }).select('id').single();
      dbg.outcome = `matched transfer ${tr.id} → sale-form pending (closer confirms)`;
      logger.success('VICIDIAL_DISPO', `Sale-form pending: transfer ${tr.id} ← "${dispo}" for closer ${closerUserId}`);
      return res.json({ ok: true, sale_form_pending: true, transfer_id: tr.id, id: q?.id, mapped: dispoName });
    }

    // Always log a disposition_action so the outcome shows everywhere (compliance,
    // closer tab, admin) like a manual one. Mapped → friendly name; unmapped →
    // the raw dialer code (still visible; admin can map it later to rename).
    await applyCloserDispo({ transfer: tr, dispoCompanyId, closerUserId, dispoName, rawDispo: dispo, talk, agent: closerAgent });
    dbg.outcome = `matched transfer ${tr.id} on "${code}"`;
    logger.success('VICIDIAL_DISPO', `Transfer ${tr.id} ← "${dispo}" → ${mapped?.disposition_name || '(unmapped)'}`);
    return res.json({ ok: true, transfer_id: tr.id, mapped: mapped?.disposition_name || null });
  }

  // ── no lead match → queue it for the closer to assign in the CRM ──
  // VICIdial's closer Dispo URL can't tell us which lead, so the closer picks it
  // from their CRM (mirrors the fronter's pending-transfer confirm). Works for
  // both same-box and different-box without any lead/phone token.
  if (closerUserId) {
    const mapped = await bumpDispoMap(closerCompanyId, rawCode);
    const { data: q } = await supabaseAdmin.from('vicidial_closer_dispo_queue').insert({
      closer_user_id: closerUserId, company_id: closerCompanyId,
      vici_code: rawCode, disposition_name: mapped?.disposition_name || null, raw_dispo: dispo,
      normalized_phone: dbg.normalized || null,   // lets a late fronter-xfer reconcile this by phone
    }).select('id').single();
    // Spell out WHY it didn't match so the debug log is self-diagnosing:
    // which codes were tried + whether a phone was even sent.
    const why = candidates.length
      ? `tried code=[${candidates.join(',')}]${dbg.normalized ? ` + phone=${dbg.normalized}` : ' + NO PHONE SENT'} → no transfer`
      : (dbg.normalized ? `phone=${dbg.normalized} not found in any transfer` : 'NO code AND NO phone sent by the dialer');
    dbg.outcome = `queued (no lead match) · ${why}`;
    logger.success('VICIDIAL_DISPO', `Queued "${dispo}" for closer ${closerUserId} — ${why}`);
    return res.json({ ok: true, queued: true, id: q?.id, mapped: mapped?.disposition_name || null });
  }

  dbg.outcome = `NO MATCH + agent "${closerAgent}" not mapped (phone=${dbg.normalized || 'none'})`;
  logger.warn('VICIDIAL_DISPO', `No transfer for ${candidates.join('/')} and agent "${closerAgent}" not mapped`);
  return res.json({ ok: false, reason: 'no matching transfer and agent not mapped', sent: candidates });
});
ingest.all('/closer-dispo', requireToken, closerDispoHandler);

// ── API: closer's pending dialer dispositions (awaiting a lead) ───────────────
api.get('/closer-dispos', asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('vicidial_closer_dispo_queue')
    .select('id, vici_code, disposition_name, raw_dispo, created_at, transfer_id')
    .eq('closer_user_id', req.user.id).eq('status', 'pending')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });

  // ONLY sale-form dispositions (Sale / Post Date) need the closer — they open
  // the sale form. Every other disposition the dialer fires is recorded
  // automatically (matched immediately, or reconciled when the transfer appears),
  // so it must NOT clutter the closer's banner. Show only sale-form dispositions.
  const { data: saleCfgs } = await supabaseAdmin
    .from('disposition_configs').select('name').eq('opens_sale_form', true).eq('is_active', true);
  const saleNames = new Set((saleCfgs || []).map(d => (d.name || '').trim().toLowerCase()));
  // A queue row is a sale-form item if it already carries a transfer (only the
  // sale-form branch ever queues WITH a transfer_id) OR its disposition is a
  // sale-form one. The transfer_id check keeps matched sales visible even if the
  // config lookup momentarily returns nothing — never silently hide a sale.
  const saleRows = (data || []).filter(d =>
    !!d.transfer_id || saleNames.has((d.disposition_name || '').trim().toLowerCase()));

  // Sale-form items already carry the matched transfer — hydrate its form_data
  // so the closer's banner can open the pre-filled sale form in one click.
  const tids = [...new Set(saleRows.map(d => d.transfer_id).filter(Boolean))];
  let tmap = {};
  if (tids.length) {
    const { data: tfs } = await supabaseAdmin
      .from('transfers').select('id, form_data, company_id, assigned_closer_id, status').in('id', tids);
    (tfs || []).forEach(t => { tmap[t.id] = t; });
  }
  const dispos = saleRows.map(d => ({ ...d, transfer: d.transfer_id ? (tmap[d.transfer_id] || null) : null }));
  res.json({ dispos });
}));

// Recent transfers the closer can attach a queued disposition to — assigned to
// them OR recent leads from any fronter company.
api.get('/closer-assignable', asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const since = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  // Fronter companies feeding the closer's companies. This used to read
  // company_links, which was only half-populated — leads from the unlinked
  // fronter companies never appeared here, so the closer had no lead to attach
  // their dialer disposition to and it stranded in the queue. Linking is
  // implicit now (see getCounterpartCompanyIds).
  const { data: myCos } = await supabaseAdmin
    .from('user_company_roles').select('company_id').eq('user_id', req.user.id).eq('is_active', true);
  const closerCoIds = (myCos || []).map(c => c.company_id).filter(Boolean);
  const fronterCoIds = await getCounterpartCompanyIds(closerCoIds);

  // Include BOTH confirmed and still-pending (unconfirmed) leads — the closer may
  // disposition before the fronter confirms the transfer.
  let query = supabaseAdmin.from('transfers')
    .select('id, form_data, normalized_phone, created_at, assigned_closer_id, company_id, vicidial_vendor_code, vicidial_pending')
    .gte('created_at', since)
    .order('created_at', { ascending: false }).limit(40);
  // scope: mine OR from a linked fronter company
  if (fronterCoIds.length) query = query.or(`assigned_closer_id.eq.${req.user.id},company_id.in.(${fronterCoIds.join(',')})`);
  else query = query.eq('assigned_closer_id', req.user.id);
  if (q) {
    const s = q.replace(/[%,]/g, '');
    query = query.or(`normalized_phone.ilike.%${s}%,vicidial_vendor_code.ilike.%${s}%,form_data->>customer_name.ilike.%${s}%,form_data->>FirstName.ilike.%${s}%,form_data->>Phone.ilike.%${s}%`);
  }
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  const rows = (data || []).map(t => {
    const fd = t.form_data || {};
    const name = fd.customer_name || (fd.FirstName ? `${fd.FirstName} ${fd.LastName || ''}`.trim() : 'Lead');
    const phone = fd.Phone || fd.customer_phone || t.normalized_phone || '';
    return { id: t.id, name, phone, created_at: t.created_at, code: t.vicidial_vendor_code || null, pending: !!t.vicidial_pending };
  });
  res.json({ transfers: rows });
}));

// ── Fetch Dispo: pull a record's closer disposition on demand ─────────────────
// Any CRM user can hit this on a transfer that shows no disposition. It first
// attaches a closer disposition already sitting in the CRM queue (the common
// case); if none, it asks the dialer for the latest real disposition on that
// phone and attaches that. Idempotent-ish: re-running just re-applies the latest.
// Core fetch-dispo for ONE transfer: queue → lead-code(+agent) → dialer call log.
// Always tries to resolve the CLOSER so their name shows on the card. Returns a
// small result; never throws (so the bulk run can't be derailed by one row).
async function fetchAndApplyDispo(tr) {
  const norm = tr.normalized_phone;
  if (!norm) return { ok: false, reason: 'no phone' };
  try {
    // 1) Queue-first — a closer disposition already queued (dialer fired it but
    //    it was unattached because the transfer was created the manual way).
    const { data: q } = await supabaseAdmin
      .from('vicidial_closer_dispo_queue').select('*')
      .eq('normalized_phone', norm).eq('status', 'pending').is('transfer_id', null)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (q) {
      const dispoName = q.disposition_name || await lookupDispoName(q.company_id || tr.company_id, q.vici_code);
      await applyCloserDispo({ transfer: tr, dispoCompanyId: q.company_id || tr.company_id, closerUserId: q.closer_user_id, dispoName, rawDispo: q.raw_dispo, talk: NaN });
      await supabaseAdmin.from('vicidial_closer_dispo_queue').update({ status: 'applied', transfer_id: tr.id }).eq('id', q.id);
      return { ok: true, source: 'queue', disposition_name: dispoName || q.vici_code };
    }

    // 2) By lead code — status persists in vicidial_list even after the call log
    //    archives. Also pull the lead's agent so the CLOSER's name is attributed.
    if (tr.vicidial_vendor_code) {
      // the phone is passed so an ambiguous prefix (two boxes share WTI) resolves
      // to the box this customer's lead is actually on, not the other cluster's
      // different customer holding the same lead_id
      const code = await leadStatusByCode(tr.vicidial_vendor_code, { phone: norm });
      if (code) {
        const dispoName = await lookupDispoName(tr.company_id, code) || code;
        const agentUser = await leadAgentByCode(tr.vicidial_vendor_code, { phone: norm });
        const { userId: closerUserId } = agentUser ? await resolveAgent(agentUser) : { userId: null };
        await applyCloserDispo({ transfer: tr, dispoCompanyId: tr.company_id, closerUserId, dispoName, rawDispo: code, talk: NaN });
        return { ok: true, source: 'lead', disposition_name: dispoName, agent: agentUser || null };
      }
    }

    // 3) Dialer call log — latest real disposition on this phone, bounded to the
    //    transfer's dialer day (EDT = UTC-4) so a repeat customer's later call is
    //    never misapplied to this transfer.
    const onDate = tr.created_at
      ? new Date(new Date(tr.created_at).getTime() - 4 * 3600000).toISOString().slice(0, 10)
      : null;
    const found = await latestDisposition(norm, { onDate });
    if (!found) return { ok: false, reason: 'no disposition found' };
    const dispoName = await lookupDispoName(tr.company_id, found.code) || found.code;
    const { userId: closerUserId } = await resolveAgent(found.user);
    await applyCloserDispo({ transfer: tr, dispoCompanyId: tr.company_id, closerUserId, dispoName, rawDispo: found.code, talk: NaN });

    // This manual lead had no dialer code → learn its lead_id + box from the
    // recording (closer's agent + the call day, matched by phone in the filename)
    // and stamp the proper vendor_lead_code. Now it's fully linked to the dialer:
    // same lead id, and future fetches use the reliable code path. Best-effort —
    // only stamps if a recording exists and the code slot is still empty.
    let stampedCode = null;
    if (!tr.vicidial_vendor_code && found.user && found.at) {
      try {
        const lead = await resolveLeadIdByAgentDate({ boxId: found.box, agent: found.user, date: found.at, phone: norm });
        if (lead) {
          stampedCode = `${lead.prefix}${lead.lead_id}`;
          await supabaseAdmin.from('transfers')
            .update({ vicidial_vendor_code: stampedCode })
            .eq('id', tr.id).is('vicidial_vendor_code', null);
        }
      } catch { /* best-effort — never block the dispo */ }
    }
    return { ok: true, source: 'dialer', disposition_name: dispoName, agent: found.user, at: found.at, lead_code: stampedCode };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

api.post('/fetch-dispo/:transferId', asyncHandler(async (req, res) => {
  const { data: tr } = await supabaseAdmin
    .from('transfers').select('id, company_id, created_by, normalized_phone, assigned_closer_id, status, vicidial_vendor_code, created_at').eq('id', req.params.transferId).maybeSingle();
  if (!tr) return res.status(404).json({ error: 'Transfer not found' });
  if (!tr.normalized_phone) return res.status(400).json({ error: 'This transfer has no phone number to look up' });
  const r = await fetchAndApplyDispo(tr);
  if (!r.ok) return res.json({ ok: false, message: r.reason === 'no disposition found'
    ? 'No disposition found yet — the call may have archived (old) and this transfer has no dialer code to look up.'
    : r.reason });
  res.json(r);
}));

// Friendly explanation for a transfer whose disposition couldn't be fetched.
function notFoundReason(reason, tr) {
  if (reason === 'no phone') return 'No phone number on the record';
  if (reason === 'no disposition found') {
    const oldish = tr.created_at && (Date.now() - new Date(tr.created_at).getTime()) > 20 * 3600000;
    if (!tr.vicidial_vendor_code && oldish) return 'Call archived on the dialer (older than ~1 day) and no lead code to look up';
    if (!tr.vicidial_vendor_code) return 'No disposition on the dialer yet (no lead code; closer may not have dispositioned)';
    return 'Lead shows no real disposition yet (only no-connect/transfer states)';
  }
  return reason || 'Unknown';
}

// Compliance/superadmin: BULK fetch dispositions — ONE BATCH per call so the
// frontend can pace it (15s gap) across ALL records in a window (default last 2
// days) without a single giant request. Returns per-record results + reasons.
// Idempotent — already-disposed records are reported as 'already', not refetched.
api.post('/fetch-all-dispos', asyncHandler(async (req, res) => {
  const superadmin = await isSuperAdmin(req.user.id);
  if (!superadmin && req.user.role !== 'compliance_manager') return res.status(403).json({ error: 'Compliance only' });

  const days   = Math.min(Math.max(parseInt(req.body.days, 10) || 2, 1), 7);
  const from   = new Date(Date.now() - days * 86400000).toISOString();
  const offset = Math.max(parseInt(req.body.offset, 10) || 0, 0);
  const batch  = Math.min(Math.max(parseInt(req.body.batch, 10) || 20, 1), 50);

  // Count once (the frontend passes it back so we don't recount every batch).
  let total = (req.body.total != null) ? parseInt(req.body.total, 10) : null;
  if (total == null) {
    const { count } = await supabaseAdmin.from('transfers').select('id', { count: 'exact', head: true })
      .gte('created_at', from).not('normalized_phone', 'is', null);
    total = count || 0;
  }

  const { data: rows, error: qErr } = await supabaseAdmin.from('transfers')
    .select('id, company_id, created_by, normalized_phone, assigned_closer_id, status, vicidial_vendor_code, form_data, created_at')
    .gte('created_at', from).not('normalized_phone', 'is', null)
    .order('created_at', { ascending: false })
    .range(offset, offset + batch - 1);
  if (qErr) return res.status(500).json({ error: qErr.message });
  const list = rows || [];

  const have = new Set();
  if (list.length) {
    const { data } = await supabaseAdmin.from('disposition_actions').select('transfer_id').in('transfer_id', list.map(t => t.id));
    (data || []).forEach(a => have.add(a.transfer_id));
  }

  const results = [];
  let fetched = 0, already = 0, notfound = 0;
  // gentle concurrency within the batch; the 15s pacing is between batches (client)
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(5, list.length || 1) }, async () => {
    while (idx < list.length) {
      const t = list[idx++];
      const name = t.form_data?.customer_name || t.form_data?.FirstName || '';
      if (have.has(t.id)) { already++; results.push({ phone: t.normalized_phone, name, status: 'already' }); continue; }
      const r = await fetchAndApplyDispo(t);
      if (r.ok) { fetched++; results.push({ phone: t.normalized_phone, name, status: 'fetched', dispo: r.disposition_name, source: r.source }); }
      else { notfound++; results.push({ phone: t.normalized_phone, name, status: 'not_found', reason: notFoundReason(r.reason, t) }); }
    }
  }));

  const next_offset = (offset + batch < total) ? offset + batch : null;
  logger.success('VICIDIAL_FETCH_ALL', `batch @${offset}/${total}: +${fetched} fetched, ${already} already, ${notfound} not-found`);
  res.json({ ok: true, total, offset, processed: list.length, fetched, already, notfound, next_offset, results });
}));

// Attach a queued disposition to a chosen transfer.
api.post('/closer-dispos/:id/assign', asyncHandler(async (req, res) => {
  const transferId = req.body.transfer_id;
  if (!transferId) return res.status(400).json({ error: 'transfer_id required' });
  const { data: qrow } = await supabaseAdmin
    .from('vicidial_closer_dispo_queue').select('*').eq('id', req.params.id).maybeSingle();
  if (!qrow || qrow.closer_user_id !== req.user.id || qrow.status !== 'pending') {
    return res.status(404).json({ error: 'Pending disposition not found' });
  }
  const { data: tr } = await supabaseAdmin
    .from('transfers').select('id, company_id, created_by, assigned_closer_id, status').eq('id', transferId).maybeSingle();
  if (!tr) return res.status(404).json({ error: 'Transfer not found' });

  const dispoCompanyId = qrow.company_id || tr.company_id;
  // Re-resolve the name in case the superadmin mapped the code after it was queued.
  const dispoName = qrow.disposition_name || await lookupDispoName(dispoCompanyId, qrow.vici_code);
  try {
    await applyCloserDispo({ transfer: tr, dispoCompanyId, closerUserId: req.user.id, dispoName, rawDispo: qrow.raw_dispo, talk: NaN });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  await supabaseAdmin.from('vicidial_closer_dispo_queue')
    .update({ status: 'assigned', transfer_id: transferId, disposition_name: dispoName || null }).eq('id', qrow.id);
  res.json({ ok: true, transfer_id: transferId, disposition_name: dispoName || null });
}));

// Dismiss a queued disposition.
api.delete('/closer-dispos/:id', asyncHandler(async (req, res) => {
  const { data: qrow } = await supabaseAdmin
    .from('vicidial_closer_dispo_queue').select('id, closer_user_id').eq('id', req.params.id).maybeSingle();
  if (!qrow || qrow.closer_user_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
  await supabaseAdmin.from('vicidial_closer_dispo_queue').update({ status: 'dismissed' }).eq('id', req.params.id);
  res.json({ ok: true });
}));

// ── API: my pending-from-dialer transfers ────────────────────────────────────
api.get('/pending', asyncHandler(async (req, res) => {
  // AGE CUTOFF — the banner is a live work queue ("confirm this transfer"), not
  // an archive. Unconfirmed dialer transfers accumulate forever: 3,272 were
  // open, 2,885 of them more than two weeks old and the oldest 55 days. Those
  // stale cards buried the ones that actually need action, and because they
  // carry old dispositions they repeatedly read as today's work.
  //
  // Nothing is deleted or altered — the rows stay, remain searchable, and any
  // that a closer has worked now appear in the normal transfers list. This only
  // decides what the popup shows. Tunable per company via
  // business_config `pending.max_age_days`; 2 = today + yesterday.
  const maxAgeDays = Math.max(1, parseInt(await getConfig(req.user.company_id, 'pending.max_age_days', 2), 10) || 2);
  // Anchor on the DIALER day (EDT, UTC-4) so "yesterday" means the shift the
  // agent actually worked, not a UTC boundary that cuts mid-evening.
  const edtNow = new Date(Date.now() - 4 * 3600000);
  const startOfEdtToday = new Date(Date.UTC(edtNow.getUTCFullYear(), edtNow.getUTCMonth(), edtNow.getUTCDate()));
  const cutoff = new Date(startOfEdtToday.getTime() - (maxAgeDays - 1) * 86400000 + 4 * 3600000).toISOString();

  const { data, error } = await supabaseAdmin
    .from('transfers')
    // dialer_provider/account are here so the fronter's card can say WHICH
    // dialer sent the transfer. This select names its columns, so a column
    // added to the table does not appear on its own — the badge would simply
    // never render and nothing would complain.
    .select('id, vicidial_vendor_code, normalized_phone, form_data, vicidial_dispo, vicidial_dispo_at, vicidial_agent, assigned_closer_id, created_at, dialer_provider, dialer_account_id')
    .eq('created_by', req.user.id).eq('vicidial_pending', true)
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const rows = data || [];

  // Surface the closer's mapped CRM disposition + closer name on the pending card
  // (the closer can disposition before the fronter confirms — show it now).
  const ids = rows.map(r => r.id);
  const dispoByT = {};
  const closerIds = new Set();
  if (ids.length) {
    const { data: acts } = await supabaseAdmin
      .from('disposition_actions').select('transfer_id, disposition_name, color, user_id, created_at')
      .in('transfer_id', ids).order('created_at', { ascending: false });
    (acts || []).forEach(a => { if (!dispoByT[a.transfer_id]) dispoByT[a.transfer_id] = a; });
    rows.forEach(r => { if (r.assigned_closer_id) closerIds.add(r.assigned_closer_id); });
    // The card showed a disposition with NO name beside it whenever
    // transfers.assigned_closer_id was never stamped. applyCloserDispo only sets
    // that column when the dialer agent resolved to a CRM user at that moment,
    // so a disposition recorded through any other path left it null even though
    // the disposition_actions row records exactly who set it. Resolve the name
    // from the action's own user_id as well — 39 pending leads were in this
    // state, 25 of them in the last month.
    Object.values(dispoByT).forEach(a => { if (a.user_id) closerIds.add(a.user_id); });
  }
  // Names ONLY for users who still hold an active company role. Clearing a bad
  // assigned_closer_id was not enough on its own: the fallback below then
  // resolved the name from the disposition's user_id, which still pointed at the
  // same ghost profile — so an inactive person kept appearing as the closer.
  // activeUserNames returns nothing for them, and the card shows the
  // disposition with no name rather than naming someone who cannot have set it.
  const nameById = await activeUserNames([...closerIds]);
  const pending = rows.map(r => ({
    ...r,
    closer_disposition: dispoByT[r.id]?.disposition_name || null,
    closer_disposition_color: dispoByT[r.id]?.color || null,
    // WHEN the disposition was set. The card used to show only the outcome and
    // the closer's name, so a disposition from weeks ago read exactly like one
    // from a minute ago — which is why a closer who wasn't even working that day
    // looked like they had just handled the call. 2,810 pending cards carry a
    // disposition and 2,648 of those are more than two days old (oldest: 55
    // days), so the date is essential context, not decoration.
    closer_disposition_at: dispoByT[r.id]?.created_at || r.vicidial_dispo_at || null,
    // Prefer the transfer's own closer; fall back to whoever actually recorded
    // the disposition, so a dispo is never shown with a blank name.
    closer_name: (r.assigned_closer_id && nameById[r.assigned_closer_id])
      || (dispoByT[r.id]?.user_id ? nameById[dispoByT[r.id].user_id] : null)
      || null,
  }));
  res.json({ pending });
}));

// ── API: fill remaining fields + confirm → becomes a normal transfer ─────────
api.post('/pending/:id/confirm', asyncHandler(async (req, res) => {
  const { data: tr } = await supabaseAdmin
    .from('transfers').select('id, created_by, company_id, form_data, vicidial_pending, vicidial_vendor_code, normalized_phone, assigned_closer_id').eq('id', req.params.id).maybeSingle();
  if (!tr || tr.created_by !== req.user.id || !tr.vicidial_pending) {
    return res.status(404).json({ error: 'Pending transfer not found' });
  }

  const incoming = (req.body.form_data && typeof req.body.form_data === 'object') ? req.body.form_data : {};
  const merged = { ...(tr.form_data || {}), ...titleCaseFormData(expandStateInFormData(incoming)) };

  // FILL THE BLANKS FROM THE DIALER — AFTER the fronter has typed. The card
  // opened with the phone only (see /fronter-xfer); whatever the fronter entered
  // wins, and only fields they left empty take the dialer's value from
  // form_data.dialer. So the record is complete and never shows "Lead", while
  // the form itself was never pre-typed.
  const dl = merged.dialer || {};
  const blank = (k) => String(merged[k] ?? '').trim() === '';
  for (const k of ['FirstName', 'LastName', 'CarMake', 'CarModel', 'CarYear', 'Address', 'City', 'State', 'Zip', 'Email']) {
    if (blank(k) && dl[k]) merged[k] = dl[k];
  }
  if (blank('customer_name')) {
    merged.customer_name = [merged.FirstName, merged.LastName].filter(Boolean).join(' ').trim() || null;
  }
  // Still nameless (no name typed, none on the dialer webhook)? Ask the dialer
  // for the lead's own record — a few seconds later, once this update has
  // committed, so the fill can never be overwritten by it.
  if (blank('FirstName') && blank('customer_name') && tr.vicidial_vendor_code) {
    // The number the DIALER sent (stamped at ingest), not whatever the fronter
    // typed — it is the lead's own phone, which is what names the box.
    const dialerPhone = tr.normalized_phone || normPhone((tr.form_data || {}).cli_number || '');
    setTimeout(() => enrichFromDialer(tr.id, tr.vicidial_vendor_code, dialerPhone).catch(e =>
      logger.warn('VICIDIAL_XFER', `post-confirm name lookup failed for ${tr.id}: ${e.message}`)), 5000);
  }

  const norm = normPhone(merged.cli_number || merged.Phone || merged.customer_phone || '');

  // DEDUP (the "I hand-typed it AND clicked Confirm" double): if THIS fronter
  // already typed a real (non-pending) transfer for the same phone + company,
  // don't make a second one — fold this pending row's dialer code into it and
  // drop the pending row.
  //
  // Three conditions, each added after 2026-11-11, when this block deleted a
  // closed_won sale (Doretha Prince, 000002GS): a closer had claimed the
  // pending card and sold on it, ANOTHER fronter had typed a manual transfer
  // for the same phone, and the card's owner pressed Confirm 48 min later.
  //   1. Only the SAME fronter's own manual transfer is a duplicate of their
  //      card. Someone else's transfer for that phone is a different record.
  //   2. A card a closer has already claimed (assigned_closer_id) is a worked
  //      lead, not a duplicate — confirm it normally, never fold it away.
  //   3. A card that carries a sale is never deleted. Mig 352 enforces this in
  //      the database too (sales.transfer_id ON DELETE NO ACTION), so a failed
  //      delete falls through to the normal confirm below instead of answering
  //      "merged" for a row that still exists.
  if (norm && !tr.assigned_closer_id) {
    const { data: hasSale } = await supabaseAdmin
      .from('sales').select('id').eq('transfer_id', tr.id).limit(1);
    const since = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const { data: dupe } = hasSale?.length ? { data: null } : await supabaseAdmin
      .from('transfers')
      .select('id, vicidial_vendor_code')
      .eq('company_id', tr.company_id)
      .eq('created_by', tr.created_by)
      .eq('normalized_phone', norm)
      .neq('vicidial_pending', true)
      .neq('id', tr.id)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1).maybeSingle();
    if (dupe) {
      const { error: delErr } = await supabaseAdmin.from('transfers').delete().eq('id', tr.id);
      if (!delErr) {
        if (!dupe.vicidial_vendor_code && tr.vicidial_vendor_code) {
          await supabaseAdmin.from('transfers')
            .update({ vicidial_vendor_code: tr.vicidial_vendor_code }).eq('id', dupe.id);
          await reconcileQueuedDispoForTransfer({ id: dupe.id, company_id: tr.company_id }, norm);
        }
        logger.success('VICIDIAL_XFER', `Confirm merged pending ${tr.id} into existing manual transfer ${dupe.id} (no duplicate)`);
        return res.json({ transfer: { id: dupe.id }, merged: true, message: 'Merged with the transfer you already created — no duplicate.' });
      }
      logger.warn('VICIDIAL_XFER', `Confirm kept pending ${tr.id}: could not fold it into ${dupe.id} (${delErr.code || ''} ${delErr.message})`);
    }
  }

  const { data, error } = await supabaseAdmin.from('transfers').update({
    vicidial_pending: false,
    // If the closer already dispositioned (claimed) it, confirm into "assigned"
    // so it lands in the closer's assigned tab + compliance + admin — same as a
    // manual closer-worked transfer. No closer yet → plain "pending".
    status: tr.assigned_closer_id ? 'assigned' : 'pending',
    form_data: { ...merged, cli_number: norm || merged.cli_number || null },
    normalized_phone: norm || null,
    updated_at: new Date().toISOString(),
  }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  // A closer may have dispositioned between the pending-create and this confirm
  // → attach that queued disposition now.
  await reconcileQueuedDispoForTransfer({ id: data.id, company_id: data.company_id }, norm);
  res.json({ transfer: data });
}));

// ── superadmin: prefix registry + agent mapping (config UI) ──────────────────
const superOnly = asyncHandler(async (req, res, next) => {
  if (!(await isSuperAdmin(req.user.id))) return res.status(403).json({ error: 'Superadmin access required' });
  next();
});

api.get('/config', superOnly, asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('vicidial_config').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const ids = [...new Set((data || []).map(c => c.company_id).filter(Boolean))];
  let names = {};
  if (ids.length) { const { data: co } = await supabaseAdmin.from('companies').select('id, name').in('id', ids); (co || []).forEach(c => { names[c.id] = c.name; }); }
  res.json({ configs: (data || []).map(c => ({ ...c, company_name: names[c.company_id] || null })) });
}));

api.post('/config', superOnly, asyncHandler(async (req, res) => {
  const prefix = String(req.body.prefix || '').trim();
  if (!prefix) return res.status(400).json({ error: 'Prefix is required' });
  const { data, error } = await supabaseAdmin.from('vicidial_config')
    .insert({ prefix, company_id: req.body.company_id || null, field_map: req.body.field_map || {} }).select().single();
  if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'That prefix is already in use' : error.message });
  res.status(201).json({ config: data });
}));

api.put('/config/:id', superOnly, asyncHandler(async (req, res) => {
  const upd = {};
  if (req.body.prefix !== undefined)     upd.prefix = String(req.body.prefix).trim();
  if (req.body.company_id !== undefined) upd.company_id = req.body.company_id || null;
  if (req.body.is_active !== undefined)  upd.is_active = !!req.body.is_active;
  if (req.body.field_map !== undefined)  upd.field_map = req.body.field_map;
  const { data, error } = await supabaseAdmin.from('vicidial_config').update(upd).eq('id', req.params.id).select().single();
  if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'That prefix is already in use' : error.message });
  if (!data) return res.status(404).json({ error: 'Config not found' });
  res.json({ config: data });
}));

api.delete('/config/:id', superOnly, asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('vicidial_config').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'deleted' });
}));

// ── superadmin: backfill dispositions from a vicidial_list CSV export ─────────
// The dialer API can't dump a list's leads, but the admin UI "Download leads"
// can — that CSV carries phone_number + status for every lead, and vicidial_list
// persists (no archive wall), so even old code-less transfers are covered. The
// client parses the CSV and sends rows in batches; we match each to the newest
// CRM transfer on that phone still missing a dispo and fill it. Real outcomes
// only — no-connect / transfer / system codes are skipped.
// In a LIST EXPORT the status is the lead's FINAL disposition, so we map it as-is
// — including the dialer's no-contact outcomes (A/N/DAIR/DROP/BUSY…), which ARE
// real results here (unlike the live URL flow, where they're transient noise).
// We only skip statuses that are NOT a disposition at all: a lead still routing /
// mid-call / never worked, plus blanks. The lead_id is mapped regardless.
const LIST_SKIP = new Set([
  '', '-', 'NEW', 'INCALL', 'QUEUE', 'CH', 'DISPO',
  'XFER', 'TRANSFER', 'XDROP', 'IVRXFR', 'RQXFER',
]);
// Run async work in concurrent batches (fast, but bounded so we don't flood PG).
const runParallel = async (items, fn, conc = 50) => {
  for (let i = 0; i < items.length; i += conc) await Promise.all(items.slice(i, i + conc).map(fn));
};
api.post('/backfill/from-list', superOnly, asyncHandler(async (req, res) => {
  // Payload is phone-GROUPED: [{ phone, leads: [{ status, lead_id, date }] }].
  const groups = Array.isArray(req.body.groups) ? req.body.groups : [];
  const dryRun = req.body.dry_run === true;
  const batchId = (req.body.batch_id && /^[0-9a-f-]{36}$/i.test(req.body.batch_id)) ? req.body.batch_id : null;
  const source  = (req.body.source || '').toString().slice(0, 200) || 'list export';
  const prefix  = ['WTI', 'ETC', 'TMC'].includes(String(req.body.box_prefix || '').toUpperCase())
    ? String(req.body.box_prefix).toUpperCase() : 'WTI';
  const now = new Date().toISOString();

  let batchOk = false;
  if (batchId && !dryRun) {
    try {
      await supabaseAdmin.from('vicidial_backfill_batches')
        .upsert({ id: batchId, source, created_by: req.user.id }, { onConflict: 'id', ignoreDuplicates: true });
      batchOk = true;
    } catch { /* 112 not applied → proceed without undo tracking */ }
  }

  // chunked .in() reader (PostgREST caps URL length)
  const fetchIn = async (table, col, sel, vals) => {
    const out = [];
    for (let i = 0; i < vals.length; i += 200) {
      const { data } = await supabaseAdmin.from(table).select(sel).in(col, vals.slice(i, i + 200));
      if (data) out.push(...data);
    }
    return out;
  };

  // ── 1. parse → phone → leads ────────────────────────────────────────────────
  const phoneLeads = new Map();
  let received = 0;
  for (const g of groups) {
    const ph = normPhone(String(g.phone || ''));
    const leads = (Array.isArray(g.leads) ? g.leads : []).map(l => ({
      status: String(l.status || '').trim().toUpperCase(),
      leadId: String(l.lead_id || '').replace(/\D/g, ''),
      t: l.date ? Date.parse(l.date) : NaN,
    })).filter(l => l.leadId);
    received += leads.length;
    if (ph && leads.length) {
      if (!phoneLeads.has(ph)) phoneLeads.set(ph, []);
      phoneLeads.get(ph).push(...leads);
    }
  }
  const phones = [...phoneLeads.keys()];
  let matched = 0, applied = 0, skippedStatus = 0, noMatch = 0;
  if (!phones.length) return res.json({ ok: true, batch_id: batchId, received, matched, applied, skipped_status: 0, no_match: received });

  // ── 2. ALL code-less transfers for these phones (one bulk read) ─────────────
  const allTrs = [];
  for (let i = 0; i < phones.length; i += 200) {
    const { data } = await supabaseAdmin.from('transfers')
      .select('id, company_id, created_at, vicidial_dispo, assigned_closer_id, normalized_phone')
      .in('normalized_phone', phones.slice(i, i + 200)).is('vicidial_vendor_code', null)
      .order('created_at', { ascending: true });
    if (data) allTrs.push(...data);
  }
  const trsByPhone = new Map();
  for (const t of allTrs) { if (!trsByPhone.has(t.normalized_phone)) trsByPhone.set(t.normalized_phone, []); trsByPhone.get(t.normalized_phone).push(t); }

  // ── 3. which of those already carry a disposition (no-overwrite) ────────────
  const disposed = new Set();
  (await fetchIn('disposition_actions', 'transfer_id', 'transfer_id', allTrs.map(t => t.id))).forEach(a => disposed.add(a.transfer_id));

  // ── 4. plan pairings in memory — nearest-date first, NO hard window so every
  //       transfer that has any lead on its phone gets one (coverage first) ─────
  const plan = [];
  for (const [ph, leads] of phoneLeads) {
    const trs = trsByPhone.get(ph) || [];
    const distinct = new Set(leads.map(l => l.leadId)).size;
    if (!trs.length) { noMatch += distinct; continue; }
    const pairs = [];
    for (let ti = 0; ti < trs.length; ti++) {
      const trT = Date.parse(trs[ti].created_at);
      for (let li = 0; li < leads.length; li++) {
        const lt = leads[li].t;
        pairs.push({ ti, li, diff: Number.isFinite(lt) ? Math.abs(lt - trT) : Number.MAX_SAFE_INTEGER });
      }
    }
    pairs.sort((a, b) => a.diff - b.diff);
    const usedT = new Set(), usedLid = new Set();
    for (const p of pairs) {
      const lid = leads[p.li].leadId;
      if (usedT.has(p.ti) || usedLid.has(lid)) continue;
      usedT.add(p.ti); usedLid.add(lid);
      const tr = trs[p.ti], lead = leads[p.li];
      matched++;
      const real = !LIST_SKIP.has(lead.status);
      const already = !!tr.vicidial_dispo || disposed.has(tr.id);
      plan.push({ tr, status: lead.status, code: prefix + lead.leadId, setDispo: real && !already });
    }
    noMatch += distinct - usedLid.size;
  }

  if (dryRun) return res.json({ ok: true, batch_id: batchId, received, matched, applied: 0, skipped_status: 0, no_match: noMatch });

  // ── 5. drop collisions (code already on another transfer) + intra-batch dups ─
  const existing = new Set();
  (await fetchIn('transfers', 'vicidial_vendor_code', 'vicidial_vendor_code', [...new Set(plan.map(p => p.code))]))
    .forEach(e => existing.add(e.vicidial_vendor_code));
  const seen = new Set();
  const finalPlan = plan.filter(p => { if (existing.has(p.code) || seen.has(p.code)) return false; seen.add(p.code); return true; });

  // ── 6. dispo name + config maps, in memory ──────────────────────────────────
  const { data: dmapRows } = await supabaseAdmin.from('vicidial_dispo_map').select('company_id, vici_code, disposition_name');
  const dmap = new Map();
  (dmapRows || []).forEach(m => { if (m.disposition_name) dmap.set(`${m.company_id || ''}|${m.vici_code}`, m.disposition_name); });
  const nameFor = (co, code) => dmap.get(`${co}|${code}`) || dmap.get(`|${code}`) || code;
  const { data: cfgRows } = await supabaseAdmin.from('disposition_configs').select('id, name, color, company_id').eq('is_active', true);
  const cfgMap = new Map();
  (cfgRows || []).forEach(c => cfgMap.set(`${c.company_id || ''}|${c.name}`, c));
  const cfgFor = (co, name) => cfgMap.get(`${co}|${name}`) || cfgMap.get(`|${name}`) || null;

  // ── 7. apply transfer updates — ONE bulk RPC (migration 114), with a
  //       per-row parallel fallback if the function isn't there yet ────────────
  const items = finalPlan.map(p => ({ id: p.tr.id, code: p.code, dispo: p.setDispo ? p.status : null }));
  let usedRpc = false;
  if (items.length) {
    try {
      for (let i = 0; i < items.length; i += 2000) {
        const { error } = await supabaseAdmin.rpc('backfill_apply_transfers', { items: items.slice(i, i + 2000) });
        if (error) throw error;
      }
      usedRpc = true;
    } catch { usedRpc = false; }
  }
  if (!usedRpc) {
    await runParallel(finalPlan, async (p) => {
      const upd = { vicidial_vendor_code: p.code };
      if (p.setDispo) { upd.vicidial_dispo = p.status; upd.vicidial_dispo_at = now; }
      await supabaseAdmin.from('transfers').update(upd).eq('id', p.tr.id);
    });
  }

  // ── 8. ONE bulk insert of the visible disposition rows ──────────────────────
  const dispoPlan = finalPlan.filter(p => p.setDispo);
  if (dispoPlan.length) {
    const rows = dispoPlan.map(p => {
      const name = nameFor(p.tr.company_id, p.status);
      const cfg = cfgFor(p.tr.company_id, name);
      return {
        transfer_id: p.tr.id, company_id: p.tr.company_id, user_id: p.tr.assigned_closer_id || req.user.id,
        disposition_config_id: cfg?.id || null, disposition_name: name, color: cfg?.color || '#6b7280',
        note: `Backfill from list (${p.status})`, setter_role: 'closer',
      };
    });
    for (let i = 0; i < rows.length; i += 500) { try { await supabaseAdmin.from('disposition_actions').insert(rows.slice(i, i + 500)); } catch { /* non-critical */ } }
  }

  applied = finalPlan.length;
  skippedStatus = finalPlan.filter(p => !p.setDispo).length;

  // ── 9. bulk insert fills + roll batch totals (undo removes actions by note) ──
  if (batchOk) {
    const fillRows = finalPlan.map(p => ({
      batch_id: batchId, transfer_id: p.tr.id, prev_dispo: p.tr.vicidial_dispo || null,
      new_dispo: p.setDispo ? p.status : null, new_code: p.code, dispo_action_id: null,
    }));
    for (let i = 0; i < fillRows.length; i += 500) { try { await supabaseAdmin.from('vicidial_backfill_fills').insert(fillRows.slice(i, i + 500)); } catch { /* non-critical */ } }
    try {
      const { data: b } = await supabaseAdmin.from('vicidial_backfill_batches').select('total_rows, applied_count').eq('id', batchId).maybeSingle();
      await supabaseAdmin.from('vicidial_backfill_batches')
        .update({ total_rows: (b?.total_rows || 0) + received, applied_count: (b?.applied_count || 0) + applied }).eq('id', batchId);
    } catch { /* non-critical */ }
  }

  res.json({ ok: true, batch_id: batchId, received, matched, applied, skipped_status: skippedStatus, no_match: noMatch });
}));

// List recent import batches (newest first) so the superadmin can review / undo.
api.get('/backfill/batches', superOnly, asyncHandler(async (req, res) => {
  const { data } = await supabaseAdmin.from('vicidial_backfill_batches')
    .select('id, source, created_at, total_rows, applied_count, undone_at, undone_count')
    .order('created_at', { ascending: false }).limit(50);
  res.json({ batches: data || [] });
}));

// Undo a batch: restore each filled transfer's disposition to its previous value
// and delete the disposition_actions row we inserted — but ONLY where the value
// still equals what this batch wrote (never clobber a change made since).
api.post('/backfill/batches/:id/undo', superOnly, asyncHandler(async (req, res) => {
  const id = req.params.id;
  const { data: batch } = await supabaseAdmin.from('vicidial_backfill_batches')
    .select('id, undone_at').eq('id', id).maybeSingle();
  if (!batch) return res.status(404).json({ error: 'Batch not found' });
  if (batch.undone_at) return res.status(400).json({ error: 'This batch is already undone' });

  let { data: fills, error: fErr } = await supabaseAdmin.from('vicidial_backfill_fills')
    .select('transfer_id, prev_dispo, new_dispo, new_code, dispo_action_id').eq('batch_id', id);
  if (fErr && /new_code|column/i.test(fErr.message || '')) {  // pre-113 fallback (no code revert)
    ({ data: fills } = await supabaseAdmin.from('vicidial_backfill_fills')
      .select('transfer_id, prev_dispo, new_dispo, dispo_action_id').eq('batch_id', id));
  }
  // Bulk-read current state of every filled transfer, then revert in parallel.
  const ids = [...new Set((fills || []).map(f => f.transfer_id))];
  const cur = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabaseAdmin.from('transfers')
      .select('id, vicidial_dispo, vicidial_vendor_code').in('id', ids.slice(i, i + 200));
    (data || []).forEach(t => cur.set(t.id, t));
  }
  let undone = 0, skipped = 0;
  await runParallel((fills || []), async (f) => {
    const tr = cur.get(f.transfer_id);
    if (!tr) { skipped++; return; }
    const updates = {};
    // Revert each field only if it still holds exactly what this batch wrote.
    if (f.new_dispo && tr.vicidial_dispo === f.new_dispo) { updates.vicidial_dispo = f.prev_dispo || null; updates.vicidial_dispo_at = null; }
    if (f.new_code && tr.vicidial_vendor_code === f.new_code) { updates.vicidial_vendor_code = null; }
    if (!Object.keys(updates).length) { skipped++; return; }  // changed since → leave it
    await supabaseAdmin.from('transfers').update(updates).eq('id', f.transfer_id);
    // Remove the visible backfill row: by id if we recorded it (legacy), else by
    // its exact note on that transfer.
    if (f.dispo_action_id) await supabaseAdmin.from('disposition_actions').delete().eq('id', f.dispo_action_id);
    else if (f.new_dispo) await supabaseAdmin.from('disposition_actions').delete().eq('transfer_id', f.transfer_id).eq('note', `Backfill from list (${f.new_dispo})`);
    undone++;
  });
  await supabaseAdmin.from('vicidial_backfill_batches')
    .update({ undone_at: new Date().toISOString(), undone_count: undone }).eq('id', id);
  res.json({ ok: true, undone, skipped });
}));

// ── superadmin: backfill dispositions for OLD coded transfers ────────────────
// Only CODED transfers are recoverable: the lead's status persists in
// vicidial_list (archive-proof) so lead_field_info(status, lead_id) returns the
// real disposition. Code-LESS transfers have no lead_id and the phone call-log
// archives daily, so there is no source to read — they are intentionally skipped.
// Cursor-paged (created_at) + throttled so it never hammers the dialer; the
// client loops until done. Idempotent — re-running just re-applies the latest.
api.post('/backfill/coded', superOnly, asyncHandler(async (req, res) => {
  const batch  = Math.min(parseInt(req.body.batch, 10) || 25, 50);
  const before = req.body.before || null;  // created_at cursor — process OLDER than this
  let q = supabaseAdmin.from('transfers')
    .select('id, company_id, created_by, normalized_phone, assigned_closer_id, status, vicidial_vendor_code, created_at')
    .is('vicidial_dispo', null).not('vicidial_vendor_code', 'is', null)
    .order('created_at', { ascending: false }).limit(batch);
  if (before) q = q.lt('created_at', before);
  const { data: rows } = await q;

  let found = 0, lastCursor = before;
  for (const tr of (rows || [])) {
    lastCursor = tr.created_at;
    try {
      const code = await leadStatusByCode(tr.vicidial_vendor_code, { phone: tr.normalized_phone });   // real status or null
      if (code) {
        const dispoName = await lookupDispoName(tr.company_id, code) || code;
        await applyCloserDispo({ transfer: tr, dispoCompanyId: tr.company_id, closerUserId: null, dispoName, rawDispo: code, talk: NaN });
        found++;
      }
    } catch { /* skip a purged/bad lead, keep going */ }
    await new Promise(r => setTimeout(r, 250));  // gentle on the dialer
  }
  // total coded transfers still missing a dispo (informational progress denominator)
  const { count: remaining } = await supabaseAdmin.from('transfers')
    .select('*', { count: 'exact', head: true })
    .is('vicidial_dispo', null).not('vicidial_vendor_code', 'is', null);
  res.json({ ok: true, processed: rows?.length || 0, found, cursor: lastCursor, remaining: remaining || 0, done: (rows?.length || 0) < batch });
}));

// BACKFILL THE CUSTOMERS THAT ONLY THE DIALER KNOWS.
//
// Migration 292 repairs the transfers whose customer can be recovered from
// another CRM row. It cannot help the ones that have never been transferred
// before — and measured on the live data those are the majority: of the blank
// rows in 90 days only 926 have a sibling to copy from. For the rest the name
// exists solely in VICIdial, so it has to be fetched one lead at a time. That is
// HTTP, so it belongs here rather than in a SQL migration.
//
// Same shape as /backfill/coded: bounded batch, created_at cursor to page
// backwards, throttled so a run cannot hammer the boxes. Idempotent — a row that
// gains a name drops out of the selection, and enrichFromDialer only fills
// blanks, so re-running is always safe.
api.post('/backfill/names', superOnly, asyncHandler(async (req, res) => {
  const batch  = Math.min(parseInt(req.body.batch, 10) || 25, 50);
  const before = req.body.before || null;   // created_at cursor — process OLDER than this
  let q = supabaseAdmin.from('transfers')
    .select('id, vicidial_vendor_code, normalized_phone, created_at')
    .not('vicidial_vendor_code', 'is', null)
    .eq('vicidial_pending', false)   // never pre-type a card the fronter has not confirmed yet
    .is('form_data->>FirstName', null)
    .order('created_at', { ascending: false }).limit(batch);
  if (before) q = q.lt('created_at', before);
  const { data: rows, error } = await q;
  if (error) return res.status(500).json({ error: error.message });

  let filled = 0, lastCursor = before;
  for (const tr of (rows || [])) {
    lastCursor = tr.created_at;
    try {
      if (await enrichFromDialer(tr.id, tr.vicidial_vendor_code, tr.normalized_phone)) filled++;
    } catch { /* purged lead / box down — keep going */ }
    await new Promise(r => setTimeout(r, 250));   // gentle on the dialer
  }
  const { count: remaining } = await supabaseAdmin.from('transfers')
    .select('*', { count: 'exact', head: true })
    .not('vicidial_vendor_code', 'is', null)
    .eq('vicidial_pending', false)   // never pre-type a card the fronter has not confirmed yet
    .is('form_data->>FirstName', null);
  res.json({
    ok: true, processed: rows?.length || 0, filled, cursor: lastCursor,
    remaining: remaining || 0, done: (rows?.length || 0) < batch,
  });
}));

// Agent-id map — list users (search) with their current mapping.
api.get('/agents', superOnly, asyncHandler(async (req, res) => {
  const q = (req.query.q || '').trim();
  const buildQuery = (cols) => {
    // Was limit(100) — with 234 profiles that silently hid a third of the estate,
    // and the page is meant to be the full picture. 1000 covers it with room.
    let query = supabaseAdmin.from('user_profiles').select(cols).order('first_name').limit(1000);
    if (q) { const s = q.replace(/[%,]/g, ''); query = query.or(`first_name.ilike.%${s}%,last_name.ilike.%${s}%,vicidial_agent_id.ilike.%${s}%`); }
    return query;
  };
  let { data: profs, error: pErr } = await buildQuery('user_id, first_name, last_name, vicidial_agent_id, vicidial_agent_ids');
  if (pErr && /vicidial_agent_ids|column/i.test(pErr.message || '')) {  // pre-111 fallback
    ({ data: profs } = await buildQuery('user_id, first_name, last_name, vicidial_agent_id'));
  }
  const ids = (profs || []).map(p => p.user_id);
  let meta = {};
  if (ids.length) {
    const { data: ucr } = await supabaseAdmin.from('user_company_roles')
      .select('user_id, companies(name), custom_roles(level)').in('user_id', ids).eq('is_active', true);
    (ucr || []).forEach(r => { if (!meta[r.user_id]) meta[r.user_id] = { company: r.companies?.name || '', role: r.custom_roles?.level || '' }; });
  }

  // Duplicate detection has to look at EVERY profile, not just the ones matching
  // the search — an id shared with someone off-screen is exactly the case that
  // needs flagging, and it is what makes dialer events land on the wrong person.
  const { data: allProfs } = await supabaseAdmin
    .from('user_profiles').select('user_id, first_name, last_name, vicidial_agent_ids')
    .not('vicidial_agent_ids', 'is', null);
  const holdersById = new Map();          // agent id -> [{user_id, name}]
  (allProfs || []).forEach(p => {
    (p.vicidial_agent_ids || []).forEach(a => {
      const k = String(a).toUpperCase();
      if (!holdersById.has(k)) holdersById.set(k, []);
      holdersById.get(k).push({ user_id: p.user_id, name: `${p.first_name || ''} ${p.last_name || ''}`.trim() });
    });
  });

  // A dialer agent id is short and alphanumeric; anything else (an email, most
  // often from browser autofill) can never match a dialer event.
  const isValidId = (s) => /^[A-Z0-9][A-Z0-9._-]{0,29}$/.test(String(s).toUpperCase()) && !String(s).includes('@');
  const knownPrefixes = new Set(boxPrefixes().map(s => String(s).toUpperCase()));

  const agents = (profs || []).map(p => {
    // All dialer ids (multi-box) surfaced as a comma list; round-trips on save.
    const all = (p.vicidial_agent_ids && p.vicidial_agent_ids.length) ? p.vicidial_agent_ids : (p.vicidial_agent_id ? [p.vicidial_agent_id] : []);
    const upper = all.map(a => String(a).toUpperCase());
    return {
      user_id: p.user_id, name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'User',
      vicidial_agent_id: all.join(', '),   // legacy joined string (kept for back-compat)
      agent_ids: all,                       // array → the UI renders removable chips
      company: meta[p.user_id]?.company || '', role: meta[p.user_id]?.role || '',
      // ── diagnostics the spreadsheet view sorts and filters on ──
      active: !!meta[p.user_id],                          // has an active company role
      id_count: all.length,
      boxes: [...new Set(upper.map(a => (a.match(/^[A-Z]+/) || [''])[0]).filter(b => knownPrefixes.has(b)))],
      // ids that some OTHER profile also holds — the wrong-person root cause
      dup_ids: upper.filter(a => (holdersById.get(a) || []).some(h => h.user_id !== p.user_id)),
      dup_with: [...new Set(upper.flatMap(a => (holdersById.get(a) || [])
        .filter(h => h.user_id !== p.user_id).map(h => h.name || h.user_id.slice(0, 8))))],
      bad_ids: all.filter(a => !isValidId(a)),            // email junk etc.
      numeric_ids: upper.filter(a => /^[0-9]+$/.test(a)), // no box letter → unresolvable prefix
    };
  });

  res.json({
    agents,
    // Headline counts so the page can state the position without the UI
    // re-deriving it from a truncated page of rows.
    summary: {
      users: agents.length,
      with_ids: agents.filter(a => a.id_count > 0).length,
      without_ids: agents.filter(a => a.id_count === 0).length,
      multi_id: agents.filter(a => a.id_count > 1).length,
      inactive_with_ids: agents.filter(a => a.id_count > 0 && !a.active).length,
      duplicated: agents.filter(a => a.dup_ids.length).length,
      invalid: agents.filter(a => a.bad_ids.length).length,
      total_ids: agents.reduce((n, a) => n + a.id_count, 0),
    },
  });
}));

// Dialer agent roster (agent_stats_export) for a box over a recent window, each
// login tagged with the CRM user it's already mapped to (if any). Powers the
// "load roster → suggest ids by name → one-click add" mapping helper.
api.get('/agents/roster', superOnly, asyncHandler(async (req, res) => {
  const boxId = (req.query.box || '').trim() || null;
  const days = Math.min(60, Math.max(1, parseInt(req.query.days, 10) || 14));
  const roster = await fetchAgentRoster({ boxId, days });
  const logins = [...new Set(roster.map(r => r.login))];
  const mappedBy = {};
  for (let i = 0; i < logins.length; i += 100) {
    const { data } = await supabaseAdmin.from('user_profiles')
      .select('user_id, first_name, last_name, vicidial_agent_ids').overlaps('vicidial_agent_ids', logins.slice(i, i + 100));
    for (const p of (data || [])) for (const id of (p.vicidial_agent_ids || [])) {
      if (logins.includes(id)) mappedBy[id] = { user_id: p.user_id, name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'User' };
    }
  }
  res.json({
    boxes: getBoxes().map(b => ({ id: b.id, prefix: b.prefix })),
    roster: roster.map(r => ({ ...r, mapped_to: mappedBy[r.login] || null })),
  });
}));

api.post('/agents', superOnly, asyncHandler(async (req, res) => {
  if (!req.body.user_id) return res.status(400).json({ error: 'user_id required' });
  // Accept one id or a comma/space-separated list (a user can work several boxes).
  const rawIds = [...new Set(String(req.body.agent_id || '').split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean))];
  // Same guard as POST/PUT /users: a dialer agent id is short and alphanumeric.
  // Chrome autofill drops an email into this box and used to overwrite a working
  // mapping, which silently stopped that agent's leads reaching the CRM.
  const badIds = rawIds.filter(id => !/^[A-Z0-9][A-Z0-9._-]{0,29}$/.test(id) || id.includes('@'));
  if (badIds.length) {
    return res.status(400).json({
      error: `Not a valid VICIdial agent id: ${badIds.join(', ')}. Use the dialer login (e.g. ETC0895 or 5006) — an email address is usually the browser autofilling this box.`,
    });
  }
  const agentIds = rawIds;
  const primary = agentIds[0] || null;
  if (agentIds.length) {  // reject ids already mapped to ANOTHER user (both columns)
    const list = agentIds.join(',');
    const { data: clash } = await supabaseAdmin.from('user_profiles')
      .select('user_id, vicidial_agent_id, vicidial_agent_ids')
      .or(`vicidial_agent_id.in.(${list}),vicidial_agent_ids.ov.{${list}}`).limit(5);
    if ((clash || []).some(r => r.user_id !== req.body.user_id)) {
      return res.status(409).json({ error: 'One of those agent ids is already mapped to another user' });
    }
  }
  let { error } = await supabaseAdmin.from('user_profiles')
    .update({ vicidial_agent_id: primary, vicidial_agent_ids: agentIds }).eq('user_id', req.body.user_id);
  if (error && /vicidial_agent_ids|column/i.test(error.message || '')) {  // pre-111 fallback
    ({ error } = await supabaseAdmin.from('user_profiles').update({ vicidial_agent_id: primary }).eq('user_id', req.body.user_id));
  }
  if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'That agent id is already mapped to another user' : error.message });
  // Transfers that were waiting on one of these ids get their closer now.
  if (agentIds.length) creditCloserDispoAgents({ onlyAgents: agentIds }).catch(() => {});
  res.json({ ok: true });
}));

// Dialer ids that set closer dispositions but are on no CRM profile, with how
// many transfers each is holding without a closer (mig 382).
api.get('/agents/unknown', superOnly, asyncHandler(async (req, res) => {
  const r = await creditCloserDispoAgents();
  res.json({ unknown: r.unknown, credited: r.credited, pending_migration: !!r.skipped });
}));

// ── superadmin: disposition map (raw dialer code → CRM disposition) ──────────
// CRM dispositions for the dropdown. Mirror the closer's actual dropdown: GLOBAL
// configs (company_id IS NULL) PLUS the selected company's own — many CRMs keep
// all dispositions global, so a strict company filter would show nothing.
api.get('/dispositions', superOnly, asyncHandler(async (req, res) => {
  let q = supabaseAdmin.from('disposition_configs').select('id, name, company_id').eq('is_active', true).order('name');
  const cid = req.query.company_id;
  if (cid && cid !== '__global__') q = q.or(`company_id.is.null,company_id.eq.${cid}`);
  const { data, error } = await q;
  if (error) return res.status(500).json({ error: error.message });
  // distinct names
  const seen = new Set(); const names = [];
  (data || []).forEach(d => { if (d.name && !seen.has(d.name)) { seen.add(d.name); names.push(d.name); } });
  res.json({ dispositions: names });
}));

api.get('/dispo-map', superOnly, asyncHandler(async (req, res) => {
  const cid = req.query.company_id;
  let q = supabaseAdmin.from('vicidial_dispo_map').select('*');
  if (cid === '__global__') q = q.is('company_id', null);
  else if (cid) q = q.or(`company_id.is.null,company_id.eq.${cid}`);   // company rows + global
  // Unmapped (pending) first, then by most-seen.
  const { data, error } = await q.order('disposition_name', { ascending: true, nullsFirst: true }).order('hits', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ map: data || [] });
}));

api.post('/dispo-map', superOnly, asyncHandler(async (req, res) => {
  const isGlobal = req.body.company_id === '__global__' || req.body.global === true;
  const company_id = isGlobal ? null : (req.body.company_id || null);
  const vici_code  = String(req.body.vici_code || '').trim().toUpperCase();
  if (!vici_code) return res.status(400).json({ error: 'vici_code is required' });
  if (!company_id && !isGlobal) return res.status(400).json({ error: 'Pick a company or Global' });
  const fields = {
    disposition_name: req.body.disposition_name ? String(req.body.disposition_name).trim() : null,
    category: req.body.category ? String(req.body.category).trim() : null,
  };
  // The UNIQUE(company_id, vici_code) index doesn't dedupe NULL company_id, so
  // handle global rows with an explicit find-then-write.
  if (isGlobal) {
    const { data: existing } = await supabaseAdmin.from('vicidial_dispo_map')
      .select('id').is('company_id', null).eq('vici_code', vici_code).maybeSingle();
    if (existing) {
      const { data, error } = await supabaseAdmin.from('vicidial_dispo_map').update(fields).eq('id', existing.id).select().single();
      if (error) return res.status(500).json({ error: error.message });
      return res.status(201).json({ entry: data });
    }
    const { data, error } = await supabaseAdmin.from('vicidial_dispo_map')
      .insert({ company_id: null, vici_code, ...fields }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    return res.status(201).json({ entry: data });
  }
  const { data, error } = await supabaseAdmin.from('vicidial_dispo_map')
    .upsert({ company_id, vici_code, ...fields }, { onConflict: 'company_id,vici_code' }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json({ entry: data });
}));

api.put('/dispo-map/:id', superOnly, asyncHandler(async (req, res) => {
  const upd = {};
  if (req.body.disposition_name !== undefined) upd.disposition_name = req.body.disposition_name ? String(req.body.disposition_name).trim() : null;
  if (req.body.category !== undefined)         upd.category = req.body.category ? String(req.body.category).trim() : null;
  const { data, error } = await supabaseAdmin.from('vicidial_dispo_map').update(upd).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'Not found' });
  res.json({ entry: data });
}));

api.delete('/dispo-map/:id', superOnly, asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('vicidial_dispo_map').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: 'deleted' });
}));

// ── superadmin: dialer boxes (URL / API user+pass / prefix) ──────────────────
// Manage the dialers from Settings so a URL/cred/prefix change needs no redeploy.
// Every write refreshes the in-memory box list so it takes effect immediately.
api.get('/boxes', superOnly, asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('vicidial_boxes').select('*').order('sort_order', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  // Never ship the API password to the client — the edit form leaves it blank
  // (blank = keep). Just signal whether one is set.
  // Same for the read-only database login (mig 383).
  const boxes = (data || []).map(b => ({ ...b, api_pass: undefined, has_pass: !!b.api_pass, db_pass: undefined, has_db_pass: !!b.db_pass }));
  res.json({ boxes });
}));

// The read-only database login of a box (mig 383). A blank password keeps the
// saved one; a blank host removes the login. Kept apart from the box fields so a
// request from a browser tab on the previous build (which sends none of these)
// changes nothing.
function dbPatchOf(b) {
  const patch = {};
  if (b.db_host !== undefined) patch.db_host = String(b.db_host || '').trim() || null;
  if (b.db_port !== undefined) { const n = parseInt(b.db_port, 10); patch.db_port = n > 0 && n < 65536 ? n : null; }
  if (b.db_name !== undefined) patch.db_name = String(b.db_name || '').trim() || null;
  if (b.db_user !== undefined) patch.db_user = String(b.db_user || '').trim() || null;
  if (b.db_pass !== undefined && b.db_pass !== '') patch.db_pass = String(b.db_pass);
  if (patch.db_host === null) Object.assign(patch, { db_port: null, db_name: null, db_user: null, db_pass: null, db_tested_at: null, db_test_result: null });
  return patch;
}
const safeBox = (b) => (b ? { ...b, api_pass: undefined, has_pass: !!b.api_pass, db_pass: undefined, has_db_pass: !!b.db_pass } : b);

// Try the saved login: can the CRM reach the dialer's database, and is the
// login really read-only? Reads only (SELECT VERSION, SHOW GRANTS, table names).
api.post('/boxes/:id/db-test', superOnly, asyncHandler(async (req, res) => {
  const { data: box } = await supabaseAdmin.from('vicidial_boxes').select('*').eq('id', req.params.id).maybeSingle();
  if (!box) return res.status(404).json({ error: 'Box not found' });
  if (!box.db_host || !box.db_user) return res.status(400).json({ error: 'Save the database host and user first' });
  const result = await require('../utils/dialerDb').testConnection(box);
  await supabaseAdmin.from('vicidial_boxes')
    .update({ db_tested_at: new Date().toISOString(), db_test_result: result }).eq('id', box.id).then(() => {}, () => {});
  res.json(result);
}));

api.post('/boxes', superOnly, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const row = {
    name: String(b.name || '').trim().toLowerCase(),
    prefix: String(b.prefix || '').trim().toUpperCase(),
    base_url: String(b.base_url || '').trim().replace(/\/+$/, ''),
    api_user: String(b.api_user || '').trim(),
    api_pass: String(b.api_pass || '').trim(),
    is_active: b.is_active !== false,
    sort_order: parseInt(b.sort_order, 10) || 0,
    note: b.note ? String(b.note).trim() : null,
    validation_url: b.validation_url ? String(b.validation_url).trim() : null,
    ...dbPatchOf(b),
  };
  if (!row.name || !row.prefix || !row.base_url || !row.api_user) return res.status(400).json({ error: 'name, prefix, base_url and api_user are required' });
  const { data, error } = await supabaseAdmin.from('vicidial_boxes').insert(row).select().single();
  if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'A box with that name already exists' : error.message });
  await refreshBoxes();
  res.json({ box: safeBox(data) });
}));

api.patch('/boxes/:id', superOnly, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const patch = { updated_at: new Date().toISOString() };
  if (b.name     !== undefined) patch.name = String(b.name).trim().toLowerCase();
  if (b.prefix   !== undefined) patch.prefix = String(b.prefix).trim().toUpperCase();
  if (b.base_url !== undefined) patch.base_url = String(b.base_url).trim().replace(/\/+$/, '');
  if (b.api_user !== undefined) patch.api_user = String(b.api_user).trim();
  if (b.api_pass !== undefined && b.api_pass !== '') patch.api_pass = String(b.api_pass).trim();
  if (b.is_active !== undefined) patch.is_active = !!b.is_active;
  if (b.sort_order !== undefined) patch.sort_order = parseInt(b.sort_order, 10) || 0;
  if (b.note !== undefined) patch.note = b.note ? String(b.note).trim() : null;
  if (b.validation_url !== undefined) patch.validation_url = b.validation_url ? String(b.validation_url).trim() : null;
  Object.assign(patch, dbPatchOf(b));
  const { data, error } = await supabaseAdmin.from('vicidial_boxes').update(patch).eq('id', req.params.id).select().single();
  if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'A box with that name already exists' : error.message });
  await refreshBoxes();
  res.json({ box: safeBox(data) });
}));

api.delete('/boxes/:id', superOnly, asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('vicidial_boxes').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  await refreshBoxes();
  res.json({ ok: true });
}));

// ── Dialer activity for one phone (Numbers Intelligence "what happened") ──────
// One-click, READ-ONLY view of a number's real VICIdial call history: every call
// with its disposition (raw code → mapped friendly name), talk length in seconds,
// agent (dialer id → CRM name) and hangup reason, plus a summary (total talk time
// + the last REAL outcome). Touches the dialer only — writes nothing. Available
// to superadmin + admin/manager/compliance/readonly roles (not fronters/closers).
const NUMBER_ACTIVITY_ROLES = new Set([
  'readonly_admin', 'compliance_manager', 'company_admin',
  'operations_manager', 'closer_manager', 'fronter_manager',
]);
// Dialer codes that are NOT a real customer-contact outcome (answering machine,
// no-answer, dead air, system/in-progress) — used to surface the last REAL dispo.
const NA_ACTIVITY = new Set(['A','N','NA','DAIR','DROP','AFTHRS','B','DC','AB','ADC','PDROP','AA','NANQUE','TIMEOT','CXHNGP','INCALL','QUEUE','CH','DISPO','NEW']);
api.get('/number-activity', asyncHandler(async (req, res) => {
  const superadmin = await isSuperAdmin(req.user.id);
  if (!superadmin && !NUMBER_ACTIVITY_ROLES.has(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  const phone = String(req.query.phone || '').replace(/\D/g, '');
  if (phone.length < 7) return res.status(400).json({ error: 'A valid phone number is required' });
  const companyId = req.query.company_id || null;
  const tail10 = phone.slice(-10);
  const codeOf = (c) => String(c.call_status || c.lead_status || '').toUpperCase();

  // (1) LIVE dialer call log (recent; archives away for old numbers) + why-empty
  //     diagnostics so an empty result reads as "couldn't query" when it should.
  const { calls: rawCalls, errors: dialerErrors } = await lookupCallsByPhoneDiag(phone);
  const capped = rawCalls.slice(0, 100);

  // (2) DURABLE CRM record — dispositions captured from the dialer via the
  //     webhooks. Survives dialer archival and includes manual-dial calls that
  //     became transfers, so an old/manual number still shows its history.
  const { data: crmTransfers } = await supabaseAdmin.from('transfers')
    .select('id, vicidial_dispo, vicidial_talk_time, vicidial_dispo_at, created_at, assigned_closer_id, status')
    .eq('normalized_phone', tail10).order('created_at', { ascending: false }).limit(50);
  const transferIds = (crmTransfers || []).map(t => t.id);
  let crmActs = [];
  if (transferIds.length) {
    const { data } = await supabaseAdmin.from('disposition_actions')
      .select('transfer_id, disposition_name, color, created_at, user_id, note, setter_role')
      .in('transfer_id', transferIds).order('created_at', { ascending: false }).limit(200);
    crmActs = data || [];
  }

  // dispo code → friendly name (company row wins over global), one query.
  const codes = [...new Set(capped.map(codeOf).filter(Boolean))];
  const nameByCode = {};
  if (codes.length) {
    let q = supabaseAdmin.from('vicidial_dispo_map').select('vici_code, disposition_name, company_id').in('vici_code', codes);
    q = companyId ? q.or(`company_id.is.null,company_id.eq.${companyId}`) : q.is('company_id', null);
    const { data } = await q;
    for (const row of (data || [])) { if (row.disposition_name && (!nameByCode[row.vici_code] || row.company_id)) nameByCode[row.vici_code] = row.disposition_name; }
  }

  // names: dialer agent ids + CRM user ids → display names.
  const agentIds = [...new Set(capped.map(c => c.user).filter(u => u && !/^(VDAD|VDCL|admin|-+)$/i.test(u)))];
  const agentName = {};
  if (agentIds.length) {
    const { data } = await supabaseAdmin.from('user_profiles').select('first_name, last_name, vicidial_agent_ids').overlaps('vicidial_agent_ids', agentIds);
    for (const p of (data || [])) for (const id of (p.vicidial_agent_ids || [])) if (agentIds.includes(id)) agentName[id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || null;
  }
  const crmUserIds = [...new Set([...crmActs.map(a => a.user_id), ...(crmTransfers || []).map(t => t.assigned_closer_id)].filter(Boolean))];
  const crmName = {};
  if (crmUserIds.length) {
    const { data } = await supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', crmUserIds);
    for (const p of (data || [])) crmName[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || null;
  }

  const dialerCalls = capped.map(c => {
    const raw = codeOf(c);
    return {
      box: c.box, at: c.call_date, length: Number(c.length) || 0,
      dispo_raw: raw || null, dispo_name: nameByCode[raw] || null,
      connected: !!raw && !NA_ACTIVITY.has(raw),
      agent: c.user || null, agent_name: c.user ? (agentName[c.user] || null) : null,
      hangup: c.hangup_reason || null,
    };
  });

  // Talk time per transfer annotates the CRM events.
  const talkByTransfer = {};
  (crmTransfers || []).forEach(t => { if (t.vicidial_talk_time != null) talkByTransfer[t.id] = Number(t.vicidial_talk_time) || 0; });
  const crmEvents = crmActs.map(a => ({
    at: a.created_at, disposition: a.disposition_name || null, color: a.color || null,
    who: a.user_id ? (crmName[a.user_id] || null) : null, role: a.setter_role || null,
    note: a.note || null, talk: talkByTransfer[a.transfer_id] ?? null,
  }));
  // A transfer whose dialer dispo produced no disposition_action still surfaces.
  (crmTransfers || []).forEach(t => {
    if (t.vicidial_dispo && !crmActs.some(a => a.transfer_id === t.id)) {
      crmEvents.push({ at: t.vicidial_dispo_at || t.created_at, disposition: t.vicidial_dispo, color: null,
        who: t.assigned_closer_id ? (crmName[t.assigned_closer_id] || null) : null, role: 'closer', note: 'From dialer', talk: talkByTransfer[t.id] ?? null });
    }
  });
  crmEvents.sort((a, b) => (String(a.at) < String(b.at) ? 1 : -1));

  // Summary — prefer the dialer's per-call reality, fall back to the CRM record.
  const dialerTalk = dialerCalls.reduce((a, c) => a + c.length, 0);
  const crmTalk = Object.values(talkByTransfer).reduce((a, s) => a + (s || 0), 0);
  const lastReal = dialerCalls.find(c => c.connected) || null;
  const lastCrm = crmEvents[0] || null;
  res.json({
    phone, tail10,
    summary: {
      dialer_calls: dialerCalls.length,
      crm_events: crmEvents.length,
      talk_seconds: dialerTalk || crmTalk,
      last_dispo: lastReal ? (lastReal.dispo_name || lastReal.dispo_raw) : (lastCrm ? lastCrm.disposition : null),
      last_dispo_raw: lastReal?.dispo_raw || null,
      last_at: lastReal?.at || dialerCalls[0]?.at || lastCrm?.at || null,
      last_agent: lastReal?.agent_name || lastReal?.agent || lastCrm?.who || null,
      source: lastReal ? 'dialer' : (lastCrm ? 'crm' : null),
    },
    calls: dialerCalls,
    crm: crmEvents,
    diagnostics: dialerErrors,
  });
}));

// Exported so the CRM transfer-create / confirm paths can attach a closer
// disposition that queued before the transfer existed (the fronter-xfer path
// already reconciles; the manual/webform paths did not, leaving the dispo stuck
// in the queue and the transfer showing no closer/disposition).
// resolveAgent additionally exported for QA v2's ingest hook (Phase 5) — pure
// reuse, no change to its behavior or any existing caller here.
// fronterXferHandler / closerDispoHandler are exported for utils/dialers/bridge.js
// — the multi-dialer layer (migration 320) runs THESE handlers for a CallTools
// or generic webhook instead of reimplementing transfer creation and
// disposition matching. They are ordinary express handlers; the bridge calls
// them with a synthetic req/res, never over HTTP.
module.exports = {
  ingest, api, reconcileQueuedDispoForTransfer, fetchAndApplyDispo, resolveAgent, xferCode,
  creditCloserDispoAgents, isCloserSideUser,
  // For the dialer-database net (utils/closerCreditDb.js): the webhook's own
  // disposition steps, so a disposition it recovers lands exactly as a live one.
  applyCloserDispo, bumpDispoMap, dispoOpensSaleForm,
  fronterXferHandler, closerDispoHandler,
  realCode,   // exported for its tests — the rule is small and easy to break
};
