/*
 * Closer credit from the dialer's own call log (mig 384).
 *
 * A transfer gets its closer from the disposition webhook, and only when the
 * webhook arrives and carries a dialer id the CRM knows. The dialer's database
 * has the fact itself: vicidial_closer_log holds every call a closer took --
 * customer number, agent, time, length. This reads it (READ ONLY, through
 * utils/dialerDb.js) and fills the closer on transfers that have none.
 *
 * It never replaces a closer, never touches a sale, and records every row it
 * fills in transfers_closer_recovery_382 (source 'closer_log') with the call it
 * was matched on. The webhook path is unchanged; this is the net under it.
 *
 * Off switch: DIALER_DB_CREDIT=off, or remove a box's database login.
 */
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const dialerDb = require('./dialerDb');
const { naiveToUtcMs } = require('./dialerTime');

// Checked against 2,597 transfers the webhook had already credited (Dec 2026):
// 97.5% the same closer, and the transfer's time fell INSIDE the closer's call
// for 9 in 10; the 99th percentile was 15 minutes away. 20 minutes keeps those
// and leaves the customer's NEXT call out.
const WINDOW_MS = 20 * 60 * 1000;
// Rows that are not a closer talking to the customer.
const NOT_A_CALL = new Set(['DROP', 'XDROP', 'TIMEOT', 'AFTHRS', 'NANQUE', 'INCALL', 'QUEUE', 'DISPO', 'HOLDTO', 'MAXCAL', 'IQNANQ']);
const SYSTEM_USERS = new Set(['', 'VDCL', 'VDAD']);

const last10 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const naive = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// ── pure: which call, if any, is this transfer's closer call ────────────────
// calls: [{ ms, login, userId, length }] for the transfer's own number, already
// limited to closer-side people. Nearest start wins; a call the transfer's time
// falls INSIDE counts as distance 0 (the fronter dispositions while the closer
// is still talking). Nothing within the window = no answer, never a guess.
function pickCloserCall(transfer, calls, windowMs = WINDOW_MS) {
  const at = Date.parse(transfer.created_at);
  if (!Number.isFinite(at)) return null;
  let best = null;
  for (const c of calls || []) {
    if (!c.userId || c.userId === transfer.created_by) continue;
    const end = c.ms + Math.max(0, c.length || 0) * 1000;
    const dist = at >= c.ms && at <= end ? 0 : Math.min(Math.abs(at - c.ms), Math.abs(at - end));
    if (dist > windowMs) continue;
    if (!best || dist < best.dist || (dist === best.dist && (c.length || 0) > (best.call.length || 0))) best = { call: c, dist };
  }
  return best;
}

// Every closer-log row of one box between two UTC instants (live + archive).
async function closerCallsOnBox(box, fromMs, toMs, tz) {
  // The box's clock is a naive wall clock in ITS zone. Widen by a day each side
  // instead of converting the bounds: the exact filter is applied in JS on the
  // converted instant, and a day of slack costs a few hundred rows.
  const from = naive(fromMs - 86400000), to = naive(toMs + 86400000);
  const cols = 'call_date, phone_number, user, status, length_in_sec, lead_id, campaign_id';
  const out = [];
  for (const table of ['vicidial_closer_log', 'vicidial_closer_log_archive']) {
    try {
      const rows = await dialerDb.query(box,
        `SELECT ${cols} FROM ${table} WHERE call_date >= ? AND call_date <= ?`, [from, to]);
      for (const r of rows) {
        const ms = naiveToUtcMs(r.call_date, tz);
        if (!ms || ms < fromMs || ms > toMs) continue;
        const login = String(r.user || '').trim().toUpperCase();
        if (SYSTEM_USERS.has(login) || NOT_A_CALL.has(String(r.status || '').toUpperCase())) continue;
        const phone = last10(r.phone_number);
        if (!phone) continue;
        out.push({ box: box.name, ms, phone, login, status: r.status, length: parseInt(r.length_in_sec, 10) || 0, call_date: r.call_date, campaign: r.campaign_id });
      }
    } catch (e) {
      // No archive table on a box is normal; anything else is worth one line.
      if (!/doesn't exist/i.test(e.message || '')) logger.warn('DIALER_DB', `${box.name} ${table}: ${dialerDb.explain(e)}`);
    }
  }
  return out;
}

/*
 * Fill the closer on transfers created between `from` and `to` that have none.
 *   dry: true  -> decide everything, write nothing.
 * Returns { checked, filled, by_closer, no_call, unknown_logins, boxes }.
 */
async function creditFromDialerDb({ from, to, dry = false } = {}) {
  const out = { checked: 0, filled: 0, matched: 0, no_call: 0, outcomes: 0, by_closer: {}, unknown_logins: {}, boxes: [] };
  // A recovered DISPOSITION is stamped "now" by the webhook's own code, which is
  // right for a call of the last day and wrong for one from last month (it would
  // show as today's work). So outcomes are filled only on the live run -- the one
  // called with no dates -- never on a backfill.
  const live = !from && !to;
  if (String(process.env.DIALER_DB_CREDIT || '').toLowerCase() === 'off') return { ...out, skipped: 'switched off' };
  const toMs = to ? Date.parse(to) : Date.now();
  const fromMs = from ? Date.parse(from) : toMs - 36 * 3600 * 1000;

  // 1. transfers still waiting for a closer
  const transfers = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await supabaseAdmin.from('transfers')
      .select('id, company_id, normalized_phone, created_at, created_by, status, latest_disposition, vicidial_dispo')
      .gte('created_at', new Date(fromMs).toISOString()).lte('created_at', new Date(toMs).toISOString())
      .is('assigned_closer_id', null).eq('dialer_ghost', false).not('normalized_phone', 'is', null)
      .order('created_at').range(f, f + 999);
    if (error) throw new Error(error.message);
    transfers.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  out.checked = transfers.length;
  if (!transfers.length) return out;                       // a quiet floor costs one CRM read

  // 2. the closer calls, from every box that has a database login
  const { data: boxes } = await supabaseAdmin.from('vicidial_boxes').select('*').eq('is_active', true).not('db_host', 'is', null);
  const calls = [];
  for (const box of boxes || []) {
    if (!dialerDb.dbConfigOf(box)) continue;
    const rows = await closerCallsOnBox(box, fromMs - WINDOW_MS, toMs + WINDOW_MS, box.tz || 'America/New_York');
    out.boxes.push({ box: box.name, calls: rows.length });
    calls.push(...rows);
  }
  if (!calls.length) return out;

  // 3. who each dialer login is -- the SAME answer the webhook path gives
  const vici = require('../routes/vicidial');
  const { resolveAgent, isCloserSideUser } = vici;
  const who = new Map();
  for (const login of new Set(calls.map(c => c.login))) {
    const { userId, companyId } = await resolveAgent(login);
    who.set(login, { userId, companyId, closer: userId ? await isCloserSideUser(userId) : false });
  }
  const byPhone = new Map();
  for (const c of calls) {
    const w = who.get(c.login);
    if (!w.userId) { out.unknown_logins[c.login] = (out.unknown_logins[c.login] || 0) + 1; continue; }
    if (!w.closer) continue;                               // a fronter's own inbound call
    if (!byPhone.has(c.phone)) byPhone.set(c.phone, []);
    byPhone.get(c.phone).push({ ...c, userId: w.userId, companyId: w.companyId });
  }

  // 4. match and fill
  for (const t of transfers) {
    const hit = pickCloserCall(t, byPhone.get(last10(t.normalized_phone)));
    if (!hit) { out.no_call++; continue; }
    out.matched++;
    out.by_closer[hit.call.userId] = (out.by_closer[hit.call.userId] || 0) + 1;
    if (dry) continue;
    const upd = { assigned_closer_id: hit.call.userId, assigned_to: hit.call.userId, closer_dispo_agent: hit.call.login };
    if (t.status === 'pending') upd.status = 'assigned';
    const { data, error } = await supabaseAdmin.from('transfers').update(upd)
      .eq('id', t.id).is('assigned_closer_id', null).select('id');
    if (error) { logger.warn('DIALER_DB', `credit ${t.id}: ${error.message}`); continue; }
    if (!data || !data.length) continue;                   // the webhook got there first
    out.filled++;
    await supabaseAdmin.from('transfers_closer_recovery_382').upsert({
      transfer_id: t.id, closer_id: hit.call.userId, dialer_agent: hit.call.login, box_id: hit.call.box,
      recording_start: hit.call.call_date, distance_sec: Math.round(hit.dist / 1000), prev_status: t.status, source: 'closer_log',
    }, { onConflict: 'transfer_id', ignoreDuplicates: true }).then(() => {}, () => {});

    // The closer's own disposition, when the transfer has none at all: the
    // webhook for this call never arrived. Applied by the webhook's own code.
    // A disposition that opens the sale form is left for the closer -- a sale is
    // keyed by a person, never by a job.
    const blank = (x) => !x || !String(x).trim();
    // Only a call that ended more than 30 minutes ago: the webhook is the first
    // door and must be given time to arrive before this net acts for it.
    const ended = hit.call.ms + Math.max(0, hit.call.length || 0) * 1000;
    if (live && process.env.DIALER_DB_OUTCOMES !== 'off' && Date.now() - ended > 30 * 60 * 1000
      && blank(t.latest_disposition) && blank(t.vicidial_dispo) && !blank(hit.call.status)) {
      try {
        const raw = String(hit.call.status).trim();
        const dispoCompanyId = hit.call.companyId || t.company_id;
        const mapped = await vici.bumpDispoMap(dispoCompanyId, raw.toUpperCase());
        const dispoName = (mapped && mapped.disposition_name) || raw;
        if (!(await vici.dispoOpensSaleForm(dispoCompanyId, dispoName))) {
          await vici.applyCloserDispo({
            transfer: { id: t.id, company_id: t.company_id, created_by: t.created_by, assigned_closer_id: hit.call.userId, status: upd.status || t.status },
            dispoCompanyId, closerUserId: hit.call.userId, dispoName, rawDispo: raw, talk: hit.call.length, agent: hit.call.login,
          });
          out.outcomes++;
        }
      } catch (e) { logger.warn('DIALER_DB', `outcome ${t.id}: ${e.message}`); }
    }
  }
  if (out.filled) logger.success('DIALER_DB', `${out.filled} transfer(s) got their closer from the dialer call log`);
  return out;
}

module.exports = { creditFromDialerDb, pickCloserCall, closerCallsOnBox, WINDOW_MS };
