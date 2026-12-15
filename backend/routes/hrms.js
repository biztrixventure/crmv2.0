// ============================================================================
// routes/hrms.js -- the two doors the HRMS data comes through (mig 371).
//
//   POST /api/hrms/hook/<token>     PUBLIC. The HRMS tells the CRM that
//                                   something changed (employee.*, leave_*).
//                                   No JWT: the credential is the link's own
//                                   token in the URL + an HMAC signature.
//   GET  /api/hrms/people           AUTHED. What the screens show beside a
//                                   person: left / on leave / department.
//
// THE WEBHOOK, exactly as the HRMS signs it:
//   X-HRMS-Timestamp, X-HRMS-Signature: sha256=<hex>
//   hex = HMAC-SHA256("<timestamp>.<raw body>", signing secret)
// over the RAW bytes (server.js keeps them in req.rawBody for this path --
// re-serialised JSON would not match). Constant-time compare; a timestamp
// more than 5 minutes off is refused, so a captured delivery cannot be
// replayed later.
//
// An event is treated as "something changed", never as the change itself: it
// is stored (the event id is the primary key, so a repeat is skipped) and the
// roster pull is nudged. What the CRM believes always comes from re-reading
// the HRMS, so a forged or stale payload cannot plant a fact.
//
// Answers: 404 unknown token, 401 bad signature, 200 for everything else --
// including an event the CRM does nothing with. A 4xx/5xx would make the HRMS
// retry it for a day.
// ============================================================================
const express = require('express');
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/database');
const logger = require('../utils/logger');
const { isMissingTable } = require('../utils/integrations');
const { isMissingColumn, LINK_KIND } = require('../utils/hrmsLinks');
const { nudgePull, peopleStatus } = require('../utils/hrmsPeople');

const TOLERANCE_MS = 5 * 60 * 1000;

/** X-HRMS-Timestamp as milliseconds: unix seconds, unix ms or an ISO time. */
function timestampMs(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  return Date.parse(s);
}

/**
 * Pure. { ok } or { ok:false, reason }. `timestamp` is the header exactly as
 * it arrived: that string is what was signed.
 */
function verifyHrmsSignature({ secret, timestamp, signature, rawBody, now = Date.now() }) {
  if (!secret) return { ok: false, reason: 'no signing secret is saved for this link' };
  if (typeof rawBody !== 'string') return { ok: false, reason: 'no body' };
  const ts = timestampMs(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'missing or unreadable X-HRMS-Timestamp' };
  if (Math.abs(now - ts) > TOLERANCE_MS) return { ok: false, reason: 'timestamp is more than 5 minutes off' };
  const given = String(signature || '').trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return { ok: false, reason: 'missing or malformed X-HRMS-Signature' };
  const want = crypto.createHmac('sha256', secret).update(String(timestamp).trim() + '.' + rawBody, 'utf8').digest('hex');
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(want, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature does not match' };
  return { ok: true };
}

// -- public: the webhook --------------------------------------------------------

const hook = express.Router();

hook.post('/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return res.status(404).json({ error: 'Not found' });
    const { data: link, error } = await supabaseAdmin.from('outgoing_links')
      .select('id, name, enabled, read_people, webhook_secret')
      .eq('kind', LINK_KIND).eq('webhook_token', token).maybeSingle();
    if (error) {
      if (isMissingTable(error) || isMissingColumn(error)) return res.status(404).json({ error: 'Not found' });
      throw new Error(error.message);
    }
    if (!link) return res.status(404).json({ error: 'Not found' });

    const v = verifyHrmsSignature({
      secret: link.webhook_secret,
      timestamp: req.get('x-hrms-timestamp'),
      signature: req.get('x-hrms-signature'),
      rawBody: req.rawBody,
    });
    if (!v.ok) {
      logger.warn('HRMS', `webhook for ${link.name} refused: ${v.reason}`);
      return res.status(401).json({ error: 'Signature check failed' });
    }

    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const type = String(b.type || req.get('x-hrms-event') || '').slice(0, 100);
    const id = String(b.id || req.get('x-hrms-delivery') || '').slice(0, 200);
    if (!link.enabled || !link.read_people) return res.json({ ok: true, ignored: 'this link does not read people' });
    if (!id || !type) return res.json({ ok: true, ignored: 'no event id or type' });

    const occurred = Date.parse(b.occurredAt);
    const { error: e2 } = await supabaseAdmin.from('hrms_events').insert({
      id, link_id: link.id, type, delivery: String(req.get('x-hrms-delivery') || '').slice(0, 200) || null,
      occurred_at: Number.isFinite(occurred) ? new Date(occurred).toISOString() : null,
      payload: b.data && typeof b.data === 'object' ? { entity: b.data.entity ?? null, id: b.data.id ?? null, summary: b.data.summary ?? null } : null,
    });
    if (e2) {
      if (String(e2.code) === '23505') return res.json({ ok: true, duplicate: true });
      throw new Error(e2.message);
    }
    nudgePull();
    return res.json({ ok: true });
  } catch (e) {
    // still 200: the 30-minute pull will catch whatever this event was about
    logger.warn('HRMS', 'webhook error: ' + e.message);
    return res.json({ ok: true, stored: false });
  }
});

// -- authed: what the screens show ------------------------------------------------

const router = express.Router();

const ESTATE = new Set(['superadmin', 'readonly_admin', 'compliance_manager']);
const MANAGERS = new Set(['company_admin', 'operations_manager', 'closer_manager', 'fronter_manager']);

/**
 * GET /api/hrms/people -> { people: [{ user_id, left, on_leave_today,
 * leave_until, upcoming_leave, department, designation, manager_name }] }
 * Estate roles: everyone. A company's managers: the people of their own
 * company. Anyone else: an empty list (the badge simply never shows).
 */
router.get('/people', async (req, res, next) => {
  try {
    const role = req.user && req.user.role;
    if (!ESTATE.has(role) && !MANAGERS.has(role)) return res.json({ people: [] });
    let rows = await peopleStatus();
    if (rows.length && !ESTATE.has(role)) {
      if (!req.user.company_id) return res.json({ people: [] });
      const mine = new Set();
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabaseAdmin.from('user_company_roles').select('user_id')
          .eq('company_id', req.user.company_id).order('user_id').range(from, from + 999);
        if (error) throw new Error(error.message);
        for (const r of data || []) mine.add(r.user_id);
        if (!data || data.length < 1000) break;
      }
      rows = rows.filter((r) => mine.has(r.user_id));
    }
    res.json({ people: rows });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.hook = hook;
module.exports.verifyHrmsSignature = verifyHrmsSignature;
module.exports.timestampMs = timestampMs;
