/**
 * Notification Service
 * Creates in-app notifications + fires Web Push for business events.
 *
 * Events:
 *   transfer_created    — fronter created & directly assigned to closer
 *   transfer_assigned   — closer receives a direct transfer
 *   transfer_rejected   — closer rejected → fronter + managers notified
 *   transfer_edited     — fronter manager edited transfer → stakeholders notified
 *   sale_created        — closer created a sale → fronter + managers notified
 *   sale_updated        — sale status changed → managers notified
 *   compliance_updated  — compliance manager updated sale → managers notified
 *
 * Deduplication:
 *   createNotification / notifyUsers accept an optional dedupKey / dedupBase.
 *   When provided, the row is upserted with ignoreDuplicates so retried HTTP
 *   requests or race conditions cannot create duplicate notifications.
 *   Key format: {type}_{entityId}_{userId}_{hourBlock} (1-hour window).
 */

const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const { getConfig } = require('./businessConfig');
const { resolveDelivery, pushNow, withSuperadmins, superadminIds } = require('./pwaPolicy');

// Config-driven gate. Returns true when the named notification flag is on.
// Cached via businessConfig's 60s TTL so each event is a cheap lookup.
//
// This is the ORIGINAL gate and it still runs, on the three events that always
// had one. Those three flags are written in lockstep by PUT /api/pwa, so the
// admin matrix and the older Business Rules panel can never disagree — and this
// file needs no special case for them.
async function shouldNotify(companyId, key, fallback = true) {
  try {
    const v = await getConfig(companyId, `notifications.${key}`, fallback);
    return !!v;
  } catch { return !!fallback; }
}

// ─── the matrix gate ─────────────────────────────────────────────────────────
// Every notification and every push in this file now passes through
// resolveDelivery(). With no configuration — which is the shipped state — it
// returns the ids it was handed with inapp and push both true, so everything
// below behaves exactly as it did before the gate existed. That property is
// what makes it safe to put in front of the code that tells a closer their sale
// came back and compliance that a sale arrived.
//
// Push for a single, individually-targeted recipient. A helper so the seven
// direct sends in this file cannot drift apart from one another, and so each
// one names the event type it belongs to instead of implying it.
// A note on the `data` these push payloads carry. They used to send a bare
// { sale_id } while the in-app row for the SAME event carried the reference no
// and the customer name — so the push path threw away exactly the context that
// makes a notification worth reading, and handed the client an id with nothing
// to label it. Every push below now carries what its bell twin carries.
//
// This adds no event type and bypasses nothing: every one of these still goes
// through resolveDelivery, so the 17-event matrix still decides what sends.
async function pushForEvent(type, userId, companyId, payload) {
  if (!userId) return;
  try {
    const { pushIds } = await resolveDelivery(type, [userId], companyId);
    if (!pushIds.length) return;
    pushNow(pushIds, payload).catch(() => {});
  } catch { /* a push is never worth failing the business write for */ }
}

// All management roles — notified for company-wide events.
const MANAGER_LEVELS = [
  'superadmin', 'readonly_admin',
  'company_admin', 'operations_manager',
  'fronter_manager', 'manager',
  'closer_manager', 'compliance_manager',
];

// Floor managers — per-event notifications (not compliance_manager).
const FLOOR_MANAGER_LEVELS = [
  'company_admin', 'operations_manager',
  'fronter_manager', 'manager',
  'closer_manager',
];

// Current UTC hour block: e.g. "2024-01-15T14"
// Used as dedup window — same event on same entity for same user within one hour = single notification.
const hourBlock = () => new Date().toISOString().slice(0, 13);

// ─── helpers ─────────────────────────────────────────────────────────────────

// Insert rows that carry a dedup_key, skipping the ones already there.
//
// NOT an upsert. The unique index on dedup_key is PARTIAL (WHERE dedup_key IS
// NOT NULL) and `ON CONFLICT (dedup_key)` cannot use a partial index without
// repeating its predicate, which PostgREST cannot send: every such upsert
// answered 42P10 and wrote NOTHING. Until 2026-12-11 no deduped notification
// had ever been saved (0 rows with a dedup_key) -- "sale approved", "sale
// awaiting review" and the rest reached phones by push but never the bell, so
// the approval confetti, which fires on the bell row, never fired either.
// A plain insert lets the same index do the dedup: a duplicate is 23505.
async function insertDeduped(rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return { error: null };
  const first = await supabaseAdmin.from('notifications').insert(list);
  if (!first.error || first.error.code !== '23505' || list.length === 1) {
    return { error: first.error && first.error.code === '23505' ? null : first.error };
  }
  // One duplicate fails the whole batch: send them one by one, skipping it.
  let lastErr = null;
  for (const row of list) {
    const { error } = await supabaseAdmin.from('notifications').insert(row);
    if (error && error.code !== '23505') lastErr = error;
  }
  return { error: lastErr };
}

/**
 * Insert one notification.
 * @param {string} [dedupKey] - If set, upsert with ignoreDuplicates to prevent duplicates on retry.
 */
async function createNotification({ userId, companyId, type, title, message, data, dedupKey }) {
  // The in-app half of the gate. Push is sent separately by the callers, each
  // through pushForEvent, so the two channels stay independently controllable.
  const { inappIds } = await resolveDelivery(type, [userId], companyId);
  if (!inappIds.length) return;

  const row = {
    user_id:    userId,
    company_id: companyId || null,
    type,
    title,
    message:    message || null,
    data:       data    || null,
    is_read:    false,
  };
  if (dedupKey) row.dedup_key = dedupKey;

  const op = dedupKey
    ? insertDeduped(row)
    : supabaseAdmin.from('notifications').insert(row);

  const { error } = await op;
  if (error) logger.warn('NOTIF', `Failed for user ${userId}: ${error.message}`);
}

/**
 * Insert notifications for multiple users.
 * @param {string} [payload.dedupBase] - Base string for dedup key; full key = dedupBase_userId_hour.
 */
async function notifyUsers(userIds, payload) {
  if (!userIds?.length) return;

  // One gate for both channels. `ids` is the caller's list unless an admin has
  // narrowed this event to specific roles; inapp/push are the per-channel
  // switches, with push additionally false inside quiet hours.
  const { inappIds, pushIds } = await resolveDelivery(payload.type, userIds, payload.companyId);
  if (!inappIds.length && !pushIds.length) return;

  if (inappIds.length) {
    const hour = hourBlock();
    const rows = inappIds.map(uid => {
      const row = {
        user_id:    uid,
        company_id: payload.companyId || null,
        type:       payload.type,
        title:      payload.title,
        message:    payload.message  || null,
        data:       payload.data     || null,
        is_read:    false,
      };
      // dedupPermanent = once per person EVER (no hour in the key). For a job
      // that re-detects the same fact on every run -- an earned quota milestone
      // is re-found every 10 minutes -- the hourly key would ring once an hour.
      if (payload.dedupBase) row.dedup_key = payload.dedupPermanent
        ? `${payload.dedupBase}_${uid}`
        : `${payload.dedupBase}_${uid}_${hour}`;
      return row;
    });

    const op = payload.dedupBase
      ? insertDeduped(rows)
      : supabaseAdmin.from('notifications').insert(rows);

    const { error } = await op;
    if (error) logger.warn('NOTIF', `Bulk insert failed: ${error.message}`);
  }

  // Web Push (fire-and-forget) — type doubles as the tag for OS grouping.
  // A separate list from the in-app one: a user can be muted for push and still
  // get the bell entry, so the two are no longer the same set of people.
  if (pushIds.length) {
    pushNow(pushIds, {
      title: payload.title,
      body:  payload.message || payload.title,
      tag:   payload.type,
      data:  payload.data || {},
    }).catch(() => {});
  }
}

/** Get user IDs in a company that match certain role levels */
async function getUserIdsByLevel(companyId, levels) {
  try {
    const { data, error } = await supabaseAdmin
      .from('user_company_roles')
      .select('user_id, custom_roles(level)')
      .eq('company_id', companyId)
      .eq('is_active', true);
    if (error || !data) return [];
    return data
      .filter(r => levels.includes(r.custom_roles?.level))
      .map(r => r.user_id);
  } catch { return []; }
}

// EVERY compliance manager, whichever company their login sits in. Compliance
// works every company's sales, but each compliance login belongs to ONE company
// (its own), so getUserIdsByLevel(<the sale's company>, ['compliance_manager'])
// finds nobody: "sale awaiting review" reached a company admin and no reviewer.
async function complianceIds() {
  try {
    const { data } = await supabaseAdmin.from('user_company_roles')
      .select('user_id, custom_roles!inner(level)')
      .eq('custom_roles.level', 'compliance_manager').eq('is_active', true);
    return [...new Set((data || []).map(r => r.user_id))];
  } catch { return []; }
}

async function notifyManagers(companyId, payload) {
  const ids = await getUserIdsByLevel(companyId, MANAGER_LEVELS);
  await notifyUsers(ids, { ...payload, companyId });
}

async function notifyFloorManagers(companyId, payload) {
  const ids = await getUserIdsByLevel(companyId, FLOOR_MANAGER_LEVELS);
  await notifyUsers(ids, { ...payload, companyId });
}

// A closer's own "your sale was approved" notification doesn't need to name
// their own company or fronter — they already know both. Someone who oversees
// MULTIPLE companies/fronters (compliance, company_admin, superadmin) does
// not, and every sale notification below used to make them tap into the
// record just to find out who sold what for whom. resolveSaleContext fetches
// that once per event so the manager/superadmin-facing messages can say it in
// the text itself.
//
// fronter_id is null on legacy rows — same fallback compliance.js's
// resolvedFronterId uses: the linked transfer's creator IS the fronter for
// that lead by definition. fronterCompanyId is looked up unconditionally
// (not just when fronter_id was missing) because onSaleApproved needs it even
// when fronter_id was already stamped, to decide whether the fronter's OWN
// company's managers need a separate cross-company notification.
async function resolveSaleContext(sale) {
  const companyId = sale.company_id;
  let fronterId = sale.fronter_id || null;
  let fronterCompanyId = null;

  const [companyRes, transferRes] = await Promise.all([
    companyId
      ? supabaseAdmin.from('companies').select('name').eq('id', companyId).maybeSingle()
      : Promise.resolve({ data: null }),
    sale.transfer_id
      ? supabaseAdmin.from('transfers').select('created_by, company_id').eq('id', sale.transfer_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  if (transferRes.data) {
    fronterId = fronterId || transferRes.data.created_by || null;
    fronterCompanyId = transferRes.data.company_id || null;
  }

  let fronterName = null;
  if (fronterId) {
    const { data: fp } = await supabaseAdmin
      .from('user_profiles').select('first_name, last_name').eq('user_id', fronterId).maybeSingle();
    fronterName = fp ? `${fp.first_name || ''} ${fp.last_name || ''}`.trim() || null : null;
  }

  return { companyName: companyRes.data?.name || null, fronterId, fronterName, fronterCompanyId };
}

// " · Plan: X · $Y/mo" — appended only to the richer manager/superadmin sale
// messages, never to the closer's/fronter's own (they already know their own
// deal numbers).
function saleDetailSuffix(sale) {
  const bits = [];
  if (sale.plan) bits.push(`Plan: ${sale.plan}`);
  const amt = Number(sale.monthly_payment);
  if (sale.monthly_payment != null && !isNaN(amt) && amt > 0) bits.push(`$${amt.toFixed(2)}/mo`);
  return bits.length ? ` · ${bits.join(' · ')}` : '';
}

// "for {company} (fronter: {fronter})" — the piece every manager/superadmin
// sale message below was missing. Degrades gracefully: drops the fronter
// clause if unresolvable, drops the whole thing if the company lookup failed,
// so a lookup miss can never block the notification itself.
function saleAttribution(ctx) {
  if (!ctx.companyName) return '';
  return ` for ${ctx.companyName}${ctx.fronterName ? ` (fronter: ${ctx.fronterName})` : ''}`;
}

// ─── business events ──────────────────────────────────────────────────────────

async function onTransferCreated({ transfer, fronterName, closerUserId }) {
  const customerName = transfer.form_data?.customer_name || 'New Customer';
  const companyId    = transfer.company_id;

  if (closerUserId && (await shouldNotify(companyId, 'transfer_assigned_notify_closer', true))) {
    await createNotification({
      userId: closerUserId, companyId,
      type:     'transfer_assigned',
      title:    'New transfer assigned to you',
      message:  `${fronterName} transferred ${customerName} directly to you.`,
      data:     { transfer_id: transfer.id, customer_name: customerName },
      dedupKey: `transfer_assigned_${transfer.id}_${closerUserId}_${hourBlock()}`,
    });
    await pushForEvent('transfer_assigned', closerUserId, companyId, {
      title: 'New transfer assigned',
      body:  `${fronterName} transferred ${customerName} directly to you.`,
      tag:   'transfer_assigned',
      data:  { transfer_id: transfer.id, customer_name: customerName },
    });
  }

  await notifyFloorManagers(companyId, {
    type:      'transfer_created',
    title:     'Transfer created',
    message:   `${fronterName} transferred ${customerName} to a closer.`,
    data:      { transfer_id: transfer.id, customer_name: customerName },
    dedupBase: `transfer_created_${transfer.id}`,
  });
}

async function onTransferRejected({ transfer, closerName, reason }) {
  const customerName  = transfer.form_data?.customer_name || 'Customer';
  const companyId     = transfer.company_id;
  const fronterUserId = transfer.created_by;
  const notifyFronter = await shouldNotify(companyId, 'transfer_reject_notify_fronter', true);

  if (fronterUserId && notifyFronter) {
    await createNotification({
      userId: fronterUserId, companyId,
      type:    'transfer_rejected',
      title:   'Transfer rejected',
      message: `${closerName} rejected your transfer for ${customerName}. Reason: ${reason || 'No reason given'}`,
      data:    { transfer_id: transfer.id, customer_name: customerName, reason },
    });
    await pushForEvent('transfer_rejected', fronterUserId, companyId, {
      title: 'Transfer rejected',
      body:  `${closerName} rejected ${customerName}${reason ? ' — ' + reason : ''}`,
      tag:   'transfer_rejected',
      data:  { transfer_id: transfer.id, customer_name: customerName, reason },
    });
  }

  const fronterMgrIds = await getUserIdsByLevel(companyId, ['manager', 'fronter_manager', 'operations_manager']);
  await notifyUsers(fronterMgrIds, {
    companyId,
    type:    'transfer_rejected',
    title:   'Transfer rejected by closer',
    message: `${closerName} rejected the transfer for ${customerName}.`,
    data:    { transfer_id: transfer.id, customer_name: customerName, reason },
  });

  if (transfer.assigned_closer_id) {
    const { data: closerRole } = await supabaseAdmin
      .from('user_company_roles')
      .select('company_id')
      .eq('user_id', transfer.assigned_closer_id)
      .eq('is_active', true)
      .single();
    if (closerRole?.company_id && closerRole.company_id !== companyId) {
      const closerMgrIds = await getUserIdsByLevel(closerRole.company_id, ['closer_manager', 'operations_manager', 'company_admin']);
      await notifyUsers(closerMgrIds, {
        companyId: closerRole.company_id,
        type:    'transfer_rejected',
        title:   'Transfer rejected',
        message: `${closerName} rejected the transfer for ${customerName}.`,
        data:    { transfer_id: transfer.id, customer_name: customerName, reason },
      });
    }
  }
}

async function onTransferEdited({ transfer, editorName, reason }) {
  const customerName  = transfer.form_data?.customer_name || 'Customer';
  const fronterUserId = transfer.created_by;

  if (fronterUserId && fronterUserId !== transfer._editorId) {
    await createNotification({
      userId: fronterUserId, companyId: transfer.company_id,
      type:    'transfer_edited',
      title:   'Your transfer was updated',
      message: `${editorName} edited the transfer for ${customerName}. Reason: ${reason}`,
      data:    { transfer_id: transfer.id, customer_name: customerName, reason },
    });
  }
}

async function onSaleSubmittedForReview({ sale, submitterName }) {
  const customerName = sale.customer_name || 'Customer';
  const refNo        = sale.reference_no  || sale.id.slice(0, 8).toUpperCase();
  const companyId    = sale.company_id;
  const ctx          = await resolveSaleContext(sale);
  const attribution  = saleAttribution(ctx);
  const detail       = saleDetailSuffix(sale);

  // company_admin rides along with compliance on the SAME call rather than
  // getting a send of its own. Both groups are being told the identical fact
  // ("this sale is waiting"), and this call already carries a dedupBase, so one
  // submit is one row per recipient however many levels resolve into the list —
  // including someone who holds both roles.
  //
  // Deliberately not a new module-level role constant: MANAGER_LEVELS is far
  // too wide here (it would page fronter managers about a closer's paperwork)
  // and FLOOR_MANAGER_LEVELS excludes compliance, who are the primary
  // audience. This event's audience is exactly these two levels.
  const reviewerIds = await withSuperadmins(
    'sale_pending_review',
    [...await complianceIds(), ...await getUserIdsByLevel(companyId, ['company_admin'])],
  );
  await notifyUsers(reviewerIds, {
    companyId,
    type:      'sale_pending_review',
    title:     `Sale awaiting review — ${customerName}`,
    // e.g. "Junaid Saeed made a sale for The Mejor Communications (fronter:
    // Onyx). Customer: William Rynarson · Plan: Express · $129.00/mo · Ref: 000003YT"
    message:   `${submitterName} made a sale${attribution}. Customer: ${customerName}${detail} · Ref: ${refNo}`,
    // `open: 'drawer'` is an INTENT, not a destination. Every other sale
    // notification still resolves to "switch to the sales tab and ring the
    // row"; this one says "put the record itself on screen", because a review
    // request is actionable and the recipient is usually on a phone where the
    // row is a sliver. Opt-in per event so nothing else changes behaviour, and
    // absent on every notification written before today — those keep the ring.
    data: {
      sale_id: sale.id, reference_no: refNo, customer_name: customerName,
      company_name: ctx.companyName, fronter_name: ctx.fronterName, open: 'drawer',
    },
    dedupBase: `sale_pending_${sale.id}`,
  });
}

async function onSaleApproved({ sale, reviewerName }) {
  const customerName  = sale.customer_name || 'Customer';
  const refNo         = sale.reference_no  || sale.id.slice(0, 8).toUpperCase();
  const companyId     = sale.company_id;
  const hour          = hourBlock();
  const disposition   = sale.closer_disposition;
  const dispoSuffix   = disposition ? ` · Disposition: ${disposition}` : '';
  const dispoData     = disposition ? { closer_disposition: disposition } : {};
  const ctx           = await resolveSaleContext(sale);
  const attribution   = saleAttribution(ctx);
  const detail        = saleDetailSuffix(sale);

  const closerId = sale.closer_id || sale.submitted_by;
  if (closerId) {
    await createNotification({
      userId: closerId, companyId,
      type:     'sale_approved',
      title:    'Sale approved by compliance!',
      message:  `${customerName} (Ref: ${refNo}) was approved by ${reviewerName}.`,
      data:     { sale_id: sale.id, reference_no: refNo, customer_name: customerName, ...dispoData },
      dedupKey: `sale_approved_${sale.id}_${closerId}_${hour}`,
    });
    await pushForEvent('sale_approved', closerId, companyId, {
      title: 'Sale approved!',
      body:  `${customerName} (Ref: ${refNo}) was approved by ${reviewerName}.`,
      tag:   'sale_approved',
      data:  { sale_id: sale.id, reference_no: refNo, customer_name: customerName, ...dispoData },
    });
  }

  // Superadmins ride along on the MANAGER notification rather than getting a
  // send of their own: this call already carries a dedupBase, so one approval
  // is one row per superadmin no matter how many recipient groups the event
  // fans out to below.
  // Plus the managers LINKED to this sale (linkedManagerIds): the fronter's
  // managers and team lead, the closer's own company's managers and team lead.
  // The closer and the fronter are left out -- each has a message of their own.
  const ownMessage = new Set([closerId, ctx.fronterId].filter(Boolean));
  const closerMgrIds = (await withSuperadmins(
    'sale_approved',
    [
      ...await getUserIdsByLevel(companyId, ['closer_manager', 'operations_manager', 'company_admin']),
      ...await linkedManagerIds(sale, ctx),
    ],
  )).filter(id => !ownMessage.has(id));
  await notifyUsers(closerMgrIds, {
    companyId,
    type:      'sale_approved',
    title:     `Sale confirmed — ${customerName}`,
    // e.g. "Fahad Butt approved a sale for Wavetech Infomatics (fronter: Daud
    // Rehman). Customer: Ozell Davis · Plan: Express · $115.83/mo · Ref:
    // 0000041P. Status: CLOSED WON."
    message:   `${reviewerName} approved a sale${attribution}. Customer: ${customerName}${detail} · Ref: ${refNo}. Status: CLOSED WON.${dispoSuffix}`,
    data: {
      sale_id: sale.id, reference_no: refNo, customer_name: customerName,
      company_name: ctx.companyName, fronter_name: ctx.fronterName, ...dispoData,
    },
    dedupBase: `sale_approved_mgr_${sale.id}`,
  });

  const fronterUserId    = ctx.fronterId;
  const fronterCompanyId = ctx.fronterCompanyId;

  if (fronterUserId) {
    await createNotification({
      userId: fronterUserId, companyId: fronterCompanyId || companyId,
      type:     'sale_approved',
      title:    'Your lead was confirmed as a sale!',
      message:  `${customerName} (Ref: ${refNo}) was approved by compliance — CLOSED WON.${dispoSuffix}`,
      data:     { sale_id: sale.id, reference_no: refNo, customer_name: customerName, ...dispoData },
      dedupKey: `sale_approved_${sale.id}_${fronterUserId}_${hour}`,
    });
    // The fronter's company, not the closer's — a role narrowing has to be
    // resolved against the company the recipient actually holds a role in.
    await pushForEvent('sale_approved', fronterUserId, fronterCompanyId || companyId, {
      title: 'Lead confirmed!',
      body:  `${customerName} (Ref: ${refNo}) closed won${dispoSuffix}`,
      tag:   'sale_approved',
      data:  { sale_id: sale.id, reference_no: refNo, customer_name: customerName, ...dispoData },
    });
  }

  if (fronterCompanyId && fronterCompanyId !== companyId) {
    // Anyone the manager message above already reached is not told twice.
    const told = new Set([...closerMgrIds, ...ownMessage]);
    const fmgrIds = (await getUserIdsByLevel(fronterCompanyId, FLOOR_MANAGER_LEVELS)).filter(id => !told.has(id));
    await notifyUsers(fmgrIds, {
      companyId: fronterCompanyId,
      type:      'sale_approved',
      title:     `Transfer confirmed as sale — ${customerName}`,
      message:   `${customerName} (Ref: ${refNo}) was approved by compliance — CLOSED WON.${dispoSuffix}`,
      data:      { sale_id: sale.id, reference_no: refNo, customer_name: customerName, ...dispoData },
      dedupBase: `sale_approved_fmgr_${sale.id}`,
    });
  }
}

async function onSaleReturned({ sale, reviewerName, note }) {
  const customerName = sale.customer_name || 'Customer';
  const refNo        = sale.reference_no  || sale.id.slice(0, 8).toUpperCase();
  const companyId    = sale.company_id;
  const ctx          = await resolveSaleContext(sale);
  const attribution  = saleAttribution(ctx);

  const closerId = sale.closer_id || sale.submitted_by;
  if (closerId) {
    await createNotification({
      userId: closerId, companyId,
      type:     'sale_needs_revision',
      title:    'Sale returned — changes required',
      message:  `${reviewerName} returned ${customerName} (Ref: ${refNo}). Note: ${note}`,
      data:     { sale_id: sale.id, reference_no: refNo, customer_name: customerName, note },
      dedupKey: `sale_returned_${sale.id}_${closerId}_${hourBlock()}`,
    });
    await pushForEvent('sale_needs_revision', closerId, companyId, {
      title: 'Sale needs revision',
      body:  `${customerName} (Ref: ${refNo}) — ${note}`,
      tag:   'sale_needs_revision',
      data:  { sale_id: sale.id, reference_no: refNo, customer_name: customerName, note },
    });
  }

  const managerIds = await withSuperadmins(
    'sale_needs_revision',
    await getUserIdsByLevel(companyId, ['closer_manager', 'operations_manager']),
  );
  await notifyUsers(managerIds, {
    companyId,
    type:    'sale_needs_revision',
    title:   `Sale returned for revision — ${customerName}`,
    message: `${reviewerName} returned ${customerName}${attribution} (Ref: ${refNo}) to closer. Note: ${note}`,
    data:    { sale_id: sale.id, reference_no: refNo, note, company_name: ctx.companyName, fronter_name: ctx.fronterName },
  });
}

// The managers LINKED to one sale, whichever company files it: the fronter's
// company's floor managers, the closer's own company's managers (a sale is
// filed under the FRONTER company, so the closer's managers are not in
// sale.company_id), and the team leads of the fronter and the closer (a lead
// is teams.lead_user_id, not a role). Every lookup fails to an empty list.
async function linkedManagerIds(sale, ctx) {
  const safe = async (fn) => { try { return (await fn()) || []; } catch { return []; } };
  const closerId = sale.closer_id || null;
  const people = [ctx.fronterId, closerId].filter(Boolean);
  const [fronterMgrs, closerMgrs, leads] = await Promise.all([
    safe(() => getUserIdsByLevel(ctx.fronterCompanyId || sale.company_id, FLOOR_MANAGER_LEVELS)),
    safe(async () => {
      if (!closerId) return [];
      const { data } = await supabaseAdmin.from('user_company_roles')
        .select('company_id').eq('user_id', closerId).eq('is_active', true);
      const cids = [...new Set((data || []).map(r => r.company_id).filter(Boolean))];
      const lists = await Promise.all(cids.map(c => getUserIdsByLevel(c, ['closer_manager', 'operations_manager', 'company_admin'])));
      return lists.flat();
    }),
    safe(async () => {
      if (!people.length) return [];
      const { data } = await supabaseAdmin.from('team_members')
        .select('teams(lead_user_id, is_active)').in('user_id', people);
      return (data || []).map(m => m.teams).filter(t => t && t.is_active !== false).map(t => t.lead_user_id);
    }),
  ]);
  return [...new Set([...fronterMgrs, ...closerMgrs, ...leads].filter(Boolean))];
}

// Everyone who must hear that a sale's STATUS changed (a cancellation above
// all), whoever changed it: every compliance manager, every superadmin, the
// support desk (agents holding the sale's client + the support managers) and
// the sale's own closer and fronter. Each lookup fails to an empty list -- a
// notification must never break the update that caused it.
async function statusChangeAudience(sale, ctx) {
  const safe = async (fn) => { try { return (await fn()) || []; } catch { return []; } };
  const [linked, compliance, supers, agents, supportMgrs] = await Promise.all([
    linkedManagerIds(sale, ctx),
    complianceIds(),
    safe(() => superadminIds()),
    safe(async () => {
      if (!sale.client_name) return [];
      const { data: holders } = await supabaseAdmin.from('support_agent_clients')
        .select('user_id').eq('client_name', sale.client_name);
      const ids = [...new Set((holders || []).map(r => r.user_id))];
      if (!ids.length) return [];
      const { data } = await supabaseAdmin.from('user_company_roles')
        .select('user_id, custom_roles!inner(level)')
        .eq('custom_roles.level', 'support_agent').eq('is_active', true).in('user_id', ids);
      return (data || []).map(r => r.user_id);
    }),
    safe(async () => {
      const { data } = await supabaseAdmin.from('module_designations').select('user_id').eq('module', 'support');
      return (data || []).map(r => r.user_id);
    }),
  ]);
  return [...linked, ...compliance, ...supers, ...agents, ...supportMgrs, sale.closer_id, ctx.fronterId].filter(Boolean);
}

const STATUS_WORD = {
  cancelled: 'cancelled', compliance_cancelled: 'cancelled by compliance', closed_won: 'made active',
  closed_lost: 'closed as lost', chargeback: 'marked chargeback', dispute: 'marked dispute',
};

async function onComplianceUpdate({ sale, editorName, reason, actorId = null, actorDept = 'Compliance', fromStatus = null }) {
  const customerName = sale.customer_name || 'Customer';
  const refNo        = sale.reference_no  || sale.id.slice(0, 8).toUpperCase();
  const ctx          = await resolveSaleContext(sale);
  const attribution  = saleAttribution(ctx);
  const statusChanged = !!fromStatus && fromStatus !== sale.status;

  // The company's managers always hear of a compliance edit. A STATUS change
  // goes wider (see statusChangeAudience) -- ONE row per person either way, and
  // never one to the person who made the change.
  const managerIds = await getUserIdsByLevel(sale.company_id, MANAGER_LEVELS);
  const wider      = statusChanged ? await statusChangeAudience(sale, ctx) : [];
  const ids        = [...new Set([...managerIds, ...wider])].filter(id => id && id !== actorId);
  const word       = STATUS_WORD[sale.status] || `set to ${sale.status}`;
  const policyNo   = sale.policy_number ? ` · Policy: ${sale.policy_number}` : '';

  await notifyUsers(ids, {
    companyId: sale.company_id,
    type:    'compliance_updated',
    title:   statusChanged ? `Policy ${word} — ${customerName}` : `Compliance update — ${sale.status?.toUpperCase()}`,
    message: statusChanged
      ? `${editorName} (${actorDept}) ${word === 'cancelled' ? 'cancelled' : 'changed'} ${customerName}${attribution} (Ref: ${refNo}${policyNo}). Status: ${fromStatus} → ${sale.status}. Reason: ${reason}`
      : `${editorName} updated ${customerName}${attribution} (Ref: ${refNo}) for compliance. Reason: ${reason}`,
    data:    { sale_id: sale.id, reference_no: refNo, status: sale.status, from_status: fromStatus, reason, client_name: sale.client_name || null, company_name: ctx.companyName, fronter_name: ctx.fronterName },
  });
}

async function onDispositionSubmitted({ action, transfer, config, submitterId, submitterCompanyId }) {
  const fd           = transfer.form_data || {};
  const customerName = fd.customer_name
    || (fd.FirstName ? `${fd.FirstName} ${fd.LastName || ''}`.trim() : null)
    || 'Customer';

  const { data: profile } = await supabaseAdmin
    .from('user_profiles').select('first_name, last_name').eq('user_id', submitterId).single();
  const submitterName = profile
    ? `${profile.first_name || ''} ${profile.last_name || ''}`.trim() || 'Closer'
    : 'Closer';

  const noteStr = action.note ? ` — Note: ${action.note}` : '';

  // Notify roles within closer's company
  if (config.notify_roles?.length > 0) {
    const roleIds = await getUserIdsByLevel(submitterCompanyId, config.notify_roles);
    const filtered = roleIds.filter(id => id !== submitterId);
    if (filtered.length > 0) {
      await notifyUsers(filtered, {
        companyId: submitterCompanyId,
        type:      'disposition_submitted',
        title:     `${config.name} — ${customerName}`,
        message:   `${submitterName} marked ${customerName} as "${config.name}".${noteStr}`,
        data:      { transfer_id: transfer.id, action_id: action.id, disposition: config.name, color: config.color },
        dedupBase: `disposition_${action.id}`,
      });
    }
  }

  const fronterCompanyId = transfer.company_id;
  const fronterUserId    = transfer.created_by;

  if (config.notify_fronter && fronterUserId && fronterUserId !== submitterId) {
    await createNotification({
      userId: fronterUserId, companyId: fronterCompanyId,
      type:     'disposition_submitted',
      title:    `${config.name} — ${customerName}`,
      message:  `${submitterName} marked your lead ${customerName} as "${config.name}".${noteStr}`,
      data:     { transfer_id: transfer.id, action_id: action.id, disposition: config.name, color: config.color },
      dedupKey: `disposition_${action.id}_${fronterUserId}_${hourBlock()}`,
    });
    await pushForEvent('disposition_submitted', fronterUserId, fronterCompanyId, {
      title: `Lead outcome: ${config.name}`,
      body:  `${submitterName} marked your lead ${customerName} as "${config.name}".${noteStr}`,
      tag:   'disposition_submitted',
      data:  { transfer_id: transfer.id, action_id: action.id, customer_name: customerName, disposition: config.name },
    });
  }

  if (config.notify_fronter_manager && fronterCompanyId) {
    const mgrIds     = await getUserIdsByLevel(fronterCompanyId, ['manager', 'fronter_manager', 'operations_manager', 'company_admin']);
    const toNotify   = mgrIds.filter(id => id !== submitterId && id !== fronterUserId);
    if (toNotify.length > 0) {
      await notifyUsers(toNotify, {
        companyId: fronterCompanyId,
        type:      'disposition_submitted',
        title:     `${config.name} — ${customerName}`,
        message:   `${submitterName} marked ${customerName} as "${config.name}".${noteStr}`,
        data:      { transfer_id: transfer.id, action_id: action.id, disposition: config.name, color: config.color },
        dedupBase: `disposition_fmgr_${action.id}`,
      });
    }
  }
}

// Fronter-side managers (NOT compliance) — they own duplicate-handling visibility.
const FRONTER_MGR_LEVELS = ['company_admin', 'operations_manager', 'fronter_manager', 'manager'];

/**
 * Manager-dashboard alert when a fronter hits the duplicate-transfer rules.
 * Grouped per manager + fronter + day + kind via dedup_key (ignoreDuplicates),
 * so a fronter spamming the same case in a day yields one alert. Scoped to the
 * fronter's own company (managers never see other companies). Fire-and-forget.
 *   kind: 'refresh' (Case A) | 'reengage' (Case B) | 'sale_overlap'
 */
async function onFronterDuplicateEvent({ kind, companyId, fronterId, phone, priorTransferId }) {
  try {
    if (!companyId || !fronterId) return;

    // Fronter display name
    const { data: fp } = await supabaseAdmin
      .from('user_profiles').select('first_name, last_name').eq('user_id', fronterId).maybeSingle();
    const fronterName = `${fp?.first_name || ''} ${fp?.last_name || ''}`.trim() || 'A fronter';

    // Prior transfer context (closer + disposition) for the re-engage/sale messages
    let priorBits = '';
    if (priorTransferId && kind !== 'refresh') {
      const { data: pt } = await supabaseAdmin
        .from('transfers').select('created_at, assigned_closer_id').eq('id', priorTransferId).maybeSingle();
      let closer = 'not yet assigned';
      if (pt?.assigned_closer_id) {
        const { data: cp } = await supabaseAdmin
          .from('user_profiles').select('first_name, last_name').eq('user_id', pt.assigned_closer_id).maybeSingle();
        closer = `${cp?.first_name || ''} ${cp?.last_name || ''}`.trim() || 'a closer';
      }
      const { data: disp } = await supabaseAdmin
        .from('disposition_actions').select('disposition_name').eq('transfer_id', priorTransferId)
        .order('created_at', { ascending: false }).limit(1);
      const disposition = disp?.[0]?.disposition_name || 'no disposition';
      const dateStr = pt?.created_at ? new Date(pt.created_at).toLocaleDateString() : 'an earlier date';
      priorBits = ` (previously: ${dateStr}, ${closer}, ${disposition})`;
    }

    const COPY = {
      refresh:      { type: 'transfer_refresh',  title: 'Transfer refreshed',          message: `${fronterName} refreshed an existing transfer for ${phone}.` },
      reengage:     { type: 'transfer_reengaged', title: 'Old lead re-engaged',         message: `${fronterName} created a new transfer for ${phone}, last contacted over 30 days ago${priorBits}.` },
      sale_overlap: { type: 'transfer_sale_overlap', title: 'New transfer despite a sale', message: `${fronterName} created a new transfer for ${phone} though a completed sale already exists${priorBits}.` },
    }[kind];
    if (!COPY) return;

    const managerIds = await getUserIdsByLevel(companyId, FRONTER_MGR_LEVELS);
    const candidates = managerIds.filter(id => id !== fronterId);
    if (!candidates.length) return;

    // This path writes its own rows (the dedup key is per manager/fronter/DAY,
    // not per hour, so it can't go through notifyUsers) — but it still has to
    // pass the same gate. In-app only, deliberately: these have never pushed,
    // and the matrix is a description of today's behaviour, not a licence to
    // make the floor noisier.
    const { inappIds: targets } = await resolveDelivery(COPY.type, candidates, companyId);
    if (!targets.length) return;

    const day = new Date().toISOString().slice(0, 10);
    const rows = targets.map(uid => ({
      user_id: uid, company_id: companyId, type: COPY.type, title: COPY.title, message: COPY.message,
      // priorTransferId is what this alert is actually ABOUT, so carrying it as
      // transfer_id is what lets a manager tap through to the record instead of
      // landing on an unfiltered transfers tab. `refresh` has no prior id, and
      // resolves to the tab by type alone — which is the right outcome for an
      // alert about a phone rather than about one row.
      data: { phone, kind, fronter_id: fronterId, ...(priorTransferId ? { transfer_id: priorTransferId } : {}) },
      is_read: false,
      dedup_key: `dup_${kind}_${fronterId}_${day}_${uid}`,   // one per manager/fronter/day/kind
    }));
    await insertDeduped(rows);
  } catch (err) {
    logger.warn('NOTIF', `Duplicate-event alert failed: ${err.message}`);
  }
}

// ─── resell event ────────────────────────────────────────────────────────────
// Fires when a closer creates a resell sale on an existing lead. Honors the
// notifications.resell_notify_fronter config:
//   'never'    → no fronter-side ping (default, preserves privacy)
//   'manager'  → fronter manager only
//   'everyone' → original fronter + their manager
// Compliance ping is separately gated by notifications.resell_notify_compliance.
async function onResellCreated({ newSale, oldSale, closerName, intent }) {
  const companyId  = newSale.company_id;
  const customer   = newSale.customer_name || 'Customer';
  const policy = newSale.reference_no || '';

  const mode = await getConfig(companyId, 'notifications.resell_notify_fronter', 'never');

  if (mode === 'everyone' && oldSale.fronter_id) {
    await createNotification({
      userId: oldSale.fronter_id, companyId,
      type:    'resell_created',
      title:   'Customer resold',
      message: `${closerName} resold ${customer} (#${policy}). Intent: ${intent}.`,
      data:    { sale_id: newSale.id, original_sale_id: oldSale.id, intent },
    });
    await pushForEvent('resell_created', oldSale.fronter_id, companyId, {
      title: 'Customer resold',
      body:  `${closerName} resold ${customer}${policy ? ` (#${policy})` : ''}. Intent: ${intent}.`,
      tag:   'resell_created',
      data:  { sale_id: newSale.id, original_sale_id: oldSale.id, customer_name: customer, reference_no: policy || null, intent },
    });
  }

  if (mode === 'manager' || mode === 'everyone') {
    const mgrIds = await getUserIdsByLevel(companyId, ['fronter_manager', 'manager', 'operations_manager']);
    await notifyUsers(mgrIds, {
      companyId,
      type:    'resell_created',
      title:   'Resell on lead',
      message: `${closerName} resold ${customer} (intent: ${intent}).`,
      data:    { sale_id: newSale.id, original_sale_id: oldSale.id, intent },
    });
  }

  // Compliance ping — adds the new pending_review sale to their queue.
  if (await shouldNotify(companyId, 'resell_notify_compliance', true)) {
    const compIds = await complianceIds();
    await notifyUsers(compIds, {
      companyId,
      type:    'resell_created',
      title:   'New resell in review',
      message: `${closerName} resold ${customer} — new pending review.`,
      data:    { sale_id: newSale.id, original_sale_id: oldSale.id, intent },
    });
  }
}

// ── quota milestone earned (mig 218) ────────────────────────────────────────
// Fired when a quota's live actual crosses one of its ladder thresholds.
//
// FOUR independent gates decide who actually hears about it, and every one can
// only ever REMOVE a recipient:
//   1. the milestone's own notify_earner / notify_lead / notify_managers
//   2. the per-company kill switch  notifications.quota_milestone
//   3. the global PWA event matrix  (routes/pwa.js → resolveDelivery)
//   4. per-user overrides + quiet hours (also inside resolveDelivery)
// Superadmins are added only when they have opted into this event type, via the
// same withSuperadmins() the sale events use.
//
// The dedup key is PERMANENT per (milestone, audience). Milestones are scored
// live, so a cancelled sale can drop someone back under a threshold and a later
// sale can push them over it again — without this key that would congratulate
// them twice for one prize.
async function onQuotaMilestoneEarned({ quota, milestone, earnerId, leadId, companyId, actual, earnerName }) {
  if (!milestone || !quota) return;
  if (!(await shouldNotify(companyId, 'quota_milestone'))) return;

  const metric  = quota.metric_label || quota.metric || 'target';
  const prize   = milestone.reward_description
    || (milestone.reward_amount != null ? `$${milestone.reward_amount}` : null);
  const name    = milestone.label || `${milestone.at} ${metric}`;
  const reached = `${actual} / ${milestone.at}`;

  const data = {
    quota_id: quota.id, milestone_id: milestone.id, team_id: quota.team_id,
    metric: quota.metric, threshold: milestone.at, reward: prize,
  };

  // 1. the person who earned it
  if (milestone.notify_earner && earnerId) {
    await notifyUsers([earnerId], {
      companyId, type: 'quota_milestone',
      title:   `Milestone reached — ${name}`,
      message: prize
        ? `You hit ${reached} ${metric}. Your reward: ${prize}.`
        : `You hit ${reached} ${metric}.`,
      data, dedupBase: `quota_ms_${milestone.id}_earner`, dedupPermanent: true,
    });
  }

  // 2. the lead who has to hand the reward over (never twice if they ARE the earner)
  if (milestone.notify_lead && leadId && leadId !== earnerId) {
    await notifyUsers([leadId], {
      companyId, type: 'quota_milestone',
      title:   `${earnerName || 'A member'} reached ${name}`,
      message: prize
        ? `${earnerName || 'A member'} hit ${reached} ${metric} and earned ${prize}.`
        : `${earnerName || 'A member'} hit ${reached} ${metric}.`,
      data, dedupBase: `quota_ms_${milestone.id}_lead`, dedupPermanent: true,
    });
  }

  // 3. management — off by default, because on a large floor this fires once
  //    per member per milestone and would drown the bell.
  if (milestone.notify_managers) {
    const ids = await withSuperadmins(
      'quota_milestone',
      await getUserIdsByLevel(companyId, ['company_admin', 'operations_manager']),
    );
    const others = ids.filter(id => id !== earnerId && id !== leadId);
    if (others.length) {
      await notifyUsers(others, {
        companyId, type: 'quota_milestone',
        title:   `Milestone earned — ${name}`,
        message: `${earnerName || 'A member'} hit ${reached} ${metric}${prize ? ` (${prize})` : ''}.`,
        data, dedupBase: `quota_ms_${milestone.id}_mgr`, dedupPermanent: true,
      });
    }
  }
}

module.exports = {
  onQuotaMilestoneEarned,
  onTransferCreated,
  onFronterDuplicateEvent,
  onTransferRejected,
  onResellCreated,
  onTransferEdited,
  onSaleSubmittedForReview,
  onSaleApproved,
  onSaleReturned,
  onComplianceUpdate,
  onDispositionSubmitted,
  notifyManagers,
  notifyFloorManagers,
  notifyUsers,
  getUserIdsByLevel,
  complianceIds,
  createNotification,
};
