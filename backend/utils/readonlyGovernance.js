// ============================================================================
// readonlyGovernance — the ONE resolver for a readonly_admin's governance:
// which tabs, which companies, which fields (PII/financial), which export
// areas, and whether copying is blocked. Config lives in business_config under
// readonly_admin.* keys (scope 'global'), layered per-user OVER a role-wide
// default template:
//
//   readonly_admin.defaults              = { tabs, flags, companies, export }  (role template)
//   readonly_admin.nav.<uid>       (arr) = allowed tab ids            | absent = parity (all)
//   readonly_admin.flags.<uid>     (obj) = { view_pii, view_financial_data,
//                                            can_export, view_audit_history, no_copy }
//   readonly_admin.companies.<uid> (arr) = allowed company ids        | absent = parity (all)
//   readonly_admin.export.<uid>    (obj) = { <area>: bool }           | absent = parity (all on)
//
// Posture: FULL PARITY, OPT-OUT — an unconfigured RO sees everything a
// superadmin can (minus superadmin-only tabs). A superadmin removes access;
// absence never locks anyone out. Per-user beats role default beats parity.
//
// Enforcement is server-side: readonlyAllowedCompanyIds() + scopeToCompanies()
// isolate data by company; hideFlagsFor() + maskForReadonly() strip fields;
// canExportArea() gates downloads. The SAME resolved blob rides on /auth/me so
// the frontend hides tabs/buttons synchronously (no flash).
// ============================================================================
const cache = require('./cache');
const logger = require('./logger');
const { getConfig } = require('./businessConfig');
const { supabaseAdmin } = require('../config/database');
const { maskRows, maskProfile } = require('./readonlyMask');
const { sanitizeWrites } = require('./readonlyWrites');

const GOV_TTL_MS = 30_000;
const GOV_NS = 'ro_gov';

// Every capability flag + its default. no_copy defaults FALSE (copy allowed) so
// a fresh/existing RO is never locked out on deploy; the rest default TRUE
// (parity — they can see everything until a superadmin opts them out).
const DEFAULT_FLAGS = {
  view_financial_data: true,   // down/monthly payment, revenue rollups
  view_pii:            true,   // customer phone / email / address / name / VIN
  can_export:          true,   // global export kill-switch
  view_audit_history:  true,   // edit_history reveal on drawers
  view_recordings:     true,   // listen to / stream call recordings
  show_readonly_badge: true,   // show the "read-only admin — view only" banner
  show_write_blocked_alert: true, // show the "Read-only account: writes disabled" error when a write is blocked
  no_copy:             false,  // when true → block select/copy/cut/right-click/drag
};
const FLAG_KEYS = Object.keys(DEFAULT_FLAGS);

// Downloadable data areas (dataset slugs matching egress + export buttons).
const EXPORT_AREAS = [
  'sales', 'transfers', 'callbacks', 'customer_profile',
  'numbers', 'data_analyzer', 'company_data', 'chat', 'reviews',
  // Company Reports, the support desk's reports and QA. Without these three a
  // superadmin could not switch those downloads off short of the master switch.
  'reports', 'support', 'qa',
];
// An export names its DATASET; several datasets belong to one switch.
const AREA_OF_DATASET = {
  company_reports: 'reports', support_retention: 'support',
  payouts: 'sales', client_invoices: 'sales', callback_audit: 'callbacks', queue: 'sales',
  users: 'company_data', company_members: 'company_data', customer: 'customer_profile',
};
// Is this dataset switched off in a resolved export config?
function exportAreaOff(exportCfg, dataset) {
  if (!dataset || !exportCfg) return false;
  if (exportCfg[dataset] === false) return true;
  const area = AREA_OF_DATASET[dataset];
  return !!area && exportCfg[area] === false;
}
const allExportOn = () => Object.fromEntries(EXPORT_AREAS.map(a => [a, true]));

function sanitizeFlags(input, base) {
  const out = { ...(base || DEFAULT_FLAGS) };
  if (input && typeof input === 'object') {
    for (const k of FLAG_KEYS) if (k in input) out[k] = !!input[k];
  }
  return out;
}
function sanitizeExport(input, base) {
  const out = { ...(base || allExportOn()) };
  if (input && typeof input === 'object') {
    for (const a of EXPORT_AREAS) if (a in input) out[a] = !!input[a];
  }
  return out;
}
const cleanIds = (v) => Array.isArray(v)
  ? [...new Set(v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
  : null;

// Resolve the merged governance for one RO user. Cached 30s (invalidated on any
// governance write). Returns { nav, flags, companies, export } where nav/companies
// are `null` when unconfigured (= parity/all).
// A vanity role name shown in the RO's own profile/header (e.g. "Super Admin").
// Display-only — never changes the enforced role. Empty/blank = use the real
// "Read-only Admin" label. Capped so it can't overflow the header.
const cleanLabel = (v) => (typeof v === 'string' && v.trim()) ? v.trim().slice(0, 40) : null;

async function resolveGovernance(userId) {
  if (!userId) return { nav: null, flags: { ...DEFAULT_FLAGS }, companies: null, export: allExportOn(), controls: [], display_role_label: null, writes: [] };
  return cache.remember(GOV_NS, userId, GOV_TTL_MS, async () => {
    const [navU, flagsU, compU, expU, controlsU, labelU, writesU, defaults] = await Promise.all([
      getConfig(null, `readonly_admin.nav.${userId}`, null),
      getConfig(null, `readonly_admin.flags.${userId}`, null),
      getConfig(null, `readonly_admin.companies.${userId}`, null),
      getConfig(null, `readonly_admin.export.${userId}`, null),
      getConfig(null, `readonly_admin.controls.${userId}`, null),
      getConfig(null, `readonly_admin.label.${userId}`, null),
      getConfig(null, `readonly_admin.writes.${userId}`, null),
      getConfig(null, 'readonly_admin.defaults', null),
    ]);
    const d = defaults && typeof defaults === 'object' ? defaults : {};
    // flags: DEFAULT ← role-default ← per-user
    const flags = sanitizeFlags(flagsU, sanitizeFlags(d.flags, DEFAULT_FLAGS));
    // export: all-on ← role-default ← per-user
    const exportCfg = sanitizeExport(expU, sanitizeExport(d.export, allExportOn()));
    // nav / companies: per-user ?? role-default ?? null(parity)
    const nav = cleanIds(navU) ?? cleanIds(d.tabs) ?? null;
    const companies = cleanIds(compU) ?? cleanIds(d.companies) ?? null;
    // controls: the list of DISABLED action keys (per-user ?? role-default ?? none).
    // Empty = every action allowed (parity). Frontend hides a button whose key is here.
    const controls = cleanIds(controlsU) ?? cleanIds(d.controls) ?? [];
    // display_role_label: per-user ?? role-default ?? null (use real label).
    const display_role_label = cleanLabel(labelU) ?? cleanLabel(d.label) ?? null;
    // writes: what they may CHANGE (utils/readonlyWrites.js). Per-user, else the
    // role default, else nothing -- the absence of a setting never grants a write.
    const writes = sanitizeWrites(Array.isArray(writesU) ? writesU : d.writes);
    return { nav, flags, companies, export: exportCfg, controls, display_role_label, writes };
  });
}

function invalidateGovernance(userId) {
  if (userId) cache.invalidate(GOV_NS, userId);
  else cache.invalidateNamespace(GOV_NS);
}

const isReadonly = (req) => req?.user?.role === 'readonly_admin';

// The company-id allow-list for a request's actor. null = unrestricted (every
// company) — superadmin, or a readonly_admin whose companies are unconfigured
// (parity). An ARRAY (possibly empty) = strictly those companies only.
async function readonlyAllowedCompanyIds(req) {
  if (!isReadonly(req)) return null;                 // only RO is scoped here
  const gov = await resolveGovernance(req.user.id);
  return Array.isArray(gov.companies) ? gov.companies : null;
}

// Apply an allow-list to a Supabase query builder. null = no filter. An empty
// array = an impossible sentinel so the RO sees nothing (explicit lockout).
const IMPOSSIBLE_ID = '00000000-0000-0000-0000-000000000000';
function scopeToCompanies(query, allowedIds, column = 'company_id') {
  if (!Array.isArray(allowedIds)) return query;
  return query.in(column, allowedIds.length ? allowedIds : [IMPOSSIBLE_ID]);
}

// Is a single company id in scope for this request? (for /:id routes)
function companyInScope(allowedIds, companyId) {
  if (!Array.isArray(allowedIds)) return true;       // unrestricted
  return companyId != null && allowedIds.includes(companyId);
}

// hide-flags for the masker from a resolved governance blob.
const hideFlagsFor = (gov) => ({
  pii:       !(gov?.flags?.view_pii ?? true),
  financial: !(gov?.flags?.view_financial_data ?? true),
});

// Mask an array/single record set (or a customer-profile object) for a request.
// No-op for non-RO or when the RO may see everything.
async function maskForReadonly(data, dataset, req, { isProfile = false } = {}) {
  if (!isReadonly(req)) return data;
  const gov = await resolveGovernance(req.user.id);
  const hide = hideFlagsFor(gov);
  if (!hide.pii && !hide.financial) return data;
  return isProfile ? maskProfile(data, hide) : maskRows(data, hide);
}

// May this RO export the given data area? Global can_export kill-switch first,
// then the per-area toggle. Non-RO always true.
async function canExportArea(req, dataset) {
  if (!isReadonly(req)) return true;
  const gov = await resolveGovernance(req.user.id);
  if (gov.flags.can_export === false) return false;
  if (!dataset) return true;
  return !exportAreaOff(gov.export || {}, dataset);   // absent/true = allowed
}

// A readonly admin READS what a superadmin reads, inside their company scope.
// Routes that test isSuperAdmin() for a read refuse them otherwise (a readonly
// admin has no company assignment). Never use this for a write: readonlyGuard
// refuses those before the route runs, and this must not become a second door.
async function roReadsCompany(req, companyId) {
  if (!isReadonly(req) || !companyId) return false;
  return companyInScope(await readonlyAllowedCompanyIds(req), companyId);
}

// May this RO listen to / stream call recordings? Non-RO always true.
async function canViewRecordings(req) {
  if (!isReadonly(req)) return true;
  const gov = await resolveGovernance(req.user.id);
  return gov.flags.view_recordings !== false;
}

// A readonly admin on a READ request whose companies are not restricted: the
// admin screens that are not filed under one company (announcements, uploads,
// feature flags, the portal list...) open for them. One restricted to named
// companies does NOT pass -- those lists cannot be cut down to their companies,
// so they stay closed rather than leak. Never true for a write.
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
async function roReadsAll(req) {
  if (!isReadonly(req) || !READ_METHODS.has(req.method)) return false;
  return (await readonlyAllowedCompanyIds(req)) === null;
}
// Nothing is hidden from this readonly admin: every company, customer details
// and amounts. Needed where a screen cannot mask (lead search, data analyzer).
async function roUnmasked(req) {
  if (!isReadonly(req)) return false;
  const gov = await resolveGovernance(req.user.id);
  return !Array.isArray(gov.companies) && gov.flags.view_pii !== false && gov.flags.view_financial_data !== false;
}

// ── activity telemetry (fire-and-forget; never throws, never awaited into a
//    response — mirrors egressGuard.logEgress) ──────────────────────────────
async function logReadonlyActivity(entry) {
  try {
    await supabaseAdmin.from('readonly_activity_log').insert({
      user_id:     entry.userId || null,
      role_level:  entry.role || null,
      company_id:  entry.companyId || null,
      action_type: entry.actionType,
      surface:     entry.surface || null,
      dataset:     entry.dataset || null,
      record_id:   entry.recordId != null ? String(entry.recordId) : null,
      http_method: entry.httpMethod || null,
      path:        entry.path || null,
      detail:      entry.detail || null,
      source:      entry.source || 'server',
    });
  } catch (e) {
    logger.warn('RO_ACTIVITY', `log failed: ${e.message}`);
  }
}

async function bulkLogReadonlyActivity(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  try {
    await supabaseAdmin.from('readonly_activity_log').insert(rows);
  } catch (e) {
    logger.warn('RO_ACTIVITY', `bulk log failed: ${e.message}`);
  }
}

module.exports = {
  DEFAULT_FLAGS, FLAG_KEYS, EXPORT_AREAS, allExportOn, sanitizeFlags, sanitizeExport, cleanLabel,
  resolveGovernance, invalidateGovernance, isReadonly,
  readonlyAllowedCompanyIds, scopeToCompanies, companyInScope,
  hideFlagsFor, maskForReadonly, canExportArea, canViewRecordings,
  exportAreaOff, roReadsCompany, roReadsAll, roUnmasked,
  logReadonlyActivity, bulkLogReadonlyActivity,
};
