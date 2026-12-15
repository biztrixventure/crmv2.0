// ============================================================================
// utils/hrmsPeople.js -- who is employed, who left, who is on leave: read FROM
// the HRMS (hr.vertexpakistan.com) into hrms_people (mig 371).
//
// The HRMS is the source of truth; hrms_people is a cache the CRM screens read.
// Off until a superadmin switches "Read people and leave" on for an HR link
// (outgoing_links.read_people). With no such link a run is one small select.
// HRMS_PEOPLE_MINUTES (default 30; 0 = job off).
//
// ONE PULL, per link:
//   GET /api/v1/connect/vicidial/roster?status=all   everyone + their dialer users
//       { data: [{ sipId, name, status: active|pending|inactive, department,
//                  designation, managerSipId, accounts: [{ externalId, context }] }] }
//   GET /api/v1/connect/vicidial/people?ids=...&context=   left / manager / leave
//       { data: [{ externalId, context, found, employee: { sipId, active, leftAt,
//                  manager: { sipId, name }, onLeaveToday, leaveToday: { until },
//                  upcomingLeave: [{ from, to, status }] } }] }
//       The person is NESTED under "employee"; one entry per id asked.
// then each person is matched to the CRM user who holds one of their dialer
// ids (user_profiles.vicidial_agent_ids), the rows are upserted, and anyone
// the roster no longer lists is dropped from the cache.
//
// A WEBHOOK (routes/hrms.js) is only a nudge: "something changed" -> the same
// pull runs a few seconds later. The 30-minute pull is the safety net, so a
// missed event costs at most half an hour.
//
// SOMEONE HR DEACTIVATED WHO STILL HAS A CRM LOGIN is FLAGGED, not disabled:
// the list is shown under Connections -> Outgoing links for a person to act
// on. Disabling the login automatically is a separate switch
// (act_on_deactivation), OFF by default, with three guards that are the whole
// reason it is safe to leave in the code:
//   - never a superadmin or a readonly admin;
//   - never someone ANY HR link still lists as active (rehired, two records);
//   - never more than MAX_AUTO_DISABLE in one pull: a bad roster that marks
//     the floor as "left" disables nobody and says so instead.
// It never switches anyone back ON. That is a person's decision.
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const logger = require('./logger');
const { linksWith, saveOutcome, call, callOk, isMissingColumn } = require('./hrmsLinks');
const { isMissingTable } = require('./integrations');

const ROSTER_PATH = '/api/v1/connect/vicidial/roster?status=all';
const IDS_PER_CALL = 200;          // HRMS allows 500; this keeps the URL short
const PEOPLE_QUERY = '/api/v1/connect/vicidial/people';
const MAX_AUTO_DISABLE = 5;
const PROTECTED_LEVELS = new Set(['superadmin', 'readonly_admin']);
const PAGE = 1000;

function config() {
  const minutes = Number(process.env.HRMS_PEOPLE_MINUTES ?? 30);
  return { minutes: Number.isFinite(minutes) ? minutes : 30 };
}

const upper = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim().toUpperCase());
const text = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, 200));

// -- reading the HRMS answer (pure) ---------------------------------------------

/** The list inside an answer, whatever it is wrapped in. */
function listOf(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return [];
  for (const k of ['people', 'items', 'data', 'employees', 'roster', 'results']) {
    if (Array.isArray(json[k])) return json[k];
  }
  return [];
}

const sipOf = (p) => upper(p && (p.sipId ?? p.sip_id ?? p.externalId ?? p.external_id));

/** HR's word for "works here": an explicit flag first, then the status text. */
function activeOf(p) {
  const s = String(p.status || '').toLowerCase();
  // "pending" = hired, not started: not working yet, but NOT someone who left
  if (s === 'pending') return null;
  if (typeof p.active === 'boolean') return p.active;
  if (s === 'active') return true;
  if (s === 'inactive') return false;
  return null;
}

/**
 * Pure. The /people answer -> Map(upper id -> employee). Entries the HRMS did
 * not find are left out. Each employee is filed under the id that was asked
 * AND under their own SIP id, so the roster row finds them either way.
 */
function employeesOf(json) {
  const out = new Map();
  for (const e of listOf(json)) {
    if (!e || e.found === false) continue;
    const emp = e.employee && typeof e.employee === 'object' ? e.employee : null;
    if (!emp) continue;
    for (const id of [upper(e.externalId), upper(emp.sipId)]) if (id) out.set(id, emp);
  }
  return out;
}

/**
 * Pure. Which dialer user to ask /people about, and under which context: the
 * account that IS the SIP id, else the person's first account. The context is
 * read from the roster, never guessed ("" for most).
 */
function askFor(r) {
  const sip = sipOf(r);
  if (!sip) return null;
  const accounts = (Array.isArray(r.accounts) ? r.accounts : []).filter((a) => a && typeof a === 'object' && a.externalId != null);
  const a = accounts.find((x) => upper(x.externalId) === sip) || accounts[0];
  return a ? { id: String(a.externalId).trim(), context: String(a.context || '') } : { id: sip, context: '' };
}

/**
 * Pure. One roster entry (+ its /people entry when there is one) -> a
 * hrms_people row without link_id / user_id.
 */
function personRow(r, extra) {
  const p = { ...(r || {}), ...(extra || {}) };
  const sip = sipOf(p);
  if (!sip) return null;
  const accounts = [...new Set([sip, ...(Array.isArray(p.accounts) ? p.accounts : []).map((a) => upper(a && typeof a === 'object' ? a.externalId : a))].filter(Boolean))];
  const mgr = p.manager;
  const leave = p.leaveToday && typeof p.leaveToday === 'object' ? p.leaveToday : null;
  return {
    sip_id: sip,
    name: text(p.name),
    status: text(p.status),
    active: activeOf(p),
    left_at: text(p.leftAt),
    department: text(p.department && typeof p.department === 'object' ? p.department.name : p.department),
    designation: text(p.designation && typeof p.designation === 'object' ? p.designation.name : p.designation),
    manager_sip_id: upper(p.managerSipId ?? (mgr && typeof mgr === 'object' ? mgr.sipId : null)),
    manager_name: text(mgr && typeof mgr === 'object' ? mgr.name : mgr),
    accounts,
    on_leave_today: p.onLeaveToday === true,
    leave_until: p.onLeaveToday === true && leave ? text(leave.until) : null,
    leave_today: p.onLeaveToday === true ? leave : null,
    // the HRMS lists approved AND pending requests: only an approved one is leave
    upcoming_leave: Array.isArray(p.upcomingLeave)
      ? p.upcomingLeave.filter((l) => l && String(l.status || '').toLowerCase() === 'approved')
        .map((l) => ({ from: l.from || null, to: l.to || null, days: l.days ?? null, type: l.type || null })).slice(0, 20)
      : null,
  };
}

/** Pure. dialer id -> CRM user, from the profiles. The first holder of an id keeps it. */
function ownerMap(profiles) {
  const owner = new Map();
  for (const p of profiles || []) {
    for (const id of p.vicidial_agent_ids || []) {
      const u = upper(id);
      if (u && !owner.has(u)) owner.set(u, p.user_id);
    }
  }
  return owner;
}

/** Pure. The CRM user a roster row is: the SIP id first, then the other accounts. */
function matchUser(row, owner) {
  for (const id of row.accounts) if (owner.has(id)) return owner.get(id);
  return null;
}

/**
 * Pure. Who the automatic switch may disable.
 *   left        [{ user_id, sip_id }] people HR says left, who are active in the CRM
 *   stillActive Set(user_id) anyone some HR link still lists as active
 *   protectedIds Set(user_id) superadmins and readonly admins
 * More than `max` candidates = refuse the lot: that is a bad roster, not a
 * bad week.
 */
function disableCandidates(left, stillActive, protectedIds, max = MAX_AUTO_DISABLE) {
  const seen = new Set();
  const list = [];
  for (const p of left || []) {
    if (!p.user_id || seen.has(p.user_id)) continue;
    seen.add(p.user_id);
    if (stillActive.has(p.user_id) || protectedIds.has(p.user_id)) continue;
    list.push(p);
  }
  if (list.length > max) return { disable: [], refused: list.length };
  return { disable: list, refused: 0 };
}

// -- reading the CRM ------------------------------------------------------------

async function pageAll(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

async function inChunks(ids, size, fn) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(...(await fn(ids.slice(i, i + size))));
  return out;
}

/** user_id -> { levels:Set } for the people who still have an active CRM assignment. */
async function activeCrmUsers(userIds) {
  const rows = userIds.length
    ? await inChunks(userIds, 150, async (ids) => {
        const { data, error } = await supabaseAdmin.from('user_company_roles')
          .select('user_id, custom_roles(level)').in('user_id', ids).eq('is_active', true);
        if (error) throw new Error(error.message);
        return data || [];
      })
    : [];
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.user_id)) out.set(r.user_id, new Set());
    if (r.custom_roles && r.custom_roles.level) out.get(r.user_id).add(r.custom_roles.level);
  }
  return out;
}

/**
 * Everyone HR says left who can still sign in to the CRM, across every link.
 * This is the FLAG the operator sees; nothing here changes anyone.
 */
async function leftButActive() {
  const { data, error } = await supabaseAdmin.from('hrms_people')
    .select('link_id, sip_id, name, user_id, active, left_at, department, designation').not('user_id', 'is', null);
  if (error) {
    if (isMissingTable(error)) return [];
    throw new Error(error.message);
  }
  const rows = data || [];
  const stillActive = new Set(rows.filter((r) => r.active === true).map((r) => r.user_id));
  const left = rows.filter((r) => r.active === false && !stillActive.has(r.user_id));
  const crm = await activeCrmUsers([...new Set(left.map((r) => r.user_id))]);
  return left.filter((r) => crm.has(r.user_id)).map((r) => ({ ...r, crm_levels: [...crm.get(r.user_id)] }));
}

// -- the automatic switch (off by default) ---------------------------------------

async function autoDisable(link, rows) {
  const mine = rows.filter((r) => r.active === false && r.user_id);
  if (!mine.length) return { disabled: 0 };
  const { data: all, error } = await supabaseAdmin.from('hrms_people').select('user_id, active').not('user_id', 'is', null);
  if (error) throw new Error(error.message);
  const stillActive = new Set((all || []).filter((r) => r.active === true).map((r) => r.user_id));
  const crm = await activeCrmUsers([...new Set(mine.map((r) => r.user_id))]);
  const left = mine.filter((r) => crm.has(r.user_id));
  const protectedIds = new Set(left.filter((r) => [...crm.get(r.user_id)].some((l) => PROTECTED_LEVELS.has(l))).map((r) => r.user_id));
  // the login's own stamp as well: a superadmin need not hold a company role
  for (const r of left) {
    if (protectedIds.has(r.user_id)) continue;
    try {
      const { data } = await supabaseAdmin.auth.admin.getUserById(r.user_id);
      const meta = (data && data.user && data.user.app_metadata) || {};
      if (PROTECTED_LEVELS.has(meta.role) || PROTECTED_LEVELS.has(meta.admin_role)) protectedIds.add(r.user_id);
    } catch { protectedIds.add(r.user_id); }   // cannot tell = do not touch
  }
  const { disable, refused } = disableCandidates(left, stillActive, protectedIds);
  if (refused) {
    logger.warn('HRMS', `${link.name}: HR lists ${refused} people as left who are active in the CRM; more than ${MAX_AUTO_DISABLE} at once is not disabled automatically`);
    return { disabled: 0, refused };
  }
  let disabled = 0;
  for (const p of disable) {
    try {
      const { error: e1 } = await supabaseAdmin.from('user_company_roles').update({ is_active: false }).eq('user_id', p.user_id).eq('is_active', true);
      if (e1) throw new Error(e1.message);
      await supabaseAdmin.auth.admin.updateUserById(p.user_id, { ban_duration: '876000h' });
      await supabaseAdmin.from('module_audit_log').insert({
        module: 'access', company_id: null, table_name: 'user_company_roles', record_id: p.user_id, operation: 'UPDATE',
        changes: { is_active: { old: true, new: false }, reason: 'deactivated in HR', hr_link: link.name, sip_id: p.sip_id },
        changed_by: null, source: 'hrms',
      });
      disabled++;
      logger.info('HRMS', `${link.name}: CRM login disabled for ${p.sip_id} (deactivated in HR)`);
    } catch (e) {
      logger.warn('HRMS', `${link.name}: could not disable ${p.sip_id}: ${e.message}`);
    }
  }
  return { disabled };
}

// -- one pull -------------------------------------------------------------------

async function pullLink(link, owner) {
  const started = new Date().toISOString();
  const roster = listOf(await callOk(link, 'GET', ROSTER_PATH, null, 60_000));
  const sips = [...new Set(roster.map(sipOf).filter(Boolean))];

  // active / manager / leave. A key without leave.view still answers; a key
  // that may not call it at all leaves the roster's own fields in place.
  // One run of calls per CONTEXT, exactly as the roster states it.
  const byContext = new Map();
  for (const r of roster) {
    const ask = askFor(r);
    if (!ask) continue;
    if (!byContext.has(ask.context)) byContext.set(ask.context, []);
    byContext.get(ask.context).push(ask.id);
  }
  const contexts = [...byContext.keys()].filter((c) => c !== '');
  const extra = new Map();
  let peopleNote = null;
  outer:
  for (const [context, ids] of byContext) {
    for (let i = 0; i < ids.length; i += IDS_PER_CALL) {
      const q = PEOPLE_QUERY + '?ids=' + ids.slice(i, i + IDS_PER_CALL).map(encodeURIComponent).join(',') + '&context=' + encodeURIComponent(context);
      const r = await call(link, 'GET', q, null, 60_000);
      if (!r.ok) { peopleNote = 'HTTP ' + r.status + ' on the people read: who left and who is on leave is not known'; break outer; }
      for (const [id, emp] of employeesOf(r.json)) extra.set(id, emp);
    }
  }

  const rows = [];
  for (const r of roster) {
    const ask = askFor(r);
    const row = personRow(r, extra.get(sipOf(r)) || (ask && extra.get(upper(ask.id))));
    if (!row) continue;
    rows.push({ ...row, link_id: link.id, user_id: matchUser(row, owner), seen_at: started, updated_at: started });
  }
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabaseAdmin.from('hrms_people').upsert(rows.slice(i, i + 500), { onConflict: 'link_id,sip_id' });
    if (error) throw new Error(error.message);
  }
  // no longer on the roster = no longer in the cache. Only after a roster that
  // listed somebody: an empty answer must never wipe what the screens show.
  if (rows.length) {
    const { error } = await supabaseAdmin.from('hrms_people').delete().eq('link_id', link.id).lt('seen_at', started);
    if (error) logger.warn('HRMS', 'could not drop people who left the roster: ' + error.message);
  }

  const result = {
    people: rows.length,
    active: rows.filter((r) => r.active === true).length,
    left: rows.filter((r) => r.active === false).length,
    onLeaveToday: rows.filter((r) => r.on_leave_today).length,
    matched: rows.filter((r) => r.user_id).length,
    notInCrm: rows.filter((r) => !r.user_id && r.active !== false).length,
  };
  if (peopleNote) result.note = peopleNote;
  // The figures job sends every dialer id with context "". A non-empty context
  // would need its own calls there: reported, never guessed.
  if (contexts.length) {
    result.contexts = contexts.slice(0, 20);
    logger.warn('HRMS', `${link.name}: the roster holds dialer accounts with a context (${contexts.slice(0, 5).join(', ')}); figures are sent with context "" only`);
  }
  if (link.act_on_deactivation) Object.assign(result, { autoDisable: await autoDisable(link, rows) });
  return result;
}

let _running = false;
let _last = null;
let _statusCache = null;

/** Pull every HR link that has "Read people and leave" on. Safe to call any time. */
async function pullPeopleFromHrms() {
  if (_running) return { skipped: 'already running' };
  _running = true;
  const started = Date.now();
  try {
    const links = await linksWith('read_people');
    if (!links.length) return { skipped: 'no HR link has "Read people and leave" switched on' };
    const owner = ownerMap(await pageAll(() => supabaseAdmin.from('user_profiles').select('user_id, vicidial_agent_ids').order('user_id')));
    const out = [];
    for (const link of links) {
      let result;
      try {
        result = await pullLink(link, owner);
      } catch (e) {
        result = { error: e.message };
        logger.warn('HRMS', 'people pull from ' + link.name + ' failed: ' + e.message);
      }
      await saveOutcome(link.id, { people_run_at: new Date().toISOString(), people_result: result });
      out.push({ id: link.id, name: link.name, result });
    }
    _statusCache = null;
    _last = { at: new Date().toISOString(), ms: Date.now() - started, links: out };
    logger.info('HRMS', 'people pull: ' + out.map((l) => l.name + ' ' + (l.result.error ? 'ERROR ' + l.result.error
      : l.result.people + ' people, ' + l.result.left + ' left, ' + l.result.onLeaveToday + ' on leave, ' + l.result.matched + ' matched')).join(' | '));
    // 30 days of webhook inbox is plenty: the HRMS itself keeps events that long
    supabaseAdmin.from('hrms_events').delete().lt('received_at', new Date(Date.now() - 30 * 86400_000).toISOString())
      .then(() => {}, () => {});
    return _last;
  } finally {
    _running = false;
  }
}

// A webhook says "something changed". Several arrive together (an import, a
// bulk approval), so they share one pull a few seconds later.
let _nudge = null;
function nudgePull(delayMs = 5000) {
  if (_nudge) return;
  _nudge = setTimeout(() => {
    _nudge = null;
    pullPeopleFromHrms().catch((e) => logger.warn('HRMS', 'people pull error: ' + e.message));
  }, delayMs);
  if (_nudge.unref) _nudge.unref();
}

/**
 * What the CRM screens show beside a person: one entry per matched CRM user.
 * The TYPE of leave is not included -- "on leave until Friday" is what a
 * manager needs, "sick leave" is the person's own business. 60 s cache.
 */
async function peopleStatus() {
  if (_statusCache && Date.now() - _statusCache.at < 60_000) return _statusCache.rows;
  const { data, error } = await supabaseAdmin.from('hrms_people')
    .select('user_id, sip_id, active, left_at, department, designation, manager_name, on_leave_today, leave_until, upcoming_leave')
    .not('user_id', 'is', null);
  if (error) {
    if (isMissingTable(error) || isMissingColumn(error)) return [];
    throw new Error(error.message);
  }
  const by = new Map();
  for (const r of data || []) {
    const cur = by.get(r.user_id);
    // two HR records for one person: the active one speaks
    if (cur && cur.active === true && r.active !== true) continue;
    by.set(r.user_id, r);
  }
  const rows = [...by.values()].map((r) => ({
    user_id: r.user_id,
    left: r.active === false,
    left_at: r.active === false ? r.left_at : null,
    department: r.department, designation: r.designation, manager_name: r.manager_name,
    on_leave_today: r.active !== false && !!r.on_leave_today,
    leave_until: r.active !== false && r.on_leave_today ? r.leave_until : null,
    upcoming_leave: r.active === false ? [] : (Array.isArray(r.upcoming_leave) ? r.upcoming_leave : [])
      .map((l) => ({ from: l && (l.from || l.startDate || l.start) || null, to: l && (l.to || l.until || l.endDate || l.end) || null }))
      .filter((l) => l.from || l.to).slice(0, 10),
  }));
  _statusCache = { at: Date.now(), rows };
  return rows;
}

function lastPeoplePull() {
  return { everyMinutes: config().minutes, jobOn: config().minutes > 0, last: _last, running: _running };
}

module.exports = {
  pullPeopleFromHrms, nudgePull, peopleStatus, leftButActive, lastPeoplePull, hrmsPeopleConfig: config,
  // pure, for the tests
  listOf, personRow, ownerMap, matchUser, disableCandidates, activeOf, employeesOf, askFor, MAX_AUTO_DISABLE,
};
