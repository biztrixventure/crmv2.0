// ============================================================================
// utils/hrmsSync.js -- approved CRM sales into the HRMS (hr.vertexpakistan.com)
// for agent sales incentives. DESIRED-STATE, like revenueSync.
//
// Every hour: every sale compliance approved (status closed_won, not
// superseded) from the 1st of last month to today is sent to the HRMS sales
// connector, credited to its closer and its fronter, with cancelledOn: null.
//
// A sale the CUSTOMER cancelled after it was approved stays in the list, with
// cancelledOn = the day it left closed_won (Pakistan day). The HRMS decides
// from saleDate + cancelledOn whether it is still paid. Which sales those are:
//   - status 'cancelled' with a reason whose category is customer or
//     chargeback (business_config cancellation_reasons), or status 'chargeback'
//   - AND field_audit_log holds the status change OUT of closed_won. That row
//     is both the proof the sale was once approved and the cancel date. It is
//     the real change time, not sales.cancellation_date (a typed business
//     date that differs from it for most sales).
// Everything else is left out, so the HRMS window rule voids it as before:
// never approved, superseded, an un-charged post-date, a resell replacement
// (compliance_cancelled), or cancelled for a reason that is not the
// customer's (duplicate, closer error, failed underwriting, "other", none).
// Months whose payroll is approved there are never changed.
//
// Late cancels (OFF unless HRMS_LATE_CANCELS=true): a sale dated BEFORE the
// window that left closed_won INSIDE it would never be sent again, so the HRMS
// could not take its incentive back. When on, the days such sales were sold on
// are sent too, each as its own window carrying that day's FULL list (a window
// voids what it does not name). Never before HRMS_LATE_CANCEL_FROM (default
// 2026-10-01, the first day this sync ever sent).
//
// People are matched by their VICIdial users, which are the HRMS SIP IDs: the
// dialer user on the deal first (sales.vicidial_agent for the closer,
// transfers.vicidial_agent for the fronter), then every id on the person's
// profile (user_profiles.vicidial_agent_ids). The HRMS takes the first that is
// one of its employees.
//
// One HRMS company per key. Every key receives every sale; each HRMS company
// credits only its own employees and reports the rest as "unknown", so a
// fronter in one company and a closer in another are both paid where they
// work.
//
// Where it goes (the "targets"), two sources, merged:
//   1. Outgoing links (mig 349, table outgoing_links, kind 'hrms_sales'),
//      set up by a superadmin under Admin -> System -> Connections ->
//      Outgoing links. Read on every run, so a link added there is used at
//      the next run with no restart. Disabled links are skipped.
//   2. Server settings (the original setup, still honoured):
//        HRMS_URL        https://hr.vertexpakistan.com
//        HRMS_API_KEYS   slug=key,slug=key   (one HRMS API key per HRMS
//                                             company, scope sales.write)
// A link that is in both (same URL and key) is sent once. Before migration
// 349 the table is missing: the push uses the server settings only and warns
// once. With no target at all a run is one tiny query and nothing else.
//
//   HRMS_SYNC_MINUTES  default 60; 0 turns the job off
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const { excludePostDate } = require('./postDate');
const { isMissingTable } = require('./integrations');
const { getConfig } = require('./businessConfig');

const TZ = 'Asia/Karachi';
const PAGE = 1000;
const CHUNK = 2000; // HRMS limit per call
const MAX_WINDOW_DAYS = 62; // HRMS limit per window

// Statuses a customer cancellation can sit in. 'cancelled' also needs a
// customer reason; 'chargeback' is one by itself.
const CANCEL_STATUSES = ['cancelled', 'chargeback'];
const CUSTOMER_CATEGORIES = new Set(['customer', 'chargeback']);
// Used only when the reason catalog cannot be read.
const DEFAULT_CUSTOMER_REASONS = ['customer_request', 'buyers_remorse', 'affordability', 'non_payment', 'chargeback_fraud', 'chargeback_dispute'];

function config() {
  const url = (process.env.HRMS_URL || '').replace(/\/+$/, '');
  const keys = (process.env.HRMS_API_KEYS || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=');
      return i > 0 ? { slug: p.slice(0, i).trim(), key: p.slice(i + 1).trim() } : null;
    })
    .filter((k) => k && k.key);
  const minutes = Number(process.env.HRMS_SYNC_MINUTES ?? 60);
  const floor = (process.env.HRMS_LATE_CANCEL_FROM || '').trim();
  return {
    url, keys, minutes: Number.isFinite(minutes) ? minutes : 60, enabled: !!url && keys.length > 0,
    lateCancels: String(process.env.HRMS_LATE_CANCELS || '').trim().toLowerCase() === 'true',
    lateFloor: /^\d{4}-\d{2}-\d{2}$/.test(floor) ? floor : '2026-10-01',
  };
}

// YYYY-MM-DD in Pakistan time
function pkDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function windowNow() {
  const today = pkDay();
  const [y, m] = today.split('-').map(Number);
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  return { from: `${prev.y}-${String(prev.m).padStart(2, '0')}-01`, to: today };
}

const upper = (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : null);
const uniq = (list) => [...new Set(list.filter(Boolean))].slice(0, 10);

async function pageAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

async function inChunks(ids, fn) {
  const out = [];
  for (let i = 0; i < ids.length; i += 150) out.push(...(await fn(ids.slice(i, i + 150))));
  return out;
}

/** Pure. The reason catalog -> the reason keys that mean "the customer cancelled". */
function customerReasonKeys(catalog) {
  if (!Array.isArray(catalog) || !catalog.length) return new Set(DEFAULT_CUSTOMER_REASONS);
  return new Set(catalog.filter((r) => r && r.key && CUSTOMER_CATEGORIES.has(r.category)).map((r) => r.key));
}

async function loadCustomerReasons() {
  try {
    return customerReasonKeys(await getConfig(null, 'cancellation_reasons', null));
  } catch (e) {
    logger.warn('HRMS', 'could not read cancellation reasons, using the built-in list: ' + e.message);
    return customerReasonKeys(null);
  }
}

/** Pure. Did the CUSTOMER end this sale (it is no longer closed_won)? */
function isCustomerCancel(sale, reasonKeys) {
  if (!sale) return false;
  if (sale.status === 'chargeback') return true;
  if (sale.status !== 'cancelled') return false;
  return !!sale.cancellation_reason_key && reasonKeys.has(sale.cancellation_reason_key);
}

/**
 * sale id -> the last time it LEFT closed_won (ISO), from field_audit_log.
 * A sale with no such row was never approved as far as the log knows, and is
 * not in the map.
 */
async function leftClosedWonAt(saleIds) {
  const out = new Map();
  for (let i = 0; i < saleIds.length; i += 100) {
    const ids = saleIds.slice(i, i + 100);
    const rows = await pageAll(() => supabaseAdmin
      .from('field_audit_log')
      .select('id, record_id, changed_at')
      .eq('table_name', 'sales')
      .eq('operation', 'UPDATE')
      .in('record_id', ids)
      .eq('changes->status->>old', 'closed_won')
      .order('id'));
    for (const r of rows) {
      const cur = out.get(r.record_id);
      if (!cur || String(r.changed_at) > cur) out.set(r.record_id, String(r.changed_at));
    }
  }
  return out;
}

const SALE_COLS = 'id, sale_date, reference_no, closer_id, fronter_id, transfer_id, vicidial_agent, superseded_at';

/**
 * The sales of the window, as HRMS sale items: every approved sale
 * (cancelledOn null) and every approved sale the customer cancelled later
 * (cancelledOn = the Pakistan day it left closed_won).
 */
async function collect(win, reasonKeys) {
  const sales = await pageAll(() =>
    // closed_won AND not a post-date: an incentive is never paid on a card that
    // has not been charged, even if a post-date was approved early.
    excludePostDate(supabaseAdmin
      .from('sales')
      .select(SALE_COLS))
      .eq('status', 'closed_won')
      .gte('sale_date', win.from)
      .lte('sale_date', win.to)
      .order('id'),
  );
  const live = sales.filter((s) => !s.superseded_at && s.sale_date);

  const reasons = reasonKeys || await loadCustomerReasons();
  const ended = await pageAll(() =>
    excludePostDate(supabaseAdmin
      .from('sales')
      .select(SALE_COLS + ', status, cancellation_reason_key'))
      .in('status', CANCEL_STATUSES)
      .gte('sale_date', win.from)
      .lte('sale_date', win.to)
      .order('id'),
  );
  const candidates = ended.filter((s) => !s.superseded_at && s.sale_date && isCustomerCancel(s, reasons));
  const leftAt = candidates.length ? await leftClosedWonAt(candidates.map((s) => s.id)) : new Map();
  const cancelledOn = new Map();
  for (const s of candidates) {
    const at = leftAt.get(s.id);
    const t = at ? new Date(at) : null;
    if (t && !Number.isNaN(t.getTime())) cancelledOn.set(s.id, pkDay(t));
  }
  const cancelled = candidates.filter((s) => cancelledOn.has(s.id));
  const all = [...live, ...cancelled];

  const transferIds = [...new Set(all.map((s) => s.transfer_id).filter(Boolean))];
  const transfers = transferIds.length
    ? await inChunks(transferIds, async (ids) => {
        const { data, error } = await supabaseAdmin.from('transfers').select('id, vicidial_agent').in('id', ids);
        if (error) throw new Error(error.message);
        return data || [];
      })
    : [];
  const fronterDialerUser = new Map(transfers.map((t) => [t.id, upper(t.vicidial_agent)]));

  const userIds = [...new Set(all.flatMap((s) => [s.closer_id, s.fronter_id]).filter(Boolean))];
  const profiles = userIds.length
    ? await inChunks(userIds, async (ids) => {
        const { data, error } = await supabaseAdmin.from('user_profiles').select('user_id, vicidial_agent_ids').in('user_id', ids);
        if (error) throw new Error(error.message);
        return data || [];
      })
    : [];
  const idsOf = new Map(profiles.map((p) => [p.user_id, (p.vicidial_agent_ids || []).map(upper)]));

  const items = [];
  let noAgent = 0;
  let cancelledSent = 0;
  for (const s of all) {
    const closer = uniq([upper(s.vicidial_agent), ...(idsOf.get(s.closer_id) || [])]);
    const fronter = uniq([fronterDialerUser.get(s.transfer_id) || null, ...(idsOf.get(s.fronter_id) || [])]);
    if (!closer.length && !fronter.length) {
      noAgent++;
      continue;
    }
    const item = { externalRef: s.id, saleDate: String(s.sale_date).slice(0, 10), reference: s.reference_no || null };
    if (closer.length) item.closer = closer;
    if (fronter.length) item.fronter = fronter;
    // null on an approved sale clears a cancel date the HRMS may still hold
    // from before the sale was restored.
    item.cancelledOn = cancelledOn.get(s.id) || null;
    if (item.cancelledOn) cancelledSent++;
    items.push(item);
  }
  return { items, approved: live.length, cancelled: cancelled.length, cancelledSent, noAgent };
}

const addDays = (day, n) => {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Pure. Sale days -> windows of consecutive days, none longer than the HRMS
 * allows. Days between two runs are NOT covered: a window voids every sale it
 * does not name, so it must hold nothing but days we send in full.
 */
function dayRuns(days, maxDays = MAX_WINDOW_DAYS) {
  const sorted = [...new Set(days)].sort();
  const out = [];
  let cur = null;
  let len = 0;
  for (const d of sorted) {
    if (cur && addDays(cur.to, 1) === d && len < maxDays) {
      cur.to = d;
      len++;
    } else {
      cur = { from: d, to: d };
      len = 1;
      out.push(cur);
    }
  }
  return out;
}

/**
 * The sale days BEFORE the window on which a sale was sold that the customer
 * cancelled INSIDE the window (never before `floor`).
 */
async function lateCancelDays(win, floor, reasonKeys) {
  if (!(floor < win.from)) return [];
  const since = win.from + 'T00:00:00+05:00'; // Pakistan has no daylight saving
  const moved = await pageAll(() => supabaseAdmin
    .from('field_audit_log')
    .select('id, record_id')
    .eq('table_name', 'sales')
    .eq('operation', 'UPDATE')
    .gte('changed_at', since)
    .eq('changes->status->>old', 'closed_won')
    .order('id'));
  const ids = [...new Set(moved.map((r) => r.record_id).filter(Boolean))];
  if (!ids.length) return [];
  const sales = await inChunks(ids, async (part) => {
    const { data, error } = await excludePostDate(supabaseAdmin
      .from('sales')
      .select('id, sale_date, status, cancellation_reason_key, superseded_at'))
      .in('id', part)
      .in('status', CANCEL_STATUSES)
      .gte('sale_date', floor)
      .lt('sale_date', win.from);
    if (error) throw new Error(error.message);
    return data || [];
  });
  return [...new Set(sales
    .filter((s) => !s.superseded_at && s.sale_date && isCustomerCancel(s, reasonKeys))
    .map((s) => String(s.sale_date).slice(0, 10)))].sort();
}

// Split the window so no call carries more than CHUNK sales; each piece is
// its own window, so the HRMS voids correctly inside every piece.
function pieces(win, items) {
  const days = [];
  for (let d = new Date(win.from + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= win.to; d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  const perDay = new Map(days.map((d) => [d, []]));
  for (const i of items) perDay.get(i.saleDate)?.push(i);
  const out = [];
  let cur = null;
  for (const d of days) {
    const list = perDay.get(d);
    if (cur && cur.items.length + list.length > CHUNK) {
      out.push(cur);
      cur = null;
    }
    if (!cur) cur = { from: d, to: d, items: [] };
    cur.to = d;
    cur.items.push(...list);
  }
  if (cur) out.push(cur);
  return out;
}

const SALES_PATH = '/api/v1/connect/crm/sales';
const LINK_KIND = 'hrms_sales';
const LINKS_MIGRATION = '349_outgoing_links.sql';
const LINKS_NOT_READY = 'Outgoing links are not set up yet: run migration 349';

/** One HTTP call to the HRMS sales connector. Never throws on an HTTP status. */
async function request(url, key, body, timeoutMs = 60_000) {
  const res = await fetch(url + SALES_PATH, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, ok: res.ok, json, text };
}

async function post(url, key, body) {
  const r = await request(url, key, body);
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + ((r.json && r.json.message) || r.text.slice(0, 200)));
  return r.json;
}

// -- targets --------------------------------------------------------------------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * The base address of an HRMS, cleaned: https only (http only for localhost),
 * no username/password, no query or #fragment, no trailing slash. Throws an
 * Error whose message can be shown to the operator.
 */
function normalizeHrmsUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) throw new Error('url is required, e.g. https://hr.vertexpakistan.com');
  let u;
  try { u = new URL(raw); } catch { throw new Error('url must be a full address, e.g. https://hr.vertexpakistan.com'); }
  const local = LOCAL_HOSTS.has(u.hostname.toLowerCase());
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('url must start with https:// (http:// only for localhost)');
  }
  if (u.username || u.password) throw new Error('url must not contain a username or password');
  if (u.search || u.hash) throw new Error('url must not contain ? or #');
  const path = u.pathname.replace(/\/+$/, '');
  return (u.protocol + '//' + u.host + path);
}

/** Same address + same key = same HRMS company: send once. */
function targetKey(url, key) {
  return String(url || '').replace(/\/+$/, '').toLowerCase() + '\u0000' + String(key || '');
}

/** Last 4 characters of a key, only when the key is long enough to spare them. */
function keyLast4(key) {
  const k = typeof key === 'string' ? key.trim() : '';
  return k.length >= 12 ? k.slice(-4) : '';
}

/** A web link as the screen may see it: never the key. */
function redactLink(row) {
  if (!row) return row;
  const { api_key: apiKey, ...rest } = row;
  return { ...rest, source: 'web', hasKey: !!(apiKey && String(apiKey).trim()), key_last4: keyLast4(apiKey) };
}

/** HRMS_URL + HRMS_API_KEYS as targets. */
function envTargets(cfg = config()) {
  if (!cfg.url) return [];
  return cfg.keys.map((k) => ({ source: 'env', slug: k.slug, name: k.slug, url: cfg.url, key: k.key }));
}

/**
 * Pure. Enabled web links + env keys -> the list to send to, one entry per
 * distinct (url, key). Each entry: { name, url, key, ids (web link ids),
 * slugs (env slugs), sources }.
 */
function mergeTargets(webRows, envList) {
  const out = [];
  const byKey = new Map();
  const add = (t) => {
    const k = targetKey(t.url, t.key);
    let cur = byKey.get(k);
    if (!cur) {
      cur = { name: t.name, url: t.url.replace(/\/+$/, ''), key: t.key, ids: [], slugs: [], sources: [] };
      byKey.set(k, cur);
      out.push(cur);
    }
    if (t.id) cur.ids.push(t.id);
    if (t.slug) cur.slugs.push(t.slug);
    if (!cur.sources.includes(t.source)) cur.sources.push(t.source);
  };
  for (const r of webRows || []) {
    if (!r || r.enabled === false) continue;
    const key = typeof r.api_key === 'string' ? r.api_key.trim() : '';
    const url = typeof r.url === 'string' ? r.url.trim() : '';
    if (!key || !url) continue;
    add({ source: 'web', id: r.id, name: r.name || url, url, key });
  }
  for (const e of envList || []) {
    if (!e || !e.url || !e.key) continue;
    add({ source: 'env', slug: e.slug, name: e.slug, url: e.url, key: e.key });
  }
  return out;
}

let _warnedMissing = false;

/**
 * The HRMS links saved on screen (with keys: server use only).
 * { ready: false } before migration 349. Never throws: a read error is logged
 * and treated as "no web links", so the env targets still get their push.
 */
async function loadWebLinks() {
  try {
    const { data, error } = await supabaseAdmin
      .from('outgoing_links')
      .select('id, name, url, api_key, enabled')
      .eq('kind', LINK_KIND);
    if (error) {
      if (isMissingTable(error)) {
        if (!_warnedMissing) {
          _warnedMissing = true;
          logger.warn('HRMS', 'outgoing_links table missing (run migration 349): using HRMS_URL / HRMS_API_KEYS only');
        }
        return { ready: false, rows: [] };
      }
      logger.warn('HRMS', 'could not read outgoing links: ' + error.message);
      return { ready: true, rows: [], error: error.message };
    }
    _warnedMissing = false;
    return { ready: true, rows: data || [] };
  } catch (e) {
    logger.warn('HRMS', 'could not read outgoing links: ' + e.message);
    return { ready: true, rows: [], error: e.message };
  }
}

async function resolveTargets() {
  const web = await loadWebLinks();
  return { ready: web.ready, targets: mergeTargets(web.rows, envTargets()) };
}

/** Write each web link's result; failures only log. */
async function saveResults(perTarget, at) {
  for (const { target, result } of perTarget) {
    for (const id of target.ids) {
      try {
        const { error } = await supabaseAdmin
          .from('outgoing_links')
          .update({ last_run_at: at, last_result: result })
          .eq('id', id);
        if (error) logger.warn('HRMS', 'could not save link result: ' + error.message);
      } catch (e) {
        logger.warn('HRMS', 'could not save link result: ' + e.message);
      }
    }
  }
}

let _running = false;
let _last = null;

/**
 * One full push to every target. Safe to call any time. Returns
 * { at, ms, window, approved, cancelled, sent, noAgent, companies, links } where
 * companies is keyed by env slug / link name (as before) and links has one
 * entry per target: { name, url, ids, slugs, sources, result }.
 */
async function pushSalesToHrms() {
  if (_running) return { skipped: 'already running' };
  _running = true;
  const started = Date.now();
  try {
    const { targets } = await resolveTargets();
    if (!targets.length) {
      return { skipped: 'no HR links: add one under Connections -> Outgoing links (or set HRMS_URL and HRMS_API_KEYS)' };
    }
    const win = windowNow();
    const reasons = await loadCustomerReasons();
    const { items, approved, cancelled, noAgent } = await collect(win, reasons);
    const parts = pieces(win, items);
    // Late cancels: extra windows for sale days before the main one. A failure
    // here never stops the main push.
    const cfg = config();
    let late = null;
    if (cfg.lateCancels) {
      late = { windows: 0, sent: 0, cancelled: 0 };
      try {
        const lateParts = [];
        for (const run of dayRuns(await lateCancelDays(win, cfg.lateFloor, reasons))) {
          const got = await collect(run, reasons);
          late.sent += got.items.length;
          late.cancelled += got.cancelledSent;
          lateParts.push(...pieces(run, got.items));
        }
        late.windows = lateParts.length;
        parts.push(...lateParts);
      } catch (e) {
        late = { error: e.message };
        logger.warn('HRMS', 'late cancels skipped: ' + e.message);
      }
    }
    const companies = {};
    const links = [];
    const perTarget = [];
    for (const t of targets) {
      const sum = { received: 0, inserted: 0, updated: 0, unchanged: 0, voided: 0, locked: 0, unknown: 0 };
      let result;
      try {
        for (const p of parts) {
          const r = await post(t.url, t.key, {
            context: '',
            window: { from: p.from, to: p.to },
            accounts: { system: 'vicidial', context: '' },
            items: p.items,
          });
          for (const k of ['received', 'inserted', 'updated', 'unchanged', 'voided', 'locked']) sum[k] += Number((r && r[k]) || 0);
          sum.unknown += Array.isArray(r && r.unknown) ? r.unknown.length : Number((r && r.unknown) || 0);
        }
        result = sum;
      } catch (e) {
        result = { error: e.message };
        logger.warn('HRMS', 'sales push to ' + t.name + ' failed: ' + e.message);
      }
      let label = t.slugs[0] || t.name;
      for (let n = 2; Object.prototype.hasOwnProperty.call(companies, label); n++) label = (t.slugs[0] || t.name) + ' (' + n + ')';
      companies[label] = result;
      links.push({ name: t.name, url: t.url, ids: t.ids, slugs: t.slugs, sources: t.sources, result });
      perTarget.push({ target: t, result: { ...result, approved, cancelled, sent: items.length, noAgent, window: win, ...(late ? { late } : {}) } });
    }
    const at = new Date().toISOString();
    await saveResults(perTarget, at);
    _last = { at, ms: Date.now() - started, window: win, approved, cancelled, sent: items.length, noAgent, companies, links, ...(late ? { late } : {}) };
    logger.info('HRMS', 'sales push ' + win.from + '..' + win.to + ': ' + approved + ' approved, ' + cancelled + ' cancelled by the customer, ' + items.length + ' sent, ' + noAgent + ' with no dialer user' +
      (late ? (late.error ? ', late cancels ERROR' : ', late cancels ' + late.cancelled + ' in ' + late.windows + ' windows') : '') + ' | ' +
      Object.entries(companies).map(([s, r]) => s + ' ' + (r.error ? 'ERROR ' + r.error : '+' + r.inserted + ' ~' + r.updated + ' -' + r.voided + ' (' + r.unknown + ' not employees)')).join(' | '));
    return _last;
  } finally {
    _running = false;
  }
}

/**
 * Connection test: an EMPTY sales list with NO window. The HRMS only voids
 * when a window is given, and an empty list inserts nothing, so this changes
 * nothing on the HRMS side. 200 = connected, 401 = wrong key, 403 = the key
 * lacks sales.write.
 */
async function testHrmsLink(url, key) {
  const started = Date.now();
  try {
    const r = await request(url, key, { context: '', items: [] }, 15_000);
    const ms = Date.now() - started;
    const detail = (r.json && r.json.message) || (r.ok ? '' : r.text.slice(0, 200));
    if (r.ok) return { ok: true, status: r.status, ms, result: 'connected', message: 'Connected' };
    if (r.status === 401) return { ok: false, status: 401, ms, result: 'wrong_key', message: 'The HR system did not accept this key (wrong or revoked key)' };
    if (r.status === 403) return { ok: false, status: 403, ms, result: 'no_permission', message: 'The key works but lacks the sales.write permission' };
    if (r.status === 404) return { ok: false, status: 404, ms, result: 'not_found', message: 'Nothing answers at this address: check the HR URL' };
    return { ok: false, status: r.status, ms, result: 'error', message: 'HTTP ' + r.status + (detail ? ': ' + detail : '') };
  } catch (e) {
    return { ok: false, status: null, ms: Date.now() - started, result: 'unreachable', message: 'Could not reach the HR system: ' + e.message };
  }
}

function lastHrmsPush() {
  const cfg = config();
  return { enabled: cfg.enabled, jobOn: cfg.minutes > 0, url: cfg.url || null, companies: cfg.keys.map((k) => k.slug), everyMinutes: cfg.minutes, last: _last, running: _running };
}

module.exports = {
  pushSalesToHrms, lastHrmsPush, hrmsConfig: config, testHrmsLink,
  // used by routes/connections.js and the tests
  LINK_KIND, LINKS_MIGRATION, LINKS_NOT_READY,
  normalizeHrmsUrl, keyLast4, redactLink, envTargets, mergeTargets, loadWebLinks, resolveTargets, targetKey,
  // the cancelled-sale rules (tests + a dry run)
  collect, pieces, dayRuns, lateCancelDays, customerReasonKeys, isCustomerCancel, loadCustomerReasons, windowNow,
};
