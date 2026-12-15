// ============================================================================
// utils/hrmsMetrics.js -- each agent's working figures into the HRMS
// (hr.vertexpakistan.com), for their profile and for performance review.
// DESIRED-STATE, like the sales push: every run sends the whole window again
// and the HRMS replaces what it had.
//
// NOT MONEY. Incentives are paid only from the approved-sales push
// (utils/hrmsSync.js -> POST /connect/crm/sales). Nothing here carries an
// amount, and that file is not touched by this one.
//
// Off until a superadmin switches "Send figures" on for an HR link
// (outgoing_links.send_metrics, mig 371). With no such link a run is one small
// select and nothing else. HRMS_METRICS_MINUTES (default 60; 0 = job off).
//
// WHAT IS SENT   POST {url}/api/v1/connect/crm/metrics
//   transfers                fronter   transfers made (unconfirmed dialer cards left out)
//                                      details: reachedCloser, converted
//   sales_sold_closer        closer    sales keyed, post-dates left out, whatever happened later
//   sales_sold_fronter       fronter   details: stillActive, cancelled, postDated
//   sales_approved_closer    closer    closed_won, not superseded, not a post-date:
//   sales_approved_fronter   fronter   the SAME rule the sales push uses (display only)
//   sales_cancelled          both      on the CANCELLATION date. details: asCloser, asFronter,
//                                      fromEarlierMonths, byReason
//   sales_in_review          closer    waiting for compliance. details: returned
//   chargebacks              both      on the chargeback date. details: asCloser, asFronter
//   callbacks                owner     callbacks set, on the day they were set. details: per status
//   quota_target             person    monthly only. details: metric, targets[]
//
// THE DAY RULE is the sales push's: Asia/Karachi. A date column (sale_date,
// cancellation_date, chargeback_date) is used as stored; a timestamp
// (transfer / callback created_at) is turned into its Karachi day.
//
// PERIODS: one YYYY-MM-DD row per person for the last 35 days, and one YYYY-MM
// row for this month and last month. The HRMS stores both as sent and never
// adds days into months.
//
// THE WINDOW RULE (HRMS side): figures from "crm" inside window that are not
// in items are removed -- so a count that drops to nothing needs no zero. For
// that to be true every call must hold ALL items for its own window + metric
// names. Calls are therefore split by METRIC NAME, and a metric too big for
// one call (1,000 items) is split by DAYS, each piece naming only its own
// days. Never by people.
//
// PEOPLE are named by their dialer users (HRMS SIP ids): every id on the
// profile, then any dialer user seen on their own transfers. One item per
// person; the HRMS takes the first id that is one of its employees and lists
// the rest in "unknown". A CRM person with no dialer id at all cannot be sent
// and is listed on the link's result so someone can add the id.
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const { isPostDateDispo } = require('./postDate');
const { linksWith, saveOutcome, callOk } = require('./hrmsLinks');

const TZ = 'Asia/Karachi';
const TZ_OFFSET = '+05:00';        // Pakistan has no daylight saving
const PAGE = 1000;
const DAYS = 35;
const MAX_ITEMS = 1000;            // HRMS limit per call
const MAX_IDS = 10;                // HRMS limit per externalId list
const METRICS_PATH = '/api/v1/connect/crm/metrics';

const METRICS = [
  'transfers', 'sales_sold_closer', 'sales_sold_fronter', 'sales_approved_closer', 'sales_approved_fronter',
  'sales_cancelled', 'sales_in_review', 'chargebacks', 'callbacks', 'quota_target',
];
const CANCELLED = new Set(['cancelled', 'compliance_cancelled']);
const IN_REVIEW = new Set(['pending_review', 'needs_revision']);

function config() {
  const minutes = Number(process.env.HRMS_METRICS_MINUTES ?? 60);
  return { minutes: Number.isFinite(minutes) ? minutes : 60 };
}

// -- days ---------------------------------------------------------------------

/** YYYY-MM-DD in Pakistan time. */
function pkDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** UTC maths on a bare date: no timezone can move it. */
function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The day a stored value belongs to: a date as it is, a timestamp as its Karachi day. */
function dayOf(v) {
  if (!v) return null;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : pkDay(d);
}

/**
 * { from, to, months, dataFrom }: the last 35 days, this month and last
 * month. dataFrom is where reading starts: the earlier of the two, so the
 * month rows are whole months.
 */
function windowFor(today = pkDay()) {
  const from = addDays(today, -(DAYS - 1));
  const [y, m] = today.split('-').map(Number);
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  const cur = today.slice(0, 7);
  const monthStart = prev + '-01';
  return { from, to: today, months: [prev, cur], dataFrom: monthStart < from ? monthStart : from };
}

// -- counting -----------------------------------------------------------------

/** Adds b's counters into a (one nested level: byReason). Zeros are not kept. */
function mergeDetails(a, b) {
  for (const [k, v] of Object.entries(b || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      a[k] = mergeDetails(a[k] || {}, v);
    } else if (typeof v === 'number') {
      if (v) a[k] = (a[k] || 0) + v;
    }
  }
  return a;
}

/**
 * The running totals. add() files one fact under its day (when the day is in
 * the window) and under its month (when the month is one of the two sent).
 */
function createTally(win) {
  const rows = new Map();
  const months = new Set(win.months);
  const bump = (userId, metric, period, n, details) => {
    const k = userId + '|' + metric + '|' + period;
    let r = rows.get(k);
    if (!r) { r = { userId, metric, period, value: 0, details: {} }; rows.set(k, r); }
    r.value += n;
    mergeDetails(r.details, details);
  };
  return {
    add(userId, metric, day, n = 1, details = null) {
      if (!userId || !day) return;
      if (day >= win.from && day <= win.to) bump(userId, metric, day, n, details);
      if (months.has(day.slice(0, 7)) && day <= win.to) bump(userId, metric, day.slice(0, 7), n, details);
    },
    set(userId, metric, period, value, details) {
      if (!userId) return;
      rows.set(userId + '|' + metric + '|' + period, { userId, metric, period, value, details: details || {} });
    },
    rows: () => [...rows.values()],
  };
}

/**
 * Totals -> HRMS items. idsOf(userId) is the person's dialer users, best
 * first. A person with none is left out and returned in noDialer.
 */
function toItems(rows, idsOf) {
  const items = [];
  const noDialer = new Set();
  for (const r of rows) {
    const ids = (idsOf(r.userId) || []).slice(0, MAX_IDS);
    if (!ids.length) { noDialer.add(r.userId); continue; }
    const item = { externalId: ids.length === 1 ? ids[0] : ids, metric: r.metric, period: r.period, value: r.value, unit: 'count' };
    if (r.details && Object.keys(r.details).length) item.details = r.details;
    items.push(item);
  }
  return { items, noDialer };
}

/**
 * Items -> calls. Small metrics travel together over the whole window; a
 * metric over the limit goes alone, cut into runs of days. Every call names
 * its own window + metric names and holds every item inside them.
 */
function buildCalls(win, items, max = MAX_ITEMS) {
  const by = new Map(METRICS.map((m) => [m, []]));
  for (const i of items) {
    if (!by.has(i.metric)) throw new Error('unknown metric ' + i.metric);
    by.get(i.metric).push(i);
  }
  const calls = [];
  let pack = { metrics: [], items: [] };
  const flush = () => {
    if (pack.metrics.length) calls.push({ window: { from: win.from, to: win.to, months: win.months, metrics: pack.metrics }, items: pack.items });
    pack = { metrics: [], items: [] };
  };
  for (const metric of METRICS) {
    const list = by.get(metric);
    if (list.length <= max) {
      if (pack.items.length + list.length > max) flush();
      pack.metrics.push(metric);
      pack.items.push(...list);
      continue;
    }
    // too big for one call: its month rows + as many days as fit, then the next run of days
    const monthly = list.filter((i) => i.period.length === 7);
    const perDay = new Map();
    for (const i of list) {
      if (i.period.length === 7) continue;
      if (!perDay.has(i.period)) perDay.set(i.period, []);
      perDay.get(i.period).push(i);
    }
    let cur = null;
    let first = true;
    for (let d = win.from; d <= win.to; d = addDays(d, 1)) {
      const dayItems = perDay.get(d) || [];
      if (cur && cur.items.length + dayItems.length > max) { calls.push(cur); cur = null; }
      if (!cur) {
        cur = { window: { from: d, to: d, months: first ? win.months : [], metrics: [metric] }, items: first ? [...monthly] : [] };
        first = false;
      }
      cur.window.to = d;
      cur.items.push(...dayItems);
      if (cur.items.length > max) throw new Error(`${metric}: more than ${max} figures on ${d}, cannot be sent in one call`);
    }
    if (cur) calls.push(cur);
  }
  flush();
  return calls;
}

// -- reading the CRM ----------------------------------------------------------

async function pageAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

const upper = (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : null);

/**
 * Pure. Each person's dialer users, best first: the ids on their profile,
 * then dialer users seen on their own transfers (most used first) that are
 * not on somebody else's profile.
 */
function dialerIds(profiles, seen) {
  const own = new Map();
  const owner = new Map();
  for (const p of profiles || []) {
    const ids = [...new Set((p.vicidial_agent_ids || []).map(upper).filter(Boolean))];
    own.set(p.user_id, ids);
    for (const id of ids) if (!owner.has(id)) owner.set(id, p.user_id);
  }
  return (userId) => {
    const ids = [...(own.get(userId) || [])];
    const extra = [...((seen && seen.get(userId)) || new Map()).entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    for (const id of extra) {
      const o = owner.get(id);
      if (!ids.includes(id) && (!o || o === userId)) ids.push(id);
    }
    return ids.slice(0, MAX_IDS);
  };
}

const SALE_COLS = 'id, sale_date, status, closer_id, fronter_id, closer_disposition, superseded_at, cancellation_date, cancellation_reason_key, chargeback_date';

/** Reads everything once and returns { win, items, calls, summary }. Reads only. */
async function collect(today = pkDay()) {
  const win = windowFor(today);
  const since = win.dataFrom + 'T00:00:00' + TZ_OFFSET;
  const tally = createTally(win);

  // -- sales, on the sale date
  const sales = await pageAll(() => supabaseAdmin.from('sales').select(SALE_COLS)
    .gte('sale_date', win.dataFrom).lte('sale_date', win.to).order('id'));
  for (const s of sales) {
    const day = dayOf(s.sale_date);
    if (!day) continue;
    const both = [[s.closer_id, 'closer'], [s.fronter_id, 'fronter']];
    if (isPostDateDispo(s.closer_disposition)) {
      // a post-date is a reminder, not a sale: shown beside the count, never in it
      for (const [uid, role] of both) tally.add(uid, 'sales_sold_' + role, day, 0, { postDated: 1 });
      continue;
    }
    const live = s.status === 'closed_won' && !s.superseded_at;
    for (const [uid, role] of both) {
      tally.add(uid, 'sales_sold_' + role, day, 1, { stillActive: live ? 1 : 0, cancelled: CANCELLED.has(s.status) ? 1 : 0 });
      if (live) tally.add(uid, 'sales_approved_' + role, day, 1);
    }
    if (IN_REVIEW.has(s.status)) tally.add(s.closer_id, 'sales_in_review', day, 1, { returned: s.status === 'needs_revision' ? 1 : 0 });
  }

  // -- cancellations and chargebacks, on the day they happened
  const later = async (statuses, dateCol, metric, withReason) => {
    const rows = await pageAll(() => supabaseAdmin.from('sales').select(SALE_COLS)
      .in('status', statuses).gte(dateCol, win.dataFrom).lte(dateCol, win.to).order('id'));
    for (const s of rows) {
      const day = dayOf(s[dateCol]);
      if (!day || isPostDateDispo(s.closer_disposition)) continue;
      const saleDay = dayOf(s.sale_date);
      const base = { fromEarlierMonths: saleDay && saleDay.slice(0, 7) < day.slice(0, 7) ? 1 : 0 };
      if (withReason) base.byReason = { [s.cancellation_reason_key || 'none']: 1 };
      if (s.closer_id && s.closer_id === s.fronter_id) {
        tally.add(s.closer_id, metric, day, 1, { ...base, asCloser: 1, asFronter: 1 });
      } else {
        tally.add(s.closer_id, metric, day, 1, { ...base, asCloser: 1 });
        tally.add(s.fronter_id, metric, day, 1, { ...base, asFronter: 1 });
      }
    }
  };
  await later([...CANCELLED], 'cancellation_date', 'sales_cancelled', true);
  await later(['chargeback'], 'chargeback_date', 'chargebacks', false);

  // -- transfers, on the day they were made
  const sold = await pageAll(() => supabaseAdmin.from('sales').select('id, transfer_id, closer_disposition')
    .not('transfer_id', 'is', null).gte('created_at', since).order('id'));
  const converted = new Set(sold.filter((s) => !isPostDateDispo(s.closer_disposition)).map((s) => s.transfer_id));
  const transfers = await pageAll(() => supabaseAdmin.from('transfers')
    .select('id, created_by, created_at, assigned_closer_id, vicidial_agent, vicidial_pending')
    .gte('created_at', since).order('id'));
  const seen = new Map();
  for (const t of transfers) {
    if (t.vicidial_pending) continue;   // an unconfirmed dialer card is not a transfer yet
    tally.add(t.created_by, 'transfers', dayOf(t.created_at), 1, {
      reachedCloser: t.assigned_closer_id ? 1 : 0, converted: converted.has(t.id) ? 1 : 0,
    });
    const agent = upper(t.vicidial_agent);
    if (agent && t.created_by) {
      if (!seen.has(t.created_by)) seen.set(t.created_by, new Map());
      seen.get(t.created_by).set(agent, (seen.get(t.created_by).get(agent) || 0) + 1);
    }
  }

  // -- callbacks, on the day they were set
  const callbacks = await pageAll(() => supabaseAdmin.from('callbacks').select('id, user_id, created_at, status')
    .gte('created_at', since).order('id'));
  for (const c of callbacks) tally.add(c.user_id, 'callbacks', dayOf(c.created_at), 1, { [String(c.status || 'unknown')]: 1 });

  // -- quota targets: monthly only, filed under the month the quota ends in
  const quotas = await pageAll(() => supabaseAdmin.from('team_quotas')
    .select('id, user_id, metric, target_value, period_kind, starts_at, ends_at, label')
    .not('user_id', 'is', null).gte('ends_at', win.months[0] + '-01').lte('starts_at', win.to).order('id'));
  const perPerson = new Map();
  for (const q of quotas) {
    const month = String(q.ends_at || '').slice(0, 7);
    if (!win.months.includes(month)) continue;
    const k = q.user_id + '|' + month;
    if (!perPerson.has(k)) perPerson.set(k, { userId: q.user_id, month, list: [] });
    perPerson.get(k).list.push(q);
  }
  for (const { userId, month, list } of perPerson.values()) {
    const primary = list.some((q) => q.metric === 'sales_won') ? 'sales_won' : list[0].metric;
    const value = list.filter((q) => q.metric === primary).reduce((n, q) => n + Number(q.target_value || 0), 0);
    tally.set(userId, 'quota_target', month, value, {
      metric: primary,
      targets: list.slice(0, 20).map((q) => ({ metric: q.metric, target: Number(q.target_value || 0), kind: q.period_kind, from: q.starts_at, to: q.ends_at })),
    });
  }

  // -- who is who
  const profiles = await pageAll(() => supabaseAdmin.from('user_profiles')
    .select('user_id, first_name, last_name, vicidial_agent_ids').order('user_id'));
  const { items, noDialer } = toItems(tally.rows(), dialerIds(profiles, seen));
  const nameOf = new Map(profiles.map((p) => [p.user_id, [p.first_name, p.last_name].filter(Boolean).join(' ').trim()]));
  const calls = buildCalls(win, items);
  const perMetric = Object.fromEntries(METRICS.map((m) => [m, 0]));
  for (const i of items) perMetric[i.metric]++;

  return {
    win, items, calls,
    summary: {
      window: { from: win.from, to: win.to, months: win.months },
      items: items.length, calls: calls.length, perMetric,
      people: new Set(items.map((i) => (Array.isArray(i.externalId) ? i.externalId[0] : i.externalId))).size,
      noDialerId: noDialer.size,
      noDialer: [...noDialer].slice(0, 100).map((id) => ({ user_id: id, name: nameOf.get(id) || null })),
    },
  };
}

// -- sending ------------------------------------------------------------------

function body(call) {
  return { accounts: { system: 'vicidial', context: '' }, window: call.window, items: call.items };
}

let _running = false;
let _last = null;

/**
 * One full send to every HR link that has "Send figures" on. Safe to call any
 * time. Nothing is sent unless the whole read succeeded: half a window would
 * make the HRMS remove the other half.
 */
async function pushMetricsToHrms() {
  if (_running) return { skipped: 'already running' };
  _running = true;
  const started = Date.now();
  try {
    const links = await linksWith('send_metrics');
    if (!links.length) return { skipped: 'no HR link has "Send figures" switched on' };
    const { calls, summary } = await collect();
    const out = [];
    for (const link of links) {
      let result;
      try {
        let saved = 0;
        let removed = 0;
        const unknown = new Set();
        for (const c of calls) {
          const r = await callOk(link, 'POST', METRICS_PATH, body(c));
          saved += Number((r && r.saved) || 0);
          removed += Number((r && r.removed) || 0);
          for (const u of (Array.isArray(r && r.unknown) ? r.unknown : [])) unknown.add(String(u));
        }
        result = { saved, removed, unknownCount: unknown.size, unknown: [...unknown].sort().slice(0, 300), ...summary };
      } catch (e) {
        result = { error: e.message, window: summary.window };
        logger.warn('HRMS', 'figures push to ' + link.name + ' failed: ' + e.message);
      }
      await saveOutcome(link.id, { metrics_run_at: new Date().toISOString(), metrics_result: result });
      out.push({ id: link.id, name: link.name, result });
    }
    _last = { at: new Date().toISOString(), ms: Date.now() - started, ...summary, noDialer: undefined, links: out };
    logger.info('HRMS', 'figures push ' + summary.window.from + '..' + summary.window.to + ': ' + summary.items + ' figures for ' + summary.people +
      ' people in ' + summary.calls + ' calls, ' + summary.noDialerId + ' people with no dialer id | ' +
      out.map((l) => l.name + ' ' + (l.result.error ? 'ERROR ' + l.result.error : 'saved ' + l.result.saved + ', removed ' + l.result.removed + ', ' + l.result.unknownCount + ' not employees')).join(' | '));
    return _last;
  } finally {
    _running = false;
  }
}

/**
 * What a send WOULD carry, without sending: the counts and the first call
 * with a handful of items. Reads only; needs no link and no key.
 */
async function previewMetrics({ sample = 6 } = {}) {
  const { calls, summary } = await collect();
  const first = calls.find((c) => c.items.length) || calls[0] || null;
  return {
    ...summary,
    path: METRICS_PATH,
    callSizes: calls.map((c) => ({ window: c.window, items: c.items.length })),
    sample: first ? { ...body(first), items: first.items.slice(0, sample) } : null,
  };
}

function lastMetricsPush() {
  return { everyMinutes: config().minutes, jobOn: config().minutes > 0, last: _last, running: _running };
}

module.exports = {
  pushMetricsToHrms, previewMetrics, lastMetricsPush, hrmsMetricsConfig: config,
  // pure, for the tests
  METRICS, MAX_ITEMS, pkDay, addDays, dayOf, windowFor, createTally, mergeDetails, toItems, buildCalls, dialerIds,
};
