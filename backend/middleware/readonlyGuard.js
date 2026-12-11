// ============================================================================
// readonlyGuard — blocks every mutation from a readonly_admin.
//
// readonly_admin is meant to inspect the platform without ever changing it.
// Hiding buttons in the UI is cosmetic — the source of truth is here, so a
// devtools-edited request still gets 403'd.
//
// Mount AFTER authMiddleware (req.user must already be populated).
// ============================================================================
const { logReadonlyActivity, resolveGovernance, roUnmasked } = require('../utils/readonlyGovernance');
const { matchWrite } = require('../utils/readonlyWrites');
const { getContext } = require('../utils/requestContext');
const { supabaseAdmin } = require('../config/database');

// A granted write runs as a superadmin, so it must not be a way UP: no handing
// out the two admin roles, no editing the readonly-admin or security settings.
const ADMIN_LEVELS = new Set(['superadmin', 'readonly_admin']);
async function escalates(req, path) {
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  if (path.startsWith('/api/business-config')) {
    const key = String(b.key || path.split('/').pop() || '');
    return /^(readonly_admin|security)\./.test(key) || /\/(readonly_admin|security)\./.test(path);
  }
  if (ADMIN_LEVELS.has(String(b.level || '')) || ADMIN_LEVELS.has(String(b.role_level || ''))) return true;
  const roleIds = [b.role_id, ...(Array.isArray(b.users) ? b.users.map(u => u && u.role_id) : [])].filter(Boolean);
  if (roleIds.length) {
    const { data, error } = await supabaseAdmin.from('custom_roles').select('level').in('id', [...new Set(roleIds)]);
    if (error) return true;                       // cannot tell -> refuse
    if ((data || []).some(r => ADMIN_LEVELS.has(r.level))) return true;
  }
  return false;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Endpoints that must still accept POST/PUT from a readonly_admin to keep them
// usable — session housekeeping + their own profile bits + the activity beacon
// (navigation telemetry the RO reports about themselves). Match by suffix
// against the path the route saw (NOT including the /api/X mount prefix), and
// also by absolute path for things mounted outside a per-resource prefix.
const READ_POSTS = new Set([
  '/api/data-analyzer/query', '/api/data-analyzer/breakdown',
  '/api/data-analyzer/field-values', '/api/data-analyzer/export',
]);
const ALLOWLIST_SUFFIX = [
  '/logout',
  '/refresh',
  '/me',
  '/activity/beacon',   // RO self-reported tab/view/copy telemetry (POST)
];

async function readonlyGuard(req, res, next) {
  if (READ_METHODS.has(req.method)) return next();
  if (req.user?.role !== 'readonly_admin') return next();

  const path = req.originalUrl.split('?')[0];
  if (ALLOWLIST_SUFFIX.some(suf => path.endsWith(suf))) return next();

  // The Data Analyzer asks its questions with POST (the filter is a body), but
  // these four only READ. Without this the tab opened and every result was
  // refused. Only for a readonly admin nothing is hidden from: the analyzer
  // prints customer details and amounts and cannot mask them. send-batch and
  // the presets are real writes and stay refused.
  if (req.method === 'POST' && READ_POSTS.has(path)) {
    try { if (await roUnmasked(req)) return next(); } catch { /* fall through: refuse */ }
  }

  // A write the superadmin ticked for this person (Readonly Admins -> "What
  // they may change"). It runs as a superadmin for this ONE request: the role
  // on the request and the isSuperAdmin() answer both say so, and nothing is
  // remembered afterwards. Anything that fails here falls through to the 403.
  try {
    const need = matchWrite(req.method, path);
    if (need) {
      const gov = await resolveGovernance(req.user.id);
      // Not for someone limited to named companies: a write cannot be cut down
      // to their companies here, so it stays refused.
      if (Array.isArray(gov.writes) && gov.writes.includes(need.key) && !Array.isArray(gov.companies) && !(await escalates(req, path))) {
        const ctx = getContext();
        if (ctx) {
          ctx.superFor = String(req.user.id);
          req.user.acting_readonly = true;
          req.user.role = 'superadmin';
          logReadonlyActivity({
            userId: req.user.id, role: 'readonly_admin', companyId: null,
            actionType: 'granted_write', httpMethod: req.method, path,
            detail: { grant: need.key }, source: 'server',
          });
          return next();
        }
      }
    }
  } catch { /* refuse below */ }

  // Log the blocked write attempt — the highest-value audit signal (exactly
  // what the RO TRIED to change). Fire-and-forget: never await into the 403,
  // never throw. Only runs on the rare mutation path (reads short-circuit
  // above), so it adds zero cost to normal reads.
  logReadonlyActivity({
    userId: req.user.id, role: req.user.role, companyId: req.user.company_id || null,
    actionType: 'blocked_write', httpMethod: req.method, path, source: 'server',
  });

  // The write is ALWAYS blocked (source of truth). The superadmin only controls
  // the wording the RO sees: with show_write_blocked_alert OFF, the response
  // carries a neutral message (no "read-only" tell) and the frontend suppresses
  // the alert entirely. `readonly_write_blocked:true` lets the client recognize
  // this case regardless of the message text. Governance is cached (30s), so the
  // await is effectively free on the rare mutation path.
  let showAlert = true;
  try {
    const gov = await resolveGovernance(req.user.id);
    showAlert = gov?.flags?.show_write_blocked_alert !== false;
  } catch { /* fail safe → show the standard message */ }

  return res.status(403).json({
    error: showAlert ? 'Read-only account: writes are disabled for this role.' : 'Action unavailable.',
    readonly_write_blocked: true,
    show_alert: showAlert,
  });
}

module.exports = { readonlyGuard };
