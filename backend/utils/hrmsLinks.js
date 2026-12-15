// ============================================================================
// utils/hrmsLinks.js -- the HR links and their second-step switches (mig 371).
//
// utils/hrmsSync.js (the approved-sales push) does NOT use this file and is
// not changed by it. Everything here is for the two newer jobs:
//   utils/hrmsMetrics.js  per-agent figures   (switch: send_metrics)
//   utils/hrmsPeople.js   roster + leave      (switch: read_people)
//
// A job asks for the links that have ITS switch on. No such link, or the
// columns are not there yet (backend ahead of migration 371): an empty list,
// so the job does one small select and stops.
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const { isMissingTable } = require('./integrations');

const LINK_KIND = 'hrms_sales';
const MIGRATION = '371_hrms_people_and_figures.sql';
const COLS = 'id, name, url, api_key, enabled, send_metrics, read_people, act_on_deactivation, webhook_token, webhook_secret';

/** A column this build expects that the database does not have yet. */
function isMissingColumn(error) {
  if (!error) return false;
  const code = String(error.code || '');
  return code === '42703' || code === 'PGRST204' || /column .* does not exist/i.test(String(error.message || ''));
}

let _warned = false;

/**
 * Enabled HR links whose `flag` switch is on, with a usable address and key.
 * Never throws: a read error is logged and answered as "no links".
 */
async function linksWith(flag) {
  try {
    const { data, error } = await supabaseAdmin.from('outgoing_links').select(COLS)
      .eq('kind', LINK_KIND).eq('enabled', true).eq(flag, true);
    if (error) {
      if (isMissingTable(error) || isMissingColumn(error)) {
        if (!_warned) {
          _warned = true;
          logger.warn('HRMS', `HR figures / people are not set up yet (run migration ${MIGRATION})`);
        }
        return [];
      }
      logger.warn('HRMS', 'could not read HR links: ' + error.message);
      return [];
    }
    _warned = false;
    return (data || []).filter((r) => typeof r.api_key === 'string' && r.api_key.trim() && typeof r.url === 'string' && r.url.trim())
      .map((r) => ({ ...r, url: r.url.trim().replace(/\/+$/, ''), api_key: r.api_key.trim() }));
  } catch (e) {
    logger.warn('HRMS', 'could not read HR links: ' + e.message);
    return [];
  }
}

/** Write a job's outcome on its link; a failure only logs. */
async function saveOutcome(id, patch) {
  try {
    const { error } = await supabaseAdmin.from('outgoing_links').update(patch).eq('id', id);
    if (error) logger.warn('HRMS', 'could not save link result: ' + error.message);
  } catch (e) {
    logger.warn('HRMS', 'could not save link result: ' + e.message);
  }
}

/** One call to the HRMS. Never throws on an HTTP status; never logs the key. */
async function call(link, method, path, body, timeoutMs = 60_000) {
  const res = await fetch(link.url + path, {
    method,
    headers: { authorization: 'Bearer ' + link.api_key, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, ok: res.ok, json, text };
}

/** Like call(), but an HTTP error becomes an Error with the HRMS's own message. */
async function callOk(link, method, path, body, timeoutMs) {
  const r = await call(link, method, path, body, timeoutMs);
  if (!r.ok) {
    const err = new Error('HTTP ' + r.status + ': ' + ((r.json && (r.json.message || r.json.error)) || r.text.slice(0, 200)));
    err.httpStatus = r.status;
    throw err;
  }
  return r.json;
}

module.exports = { LINK_KIND, MIGRATION, COLS, linksWith, saveOutcome, call, callOk, isMissingColumn };
