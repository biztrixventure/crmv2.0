// ============================================================================
// utils/scheduler.js — background jobs (in-process cron).
//
// Runs in the single Express process (same model as callbackScheduler):
//   • refresh the v_customer_segments materialized view (so the Customer
//     Profiles browser reads pre-aggregated, indexed rows — fast)
//   • sweep expired in-process cache entries (memory hygiene)
//
// Every job is wrapped in try/catch so a failure can never crash the process or
// stop the other jobs. started once from server.js via startBackgroundJobs().
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const cache = require('./cache');
const logger = require('./logger');
const { runPaymentReminderScan } = require('./paymentReminders');
const { runQaMaterialization } = require('./qaMaterializer');
const { sweepMilestones } = require('./quotaMilestoneWatcher');
const { sweepSpiffTargets } = require('./spiffNotifier');
const { pollPendingRecordings } = require('./qa2RecordingPoller');
const { runQa2AutoAssign, purgeStaleQa2Assignments, purgeParkedQa2Calls, parkDuplicateStarvedCalls, tidyUnclassified } = require('./qa2AutoAssign');
const { runCrmDayForAllCompanies } = require('./qa2CrmDay');
const { pushSalesToHrms, hrmsConfig } = require('./hrmsSync');
const { pushMetricsToHrms, hrmsMetricsConfig } = require('./hrmsMetrics');
const { pullPeopleFromHrms, hrmsPeopleConfig } = require('./hrmsPeople');
const { runWebhookDispatch, webhookInterval } = require('./webhookDispatcher');
const { runBatchExpiry } = require('./batchExpiry');
const ipAccess = require('./ipAccess');
const lookupHistory = require('./customerLookupHistory');
const attachments = require('./attachments');
const { runSupportFollowUpReminders, runFirstMonthlyDigest } = require('./supportReminders');

const REFRESH_SEGMENTS_MS = 10 * 60 * 1000;     // every 10 min
const CACHE_SWEEP_MS      = 5  * 60 * 1000;      // every 5 min
const INITIAL_REFRESH_MS  = 60 * 1000;          // one refresh ~1 min after boot
const PAYMENT_SCAN_MS     = 3 * 60 * 60 * 1000; // monthly-payment scan every 3h
const PAYMENT_SCAN_INIT   = 90 * 1000;          // first scan ~90s after boot
const MILESTONE_SWEEP_MS   = 10 * 60 * 1000;    // quota milestone ladder, every 10 min
const MILESTONE_SWEEP_INIT = 2 * 60 * 1000;     // first sweep ~2 min after boot
// QA worklist materialization. Hourly: TRA coverage should track new transfers
// within ~an hour (review work, not real-time), and RCM only acts once per
// completed period (frozen guard makes the extra ticks cheap no-ops). Raise to
// daily if hourly proves too eager. First run ~2 min after boot.
const QA_MATERIALIZE_MS   = 60 * 60 * 1000;
const QA_MATERIALIZE_INIT = 2 * 60 * 1000;
// QA v2 recording attachment poller (build brief 7.2). 60s — recordings land
// on the dialer ~60-90s after hangup, and this is what makes same-day
// scoring possible (v1's equivalent only ran hourly).
const QA2_REC_POLL_MS   = 60 * 1000;
const QA2_REC_POLL_INIT = 30 * 1000;
// TRA vendor-code backfill (mig 281). fn_qa2_materialize_transfer stamps a
// TRA row's vendor_code only once, at transfer-creation time — the dialer
// often reports it onto the transfer LATER, and without this the row is
// stuck on the weak agent+day fallback instead of an exact lead-id lookup.
// 5 min: matches how often a transfer's vendor code actually changes.
const QA2_TRA_VENDOR_MS   = 5 * 60 * 1000;
const QA2_TRA_VENDOR_INIT = 45 * 1000;
// QA v2 sampling-rule pool fill (build brief Phase 8). 5 min — frequent
// enough that a newly-classified call reaches the pool same-shift, cheap
// enough not to matter at ~80 calls/day scale.
const QA2_AUTOASSIGN_MS   = 5 * 60 * 1000;
const QA2_AUTOASSIGN_INIT = 90 * 1000;
// QA v2 retention purge — matches v1's mig 177 cadence (hourly) exactly.
const QA2_RETENTION_MS   = 60 * 60 * 1000;
// Bogus "complete the transfer" cards (mig 270). Every 10 min: fast enough that
// a fronter does not stare at a card for an hour, cheap enough to ignore.
const PENDING_SWEEP_MS   = 10 * 60 * 1000;
const PENDING_SWEEP_INIT = 45 * 1000;
const QA2_RETENTION_INIT = 3 * 60 * 1000;
// QA v2 day-1 CRM population (qa2CrmDay.js). No wall-clock cron in this
// scheduler — everything runs on a fixed interval since boot — so this ticks
// every 2h; populateCrmDay's own dedup makes a repeat call for the same day a
// fast no-op, which is what gives "runs once a day" behavior without needing
// real cron. First run 4 min after boot.
const QA2_CRMDAY_MS   = 2 * 60 * 60 * 1000;
const QA2_CRMDAY_INIT = 4 * 60 * 1000;
// Lent numbers going home (mig 322). 5 minutes is the resolution a floor
// deadline actually needs — "you have these until 6pm" is not a promise about
// 6:00:00 — and the sweep is a single indexed scan that finds nothing on almost
// every tick. First run 2 min after boot so a deadline that passed while the
// process was down is honoured promptly.
const BATCH_EXPIRY_MS   = 5 * 60 * 1000;
const BATCH_EXPIRY_INIT = 2 * 60 * 1000;
// IP access control (mig 319). The switch is held in memory for the request
// path; re-reading it every minute is what lets the break-glass CLI (or a SQL
// edit) turn it off without a restart. One tiny indexed read per minute.
const IP_SWITCH_MS     = 60 * 1000;
// Access-log pruning (security.ip_restriction.log_retention_days, default 90).
const IP_LOG_PRUNE_MS   = 6 * 60 * 60 * 1000;

// Chat + email attachment expiry. Hourly, first run 7 min after boot so it
// never competes with the heavier start-up jobs.
const ATTACH_PURGE_MS   = 60 * 60 * 1000;
const ATTACH_PURGE_INIT = 7 * 60 * 1000;
const IP_LOG_PRUNE_INIT = 10 * 60 * 1000;
// Connected-dialer webhook log (mig 320) — raw payloads, so a short retention.
const DIALER_EVENT_DAYS       = 14;
const DIALER_EVENT_PRUNE_MS   = 6 * 60 * 60 * 1000;
const DIALER_EVENT_PRUNE_INIT = 12 * 60 * 1000;
// Customer Lookup history (mig 337). Two clocks: the saved RESULT is only
// worth keeping while somebody might re-open it, while the record of who
// searched what is worth keeping far longer.
const LOOKUP_HISTORY_RESULT_DAYS = 30;
const LOOKUP_HISTORY_DAYS        = 180;
const LOOKUP_HISTORY_PRUNE_MS    = 12 * 60 * 60 * 1000;
const LOOKUP_HISTORY_PRUNE_INIT  = 15 * 60 * 1000;

let _timers = [];

async function refreshCustomerSegments() {
  try {
    const { error } = await supabaseAdmin.rpc('refresh_customer_segments');
    if (error) {
      // Function/matview not present yet (migration 137 not applied) is fine —
      // the browse endpoint falls back to the live search. Log softly.
      logger.warn('JOBS', `customer-segments refresh skipped: ${error.message}`);
    } else {
      logger.debug('JOBS', 'customer-segments matview refreshed');
    }
  } catch (e) {
    logger.warn('JOBS', `customer-segments refresh error: ${e.message}`);
  }
}

function startBackgroundJobs() {
  // Initial refresh shortly after boot (catches data written since the last
  // refresh / since the migration populated it), then on a fixed cadence.
  _timers.push(setTimeout(refreshCustomerSegments, INITIAL_REFRESH_MS));
  _timers.push(setInterval(refreshCustomerSegments, REFRESH_SEGMENTS_MS));

  _timers.push(setInterval(() => {
    try {
      const purged = cache.sweep();
      if (purged) logger.debug('JOBS', `cache sweep purged ${purged} expired entries`);
    } catch (e) { logger.warn('JOBS', `cache sweep error: ${e.message}`); }
  }, CACHE_SWEEP_MS));

  // Monthly-payment retention scan — upserts follow-ups + fires reminder
  // notifications at the configured offsets. Idempotent (dedupKey), so the 3h
  // cadence is safe. Honors payment_reminder.enabled.
  const scan = () => runPaymentReminderScan().catch(e => logger.warn('JOBS', `payment scan error: ${e.message}`));
  _timers.push(setTimeout(scan, PAYMENT_SCAN_INIT));
  _timers.push(setInterval(scan, PAYMENT_SCAN_MS));

  // Support desk follow-up reminders (mig 357): every minute, so the agent's
  // bell + push land within a minute of the follow-up time they picked. One
  // indexed query when nothing is due.
  const followUps = () => runSupportFollowUpReminders().catch(e => logger.warn('JOBS', `support follow-up error: ${e.message}`));
  _timers.push(setTimeout(followUps, 45 * 1000));
  _timers.push(setInterval(followUps, 60 * 1000));

  // First-monthly digest (mig 359): once a day per support agent, from 9am ET,
  // 'N calls due today'. Checked every 10 minutes; a no-op once sent.
  const fmDigest = () => runFirstMonthlyDigest().catch(e => logger.warn('JOBS', 'first-monthly digest error: ' + e.message));
  _timers.push(setTimeout(fmDigest, 90 * 1000));
  _timers.push(setInterval(fmDigest, 10 * 60 * 1000));

  // QA worklist materialization (TRA full coverage + RCM frozen sampling).
  // No-op unless a company has QA explicitly enabled (mig 171 default is off).
  const qa = () => runQaMaterialization().catch(e => logger.warn('JOBS', `qa materialize error: ${e.message}`));
  _timers.push(setTimeout(qa, QA_MATERIALIZE_INIT));
  _timers.push(setInterval(qa, QA_MATERIALIZE_MS));

  // Quota milestone ladder (mig 218). Milestones are scored live, so this
  // re-detects the same earned milestone every run — the permanent dedup key in
  // onQuotaMilestoneEarned is what makes that a no-op after the first crossing.
  // 10 minutes is the useful resolution: a prize that lands within ten minutes
  // of the sale being approved still feels immediate, and a tighter loop would
  // re-count every live quota for nothing.
  const ms = () => sweepMilestones().catch(e => logger.warn('JOBS', `milestone sweep error: ${e.message}`));
  _timers.push(setTimeout(ms, MILESTONE_SWEEP_INIT));
  _timers.push(setInterval(ms, MILESTONE_SWEEP_MS));

  // SPIFF targets: whoever reached the target of a campaign open right now is
  // told once (permanent dedup key). No open campaign = one select, nothing else.
  const spiff = () => sweepSpiffTargets().catch(e => logger.warn('JOBS', `spiff sweep error: ${e.message}`));
  _timers.push(setTimeout(spiff, MILESTONE_SWEEP_INIT + 30 * 1000));
  _timers.push(setInterval(spiff, MILESTONE_SWEEP_MS));

  // QA v2 recording poller — attaches a found clip to any qa2_call still
  // waiting on one (recording_state='pending'), or gives up after 10 tries.
  const rec2 = () => pollPendingRecordings().catch(e => logger.warn('JOBS', `qa2 recording poll error: ${e.message}`));
  _timers.push(setTimeout(rec2, QA2_REC_POLL_INIT));
  _timers.push(setInterval(rec2, QA2_REC_POLL_MS));

  const traVendor = () => supabaseAdmin.rpc('app_qa2_attach_tra_vendor_codes')
    .then(({ data, error }) => {
      if (error) return logger.warn('JOBS', `qa2 TRA vendor-code backfill: ${error.message}`);
      if (Number(data || 0) > 0) logger.info('JOBS', `qa2 TRA vendor-code backfill attached ${data} row(s)`);
    })
    .catch(e => logger.warn('JOBS', `qa2 TRA vendor-code backfill error: ${e.message}`));
  _timers.push(setTimeout(traVendor, QA2_TRA_VENDOR_INIT));
  _timers.push(setInterval(traVendor, QA2_TRA_VENDOR_MS));

  // Clear confirm cards armed by a NON-transfer disposition. routes/vicidial.js
  // no longer arms them (the xfer_dispos gate runs before the existing-transfer
  // branch), but that only holds once this build is deployed, and the old order
  // keeps producing them until then — 34 reappeared within hours of the one-off
  // cleanup. A trigger cannot catch it: the buggy path clears vicidial_dispo in
  // the same write that sets the flag, so nothing at commit time distinguishes a
  // bogus re-arm from a genuine one. It only becomes visible once the dialer's
  // real dispo lands, which is what this sweep waits for. Post-deploy it finds
  // nothing, which is the intended end state.
  const cards = () => supabaseAdmin.rpc('app_clear_bogus_pending_cards')
    .then(({ data, error }) => {
      if (error) return logger.warn('JOBS', `pending-card sweep: ${error.message}`);
      if (Number(data || 0) > 0) logger.info('JOBS', `pending-card sweep cleared ${data} non-transfer confirm card(s)`);
    })
    .catch(e => logger.warn('JOBS', `pending-card sweep error: ${e.message}`));
  _timers.push(setTimeout(cards, PENDING_SWEEP_INIT));
  _timers.push(setInterval(cards, PENDING_SWEEP_MS));

  // QA v2 sampling-driven pool fill + ageing purge (Phase 8). No-op unless a
  // company has active qa2_sampling_rule rows — same "off by default until
  // configured" posture as everything else in this scheduler.
  const auto2 = () => runQa2AutoAssign().catch(e => logger.warn('JOBS', `qa2 auto-assign error: ${e.message}`));
  _timers.push(setTimeout(auto2, QA2_AUTOASSIGN_INIT));
  _timers.push(setInterval(auto2, QA2_AUTOASSIGN_MS));

  const ret2 = () => Promise.all([
    purgeStaleQa2Assignments(),
    purgeParkedQa2Calls(),          // parked (non-reviewable) calls — mig 266
    parkDuplicateStarvedCalls(),    // duplicate rows starving on 'missing' while a sibling holds the clip — mig 296
    tidyUnclassified(),             // transfer-linked fronters → TRA; paired redials parked — mig 305
  ]).catch(e => logger.warn('JOBS', `qa2 retention purge error: ${e.message}`));
  _timers.push(setTimeout(ret2, QA2_RETENTION_INIT));
  _timers.push(setInterval(ret2, QA2_RETENTION_MS));

  // QA v2 day-1 CRM population — pulls yesterday's transfers/sales (per
  // company with a QA v2 manager assigned) straight from the CRM, same as
  // ingest/sweep but reading real records instead of the dialer.
  const crmDay2 = () => runCrmDayForAllCompanies().catch(e => logger.warn('JOBS', `qa2 crm-day error: ${e.message}`));
  _timers.push(setTimeout(crmDay2, QA2_CRMDAY_INIT));
  _timers.push(setInterval(crmDay2, QA2_CRMDAY_MS));


  // Approved sales -> HRMS for agent incentives (utils/hrmsSync.js). Always
  // scheduled, so an HR link added on screen (Connections -> Outgoing links,
  // mig 349) is used at the next run with no restart. Each run reads the
  // links + HRMS_URL/HRMS_API_KEYS; with none it is one small query and stops.
  // HRMS_SYNC_MINUTES=0 turns it off.
  const hrms = hrmsConfig();
  if (hrms.minutes > 0) {
    const pushHrms = () => pushSalesToHrms().catch(e => logger.warn('JOBS', `hrms sales push error: ${e.message}`));
    _timers.push(setTimeout(pushHrms, 3 * 60 * 1000));
    _timers.push(setInterval(pushHrms, hrms.minutes * 60 * 1000));
    logger.info('JOBS', `hrms sales push every ${hrms.minutes}m (server settings: ${hrms.enabled ? hrms.keys.map(k => k.slug).join(', ') : 'none'}; plus Outgoing links)`);
  }

  // HRMS second step (mig 371). Both are OFF until a superadmin switches them
  // on for an HR link (Connections -> Outgoing links): with no such link a run
  // is one small select. The sales push above is a separate job and unchanged.
  //   figures: each agent's transfers / sales / callbacks -> HRMS (utils/hrmsMetrics.js)
  //   people:  roster + leave <- HRMS (utils/hrmsPeople.js)
  // HRMS_METRICS_MINUTES / HRMS_PEOPLE_MINUTES = 0 turns a job off.
  const hrmsFigures = hrmsMetricsConfig();
  if (hrmsFigures.minutes > 0) {
    const pushFigures = () => pushMetricsToHrms().catch(e => logger.warn('JOBS', `hrms figures push error: ${e.message}`));
    _timers.push(setTimeout(pushFigures, 6 * 60 * 1000));
    _timers.push(setInterval(pushFigures, hrmsFigures.minutes * 60 * 1000));
  }
  const hrmsPeople = hrmsPeopleConfig();
  if (hrmsPeople.minutes > 0) {
    const pullPeople = () => pullPeopleFromHrms().catch(e => logger.warn('JOBS', `hrms people pull error: ${e.message}`));
    _timers.push(setTimeout(pullPeople, 4 * 60 * 1000));
    _timers.push(setInterval(pullPeople, hrmsPeople.minutes * 60 * 1000));
  }

  // Connections (mig 348): CRM events out to other apps' webhooks. Each tick
  // checks the tables exist first, so before the migration it warns once and
  // does nothing. WEBHOOK_DISPATCH_SECONDS=0 turns it off.
  const webhookSec = webhookInterval();
  if (webhookSec > 0) {
    const webhooks = () => runWebhookDispatch().catch(e => logger.warn('JOBS', `webhook dispatch error: ${e.message}`));
    _timers.push(setTimeout(webhooks, 40 * 1000));
    _timers.push(setInterval(webhooks, webhookSec * 1000));
  }

  // Numbers lent with a time limit go back to whoever dealt them, and everyone
  // below that holder loses their copy too. Idempotent and a no-op for every
  // assignment without a deadline, which is all of them until someone sets one.
  const batchExpiry = () => runBatchExpiry().catch(e => logger.warn('JOBS', `batch expiry error: ${e.message}`));
  _timers.push(setTimeout(batchExpiry, BATCH_EXPIRY_INIT));
  _timers.push(setInterval(batchExpiry, BATCH_EXPIRY_MS));

  // refreshSettings never throws (it keeps the last known state and warns).
  _timers.push(setInterval(() => { ipAccess.refreshSettings(); }, IP_SWITCH_MS));
  const ipPrune = () => ipAccess.pruneLogs().catch(e => logger.warn('JOBS', `ip access-log prune error: ${e.message}`));
  _timers.push(setTimeout(ipPrune, IP_LOG_PRUNE_INIT));
  _timers.push(setInterval(ipPrune, IP_LOG_PRUNE_MS));

  // Dialer webhook log (mig 320). Raw payloads hold customer names and numbers,
  // so they are kept only long enough to debug a mapping — 14 days — and then
  // dropped. A missing function (migration not applied) warns and is a no-op.
  const dialerEventPrune = async () => {
    try {
      const { error } = await supabaseAdmin.rpc('fn_prune_dialer_events', { p_days: DIALER_EVENT_DAYS });
      if (error) logger.warn('JOBS', `dialer event prune skipped: ${error.message}`);
    } catch (e) { logger.warn('JOBS', `dialer event prune error: ${e.message}`); }
  };
  _timers.push(setTimeout(dialerEventPrune, DIALER_EVENT_PRUNE_INIT));
  _timers.push(setInterval(dialerEventPrune, DIALER_EVENT_PRUNE_MS));

  // Customer Lookup history (mig 337). The row survives; the saved payload is
  // dropped first, because that is the part that holds a page of names and
  // addresses. A missing function (migration not applied) warns and no-ops.
  const lookupHistoryPrune = async () => {
    try {
      const r = await lookupHistory.prune({ resultDays: LOOKUP_HISTORY_RESULT_DAYS, historyDays: LOOKUP_HISTORY_DAYS });
      if (r && (r.stripped || r.deleted || r.filled)) {
        // `filled` is the search haystack (mig 338) being given to rows written
        // without one — a row missing it cannot be found by the search box.
        logger.info('JOBS', `lookup history: ${r.filled} made searchable, ${r.stripped} results dropped, ${r.deleted} rows removed`);
      }
    } catch (e) { logger.warn('JOBS', `lookup history prune error: ${e.message}`); }
  };
  _timers.push(setTimeout(lookupHistoryPrune, LOOKUP_HISTORY_PRUNE_INIT));
  _timers.push(setInterval(lookupHistoryPrune, LOOKUP_HISTORY_PRUNE_MS));

  // Chat + email attachments past their retention (default 24h, superadmin
  // setting). Hourly rather than daily so "gone after a day" is true within an
  // hour, and bounded per run so a long-disabled retention being switched back
  // on cannot turn into one enormous delete across two buckets.
  const attachmentPurge = async () => {
    try {
      const r = await attachments.purgeExpired();
      if (r && r.removed) logger.info('JOBS', `attachments: expired ${r.removed} file(s)`);
    } catch (e) { logger.warn('JOBS', `attachment purge error: ${e.message}`); }
  };
  _timers.push(setTimeout(attachmentPurge, ATTACH_PURGE_INIT));
  _timers.push(setInterval(attachmentPurge, ATTACH_PURGE_MS));

  logger.info('JOBS', `background jobs started — segments refresh ${REFRESH_SEGMENTS_MS / 60000}m, cache sweep ${CACHE_SWEEP_MS / 60000}m, payment scan ${PAYMENT_SCAN_MS / 3600000}h, qa materialize ${QA_MATERIALIZE_MS / 60000}m, milestone sweep ${MILESTONE_SWEEP_MS / 60000}m, qa2 recording poll ${QA2_REC_POLL_MS / 1000}s, qa2 TRA vendor-code backfill ${QA2_TRA_VENDOR_MS / 60000}m, qa2 auto-assign ${QA2_AUTOASSIGN_MS / 60000}m, qa2 retention ${QA2_RETENTION_MS / 3600000}h, qa2 crm-day ${QA2_CRMDAY_MS / 3600000}h, batch expiry ${BATCH_EXPIRY_MS / 60000}m, ip switch ${IP_SWITCH_MS / 1000}s, ip log prune ${IP_LOG_PRUNE_MS / 3600000}h, attachment purge ${ATTACH_PURGE_MS / 3600000}h`);
}

function stopBackgroundJobs() {
  _timers.forEach(t => { clearInterval(t); clearTimeout(t); });
  _timers = [];
}

module.exports = { startBackgroundJobs, stopBackgroundJobs, refreshCustomerSegments, runQaMaterialization };
