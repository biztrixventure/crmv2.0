const { verifyToken } = require('../config/auth');
const { supabaseAdmin } = require('../config/database');
const logger = require('../utils/logger');
const { runWithContext } = require('../utils/requestContext');
const { ipAccessGate } = require('./ipAccessGate');

// THE SUPPORT AGENT'S FENCE (mig 355). Most list routes scope by naming the
// roles they know (`closer` -> own rows, `fronter` -> own rows) and let every
// OTHER role fall through to the manager branch -- the whole company. A new
// agent-level role therefore inherits manager scope on every route nobody
// thought to teach about it (GET /sales, /transfers, /stats ...). Rather than
// add `support_agent` to dozens of branches and hope none is missed, the role
// is allowed onto a named list of API groups and refused everywhere else. Its
// customer data comes from /api/support, which scopes it to the agent's clients.
const SUPPORT_AGENT_APIS = new Set([
  '/api/support', '/api/auth', '/api/notifications', '/api/push', '/api/presence',
  '/api/feature-flags', '/api/business-config', '/api/branding', '/api/pwa',
  '/api/external-modules', '/api/user-preferences', '/api/chat', '/api/emails',
  '/api/announcements', '/api/marquee', '/api/polls', '/api/events', '/api/scratchpad',
  '/api/training', '/api/quiz', '/api/faqs', '/api/scripts', '/api/zipcode',
  // Customer Lookup: the route itself decides per user (customer_lookup.users),
  // so opening the group grants nothing to an agent nobody switched on.
  '/api/customer-lookup',
]);
const fencedOut = (req) =>
  req.user?.role === 'support_agent' && !SUPPORT_AGENT_APIS.has(req.baseUrl);

const authMiddleware = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ error: 'Missing authorization header' });
    }

    // Signature-verified (JWKS/ES256, or HS256 for legacy projects). Throws —
    // and this handler 401s — on any token we cannot cryptographically verify.
    const token = await verifyToken(authHeader);

    // Get user's current company and role from database
    let userRole = token.role;
    let userCompanyId = token.company_id;

    try {
      // SUPERADMIN check FIRST — env-level superadmins are system-wide.
      // They may have rows in user_company_roles from auto-assign; ignore them.
      // Use case-insensitive comparison + check app_metadata.role as fallback.
      const superadminEmails = (process.env.SUPERADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      const readonlyAdminEmails = (process.env.READONLY_ADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      const tokenEmail = (token.email || '').toLowerCase();
      if (token.app_metadata?.role === 'superadmin' || superadminEmails.includes(tokenEmail)) {
        userRole = 'superadmin';
        userCompanyId = null;
        logger.info('AUTH_MIDDLEWARE', `System superadmin identified: ${token.email}`);
      } else if (token.app_metadata?.role === 'readonly_admin' || readonlyAdminEmails.includes(tokenEmail)) {
        // Env / metadata-driven readonly_admin. No company scope — sees all.
        // readonlyGuard middleware blocks every write regardless of UI state.
        userRole = 'readonly_admin';
        userCompanyId = null;
        logger.info('AUTH_MIDDLEWARE', `System readonly_admin identified: ${token.email}`);
      } else {
        // Regular users — resolve role from active company assignment
        const { data: assignments, error } = await supabaseAdmin
          .from('user_company_roles')
          .select(`
            company_id,
            custom_roles (level)
          `)
          .eq('user_id', token.sub)
          .eq('is_active', true)
          .order('created_at', { ascending: false })
          .limit(1);

        if (!error && assignments && assignments.length > 0) {
          const assignment = assignments[0];
          userCompanyId = assignment.company_id;
          userRole = assignment.custom_roles?.level || token.role;
          logger.info('AUTH_MIDDLEWARE', `Resolved role for user ${token.sub}: ${userRole} in company ${userCompanyId}`);
        } else if (error) {
          logger.warn('AUTH_MIDDLEWARE', `Database query error: ${error.message}`);
        } else {
          logger.warn('AUTH_MIDDLEWARE', `No active company assignments found for user ${token.sub}`);
        }
      }
    } catch (dbErr) {
      logger.warn('AUTH_MIDDLEWARE', `Could not fetch user role from database: ${dbErr.message}`);
      // Fall back to token role
    }

    // Attach user info to request
    req.user = {
      id: token.sub,
      role: userRole,
      company_id: userCompanyId,
      email: token.email,
      iat: token.iat,
      exp: token.exp,
    };

    if (fencedOut(req)) {
      return res.status(403).json({ error: 'Not available for a support agent', code: 'SUPPORT_FENCE' });
    }

    // Everything downstream of here runs "as" this user: every database write
    // made while serving the request carries their id to the mig 313 change
    // record. The id comes from the verified token, never from the client.
    // IP access control (mig 319) runs first -- a no-op while it is switched off.
    runWithContext({ actorId: token.sub, source: 'api' }, () => ipAccessGate(req, res, next));
  } catch (error) {
    console.error('Auth middleware error:', error.message);
    return res.status(401).json({ error: 'Unauthorized' });
  }
};

// Optional: middleware to check if user has specific role
const requireRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    next();
  };
};

module.exports = { authMiddleware, requireRole };
