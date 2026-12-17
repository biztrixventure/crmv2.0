const express = require('express');
const { body, validationResult } = require('express-validator');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { requireRole } = require('../middleware/authMiddleware');
const logger = require('../utils/logger');
const {
  getUserPermissions,
  hasPermission,
  canAssignRole,
  assignUserToCompany,
  getUserRole,
  isSuperAdmin,
  getCompanyTypeLevels,
  ROLE_HIERARCHY,
  invalidateUserPerms,
} = require('../models/helpers');
const { clearFeatureCache } = require('../utils/featureGate');
const { validatePassword, generateSecurePassword } = require('../utils/passwordValidator');
const { restrictNewUser } = require('../utils/ipAccess');

// A VICIdial agent id is the dialer's `user` field: short, alphanumeric, no
// punctuation (WTI1002, ETC0895, TMC100259, 5006). Anything else cannot match a
// dialer event and is therefore worse than blank — it looks mapped while
// silently dropping every transfer and disposition for that agent.
const AGENT_ID_RE = /^[A-Z0-9][A-Z0-9._-]{0,29}$/;
const isValidAgentId = (id) => AGENT_ID_RE.test(id) && !id.includes('@');

// A user can have several dialer agent ids (one per box). Accept a single id or
// a comma/space-separated list → { primary, ids[], rejected[] } (trimmed, de-duped).
//
// GUARD: this used to accept ANY string. Chrome autofill treats the dialer-id
// box on the user form as an email/username field and silently overwrites it
// when an admin opens the profile to edit something else — the saved id then
// became e.g. HAROON@ETC.COM, and that agent's leads stopped reaching the CRM
// entirely (four real profiles were found in this state). Values that cannot
// possibly be a dialer id are now rejected outright rather than stored, so an
// autofill accident can never silently unmap a working agent again.
function parseAgentIds(raw) {
  // Uppercase so matching is case-consistent with the dialer (see migration 121).
  const all = [...new Set(String(raw || '').split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean))];
  const ids = all.filter(isValidAgentId);
  const rejected = all.filter(id => !isValidAgentId(id));
  return { primary: ids[0] || null, ids, rejected };
}
// Reject if any of these ids already belongs to ANOTHER user (checks the single
// column + the array). Returns the clashing id or null. excludeUserId skips self.
async function agentIdClash(ids, excludeUserId) {
  if (!ids.length) return null;
  const list = ids.join(',');
  let { data, error } = await supabaseAdmin.from('user_profiles')
    .select('user_id, vicidial_agent_id, vicidial_agent_ids')
    .or(`vicidial_agent_id.in.(${list}),vicidial_agent_ids.ov.{${list}}`).limit(5);
  if (error && /vicidial_agent_ids|column/i.test(error.message || '')) {  // pre-111: single column only
    ({ data } = await supabaseAdmin.from('user_profiles')
      .select('user_id, vicidial_agent_id').in('vicidial_agent_id', ids).limit(5));
  }
  const row = (data || []).find(r => r.user_id !== excludeUserId);
  if (!row) return null;
  return ids.find(i => i === row.vicidial_agent_id || (row.vicidial_agent_ids || []).includes(i)) || ids[0];
}

const router = express.Router();

// Split a single "Full Name" into first/last: first token is the first name,
// everything after is the last name (single-word names get an empty last name).
// Keeps name handling consistent with the bulk uploader's full-name field.
function splitFullName(full) {
  const parts = String(full || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  return { first_name: parts.shift() || '', last_name: parts.join(' ') };
}

// Auth is applied in server.js — no duplicate middleware here

// ============================================================================
// GET /users - List company users (with filtering)
// ============================================================================
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const { company_id, role_id, search, include_inactive } = req.query;
    const userId = req.user.id;
    let targetCompanyId = company_id || req.user.company_id;
    // Management views pass include_inactive=true so deactivated users stay
    // visible (with a status badge). Dropdowns/pickers omit it and get active only.
    const includeInactive = include_inactive === 'true' || include_inactive === true;

    logger.info('GET_USERS', `Fetching users for company=${targetCompanyId}, roleId=${role_id}, search=${search}, includeInactive=${includeInactive}`, { userId, targetCompanyId, role_id, search });

    try {
      logger.debug('GET_USERS', 'Querying user_company_roles', { company_id: targetCompanyId, includeInactive, role_id });

      let query = supabaseAdmin
        .from("user_company_roles")
        .select(`id,user_id,role_id,is_active,created_at,company_id,custom_roles(id,name,level)`);

      if (!includeInactive) query = query.eq("is_active", true);

      if (targetCompanyId) {
        // Fast path: requesting your OWN company — you're a member by definition,
        // so skip the superadmin + membership lookups entirely.
        if (targetCompanyId !== req.user.company_id) {
          // A non-superadmin may only list users of a company they belong to —
          // otherwise any user could enumerate another tenant's roster. A
          // foreign company they aren't in falls back to their own (no leak, no
          // silent-empty over a stale company_id).
          // A readonly admin lists a company's users like a superadmin, inside
          // the companies their governance allows.
          const superadmin = await isSuperAdmin(userId) || await require('../utils/readonlyGovernance').roReadsCompany(req, targetCompanyId);
          if (!superadmin) {
            const { data: member } = await supabaseAdmin
              .from("user_company_roles")
              .select("id")
              .eq("user_id", userId)
              .eq("company_id", targetCompanyId)
              .eq("is_active", true)
              .limit(1)
              .maybeSingle();
            if (!member) targetCompanyId = req.user.company_id;
          }
        }
        query = query.eq("company_id", targetCompanyId);
      } else {
        // No company filter — only allow superadmin
        const superadmin = await isSuperAdmin(userId) || await require('../utils/readonlyGovernance').roReadsAll(req);
        if (!superadmin) return res.status(400).json({ error: 'company_id required' });
      }

      if (role_id) {
        query = query.eq("role_id", role_id);
        logger.debug('GET_USERS', 'Added role filter', { role_id });
      }

      const { data: ucr, error } = await query;

      if (error) {
        logger.error('GET_USERS', 'user_company_roles query failed', error);
        return res.status(400).json({ error: error.message });
      }

      logger.success('GET_USERS', `Query returned ${ucr?.length || 0} user assignments`, { count: ucr?.length || 0 });

      let users = ucr || [];

      // Fetch user_profiles for these users
      if (users.length > 0) {
        const userIds = users.map(u => u.user_id);
        logger.debug('GET_USERS', `Fetching profiles for ${userIds.length} users`, { userIds });

        // Try the multi-id column (111); fall back if the migration isn't applied.
        let { data: profiles, error: profileError } = await supabaseAdmin
          .from("user_profiles")
          .select("user_id,first_name,last_name,vicidial_agent_id,vicidial_agent_ids")
          .in("user_id", userIds);
        if (profileError && /vicidial_agent_ids|column/i.test(profileError.message || '')) {
          ({ data: profiles, error: profileError } = await supabaseAdmin
            .from("user_profiles")
            .select("user_id,first_name,last_name,vicidial_agent_id")
            .in("user_id", userIds));
        }

        if (profileError) {
          logger.error('GET_USERS', 'Failed to fetch user profiles', profileError);
        } else {
          logger.success('GET_USERS', `Fetched ${profiles?.length || 0} profiles`, { count: profiles?.length || 0 });
        }

        const profileMap = {};
        profiles?.forEach(p => {
          // Surface ALL dialer ids as a comma list so the edit form round-trips them.
          const ids = (p.vicidial_agent_ids && p.vicidial_agent_ids.length) ? p.vicidial_agent_ids : (p.vicidial_agent_id ? [p.vicidial_agent_id] : []);
          profileMap[p.user_id] = { ...p, vicidial_agent_id: ids.join(', ') || null };
        });

        // Fetch emails via getUserById in parallel — listUsers paginates at 1000
        // and silently drops users beyond the first page, causing N/A fallback.
        logger.debug('GET_USERS', `Fetching emails for ${userIds.length} users via getUserById`);

        const authResults = await Promise.allSettled(
          userIds.map(uid => supabaseAdmin.auth.admin.getUserById(uid))
        );

        const emailMap = {};
        authResults.forEach((result, i) => {
          if (result.status === 'fulfilled' && result.value.data?.user?.email) {
            emailMap[userIds[i]] = result.value.data.user.email;
          }
        });

        logger.success('GET_USERS', `Resolved emails for ${Object.keys(emailMap).length}/${userIds.length} users`);

        // Combine all data
        users = users.map(u => ({
          ...u,
          email: emailMap[u.user_id] || 'N/A',
          first_name: profileMap[u.user_id]?.first_name,
          last_name: profileMap[u.user_id]?.last_name,
          vicidial_agent_id: profileMap[u.user_id]?.vicidial_agent_id || null,
        }));

        logger.success('GET_USERS', `Combined data for ${users.length} users`, { total: users.length });
      }

      // Role-hierarchy visibility: only show users with strictly lower authority.
      // Superadmin (0) and readonly_admin (1) see all. Self always excluded.
      const callerLevel = ROLE_HIERARCHY[req.user.role] ?? 999;
      const isPrivilegedViewer = req.user.role === 'superadmin' || req.user.role === 'readonly_admin';
      users = users.filter(u => {
        if (u.user_id === userId) return false; // never show self
        if (isPrivilegedViewer) return true;
        const theirLevel = ROLE_HIERARCHY[u.custom_roles?.level] ?? -1;
        return theirLevel > callerLevel; // strictly lower authority
      });

      // Filter by search term if provided
      if (search) {
        const searchLower = search.toLowerCase();
        const beforeSearch = users.length;
        users = users.filter(
          (u) =>
            u.email?.toLowerCase().includes(searchLower) ||
            u.first_name?.toLowerCase().includes(searchLower) ||
            u.last_name?.toLowerCase().includes(searchLower)
        );
        logger.info('GET_USERS', `Search filter: ${beforeSearch} → ${users.length} users`, { search, beforeCount: beforeSearch, afterCount: users.length });
      }

      logger.success('GET_USERS', `Returning ${users.length} users`, { total: users.length });

      // Drop rows whose role was deleted (custom_roles join returns null) to avoid crashing the map
      const visibleUsers = users.filter(u => u.custom_roles);

      res.json({
        total: visibleUsers.length,
        users: visibleUsers.map((u) => ({
          id: u.id,
          user_id: u.user_id,
          email: u.email,
          first_name: u.first_name,
          last_name: u.last_name,
          role: u.custom_roles.name,
          role_id: u.role_id,
          role_level: u.custom_roles.level,
          company_id: u.company_id,
          is_active: u.is_active,
          created_at: u.created_at,
        })),
      });
    } catch (err) {
      logger.error('GET_USERS', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// GET /users/lookup - lightweight active-user list for the superadmin reassign
// picker. Returns one row per (user, company): { user_id, name, role,
// company_id, company_name }. Superadmin / readonly_admin only.
// ============================================================================
router.get('/lookup', asyncHandler(async (req, res) => {
  if (!['superadmin', 'readonly_admin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  const companyId = req.query.company_id || null;
  let q = supabaseAdmin.from('user_company_roles')
    .select('user_id, company_id, custom_roles(level), companies(name)')
    .eq('is_active', true);
  if (companyId) q = q.eq('company_id', companyId);
  const { data: ucr } = await q;
  const ids = [...new Set((ucr || []).map(r => r.user_id))];
  const names = {};
  if (ids.length) {
    const { data: profs } = await supabaseAdmin.from('user_profiles')
      .select('user_id, first_name, last_name').in('user_id', ids);
    (profs || []).forEach(p => { names[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'User'; });
  }
  const seen = new Set();
  const users = [];
  for (const r of (ucr || [])) {
    const k = `${r.user_id}|${r.company_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    users.push({ user_id: r.user_id, name: names[r.user_id] || 'User', role: r.custom_roles?.level || null, company_id: r.company_id, company_name: r.companies?.name || null });
  }
  users.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  res.json({ users });
}));

// ============================================================================
// GET /users/:id - Get user details
// ============================================================================
// ============================================================================
// GET /users/full/:userId — 360° per-user record for the User Control Center.
// Superadmin-only, READ-ONLY. Returns the user's account/auth meta + profile +
// EVERY user_company_roles assignment, each assignment shaped IDENTICALLY to a
// GET /users list row (id=ucr.id, user_id, role, role_id, role_level,
// company_id, company_name, is_active, …) so the existing embeddable panels
// (UserPermissionsPanel, UserRecordViewsPanel, UserForm) work unchanged when
// fed one assignment. This is the backbone loader — all WRITES still go through
// the existing audited per-user endpoints.
// ============================================================================
router.get('/full/:userId', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  const { userId } = req.params;

  // Profile (name, avatar, dialer ids) — tolerate pre-111 (no vicidial_agent_ids).
  let { data: profile } = await supabaseAdmin
    .from('user_profiles')
    .select('user_id,first_name,last_name,avatar_url,vicidial_agent_id,vicidial_agent_ids')
    .eq('user_id', userId).maybeSingle();
  if (!profile) {
    ({ data: profile } = await supabaseAdmin
      .from('user_profiles')
      .select('user_id,first_name,last_name,avatar_url,vicidial_agent_id')
      .eq('user_id', userId).maybeSingle());
  }
  const dialerIds = (profile?.vicidial_agent_ids && profile.vicidial_agent_ids.length)
    ? profile.vicidial_agent_ids
    : (profile?.vicidial_agent_id ? [profile.vicidial_agent_id] : []);

  // Auth meta (email, created, last sign-in).
  let auth = {};
  try {
    const { data: a } = await supabaseAdmin.auth.admin.getUserById(userId);
    if (a?.user) auth = {
      email: a.user.email, created_at: a.user.created_at, last_sign_in_at: a.user.last_sign_in_at,
      // Env-bootstrapped admins have NO user_company_roles row, so the
      // assignment-derived is_active below would call them Inactive. The stamp
      // is what actually grants them access — carry it.
      admin_role: a.user.app_metadata?.role || null,
    };
  } catch (e) {
    logger.warn('GET_USER_FULL', 'auth lookup failed', { userId, err: e.message });
  }

  // Every assignment (all companies), shaped like a GET /users row.
  const { data: ucr, error } = await supabaseAdmin
    .from('user_company_roles')
    .select('id,user_id,role_id,company_id,is_active,created_at,custom_roles(id,name,level),companies(name)')
    .eq('user_id', userId)
    .order('created_at', { ascending: true });
  if (error) return res.status(400).json({ error: error.message });

  const dialerJoined = dialerIds.join(', ') || null;
  const assignments = (ucr || []).map(u => ({
    id: u.id,
    user_id: u.user_id,
    email: auth.email || 'N/A',
    first_name: profile?.first_name || null,
    last_name: profile?.last_name || null,
    role: u.custom_roles?.name || null,
    role_id: u.role_id,
    role_level: u.custom_roles?.level || null,
    company_id: u.company_id,
    company_name: u.companies?.name || null,
    is_active: u.is_active,
    created_at: u.created_at,
    vicidial_agent_id: dialerJoined,
  }));

  // "Primary" = newest active assignment (mirrors auth.js /me derivation).
  const activeAssignments = assignments.filter(a => a.is_active);
  const primary = [...activeAssignments].sort((x, y) => new Date(y.created_at) - new Date(x.created_at))[0]
    || assignments[0] || null;

  res.json({
    account: {
      user_id: userId,
      email: auth.email || 'N/A',
      first_name: profile?.first_name || null,
      last_name: profile?.last_name || null,
      full_name: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || null,
      avatar_url: profile?.avatar_url || null,
      created_at: auth.created_at || null,
      last_sign_in_at: auth.last_sign_in_at || null,
      vicidial_agent_ids: dialerIds,
      vicidial_agent_id: dialerJoined,
      // An env-stamped admin is active by virtue of the stamp, with zero
      // assignments — without this they render "Inactive" in the Control Center.
      is_active: activeAssignments.length > 0 || !!auth.admin_role,
      admin_role: auth.admin_role || null,
    },
    assignments,
    primary_assignment_id: primary?.id || null,
  });
}));

// ============================================================================
// GET /users/admin-accounts — the superadmin / readonly_admin roster.
//
// These accounts are INVISIBLE to GET /users. That list is driven by
// user_company_roles, and an env-bootstrapped admin has zero rows there
// (verified live: 0 assignments for all 5 admin accounts). So the User Control
// Center's company→role directory could never reach them — which is precisely
// why nobody could fix the nameless-superadmin problem from the UI.
//
// Rows are shaped like a GET /users row (user_id, first_name, last_name, email,
// role_level, is_active) so UserDirectory renders them with the same card and
// hands the same user_id to /users/full/:userId. No new frontend shape.
// ============================================================================
router.get('/admin-accounts', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  const envList = (name) => new Set(
    (process.env[name] || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
  );
  const superEnv = envList('SUPERADMIN_EMAIL');
  const roEnv    = envList('READONLY_ADMIN_EMAIL');

  const { data: authData, error: authErr } = await supabaseAdmin.auth.admin.listUsers({ perPage: 1000 });
  if (authErr) return res.status(500).json({ error: authErr.message });

  const admins = (authData?.users || []).filter(u => {
    if (u.app_metadata?.portal_client) return false;   // external client login — not staff
    const e = (u.email || '').toLowerCase();
    const stamped = u.app_metadata?.role;
    return stamped === 'superadmin' || stamped === 'readonly_admin' || superEnv.has(e) || roEnv.has(e);
  });
  if (!admins.length) return res.json({ users: [], count: 0 });

  const { data: profs } = await supabaseAdmin
    .from('user_profiles').select('user_id, first_name, last_name')
    .in('user_id', admins.map(u => u.id));
  const byId = Object.fromEntries((profs || []).map(p => [p.user_id, p]));

  const users = admins.map(u => {
    const e = (u.email || '').toLowerCase();
    const p = byId[u.id] || {};
    const level = (u.app_metadata?.role === 'superadmin' || superEnv.has(e)) ? 'superadmin' : 'readonly_admin';
    return {
      user_id:      u.id,
      email:        u.email,
      first_name:   p.first_name || null,
      last_name:    p.last_name || null,
      role_level:   level,
      role:         level === 'superadmin' ? 'Super Admin' : 'Readonly Admin',
      company_id:   null,
      company_name: null,
      is_active:    true,
      via_env:      superEnv.has(e) || roEnv.has(e),
      // The whole point of this endpoint: surface who is still missing the row.
      has_profile:  !!byId[u.id],
      created_at:   u.created_at,
      last_sign_in_at: u.last_sign_in_at || null,
    };
  }).sort((a, b) =>
    (a.role_level === b.role_level ? 0 : a.role_level === 'superadmin' ? -1 : 1)
    || (a.first_name || a.email || '').localeCompare(b.first_name || b.email || ''));

  res.json({ users, count: users.length });
}));

// ============================================================================
// PUT /users/:userId/display-name — set the name a user renders as, everywhere.
//
// Keyed on the AUTH user id, not an assignment id, which is the entire reason
// this exists alongside PUT /users/:id. That route resolves the target through
// user_company_roles and then `.update()`s user_profiles — so for an account
// with no assignment it 404s, and for an account with no profile row it would
// silently update zero rows. Both are exactly the superadmin case.
//
// Upsert, so this CREATES the row when it's missing rather than no-opping.
// Superadmin-only (one superadmin names every admin account).
// ============================================================================
router.put('/:userId/display-name', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  const { userId } = req.params;

  // Accept either full_name or first/last, same contract as PUT /users/:id.
  let first = String(req.body?.first_name || '').trim();
  let last  = String(req.body?.last_name || '').trim();
  if (req.body?.full_name !== undefined && String(req.body.full_name).trim()) {
    ({ first_name: first, last_name: last } = splitFullName(req.body.full_name));
  }
  if (!first) return res.status(400).json({ error: 'A first name is required.' });
  if (first.length > 60 || last.length > 60) {
    return res.status(400).json({ error: 'Name is too long (60 characters max per field).' });
  }

  // The target must be a real auth user, and must not be a client-portal login:
  // user_profiles drives the chat directory and the mail recipient picker, so a
  // row here would make an external client searchable and mailable by staff.
  let target;
  try {
    const { data } = await supabaseAdmin.auth.admin.getUserById(userId);
    target = data?.user;
  } catch (e) {
    logger.warn('SET_DISPLAY_NAME', 'auth lookup failed', { userId, err: e.message });
  }
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.app_metadata?.portal_client) {
    return res.status(400).json({ error: 'Client-portal logins do not have a CRM display name.' });
  }

  const { error: upErr } = await supabaseAdmin.from('user_profiles').upsert({
    user_id: userId, first_name: first, last_name: last || null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' });
  if (upErr) return res.status(500).json({ error: upErr.message });

  // Mirror into auth user_metadata so the invite/create paths (which read it)
  // and ensureAdminProfiles on a future boot agree with what's displayed.
  try {
    await supabaseAdmin.auth.admin.updateUserById(userId, {
      user_metadata: { ...(target.user_metadata || {}), first_name: first, last_name: last || '' },
    });
  } catch (e) { logger.warn('SET_DISPLAY_NAME', `metadata mirror failed: ${e.message}`); }

  logger.success('SET_DISPLAY_NAME', `Set display name for ${target.email} → "${[first, last].filter(Boolean).join(' ')}"`, { userId, by: req.user.id });
  res.json({
    user_id: userId,
    first_name: first,
    last_name: last || null,
    full_name: [first, last].filter(Boolean).join(' '),
  });
}));

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    logger.debug('GET_USER_BY_ID', `Fetching user details`, { id });

    try {
      const { data, error } = await supabaseAdmin
        .from("user_company_roles")
        .select(`id,user_id,role_id,company_id,is_active,created_at,custom_roles(id,name,level)`)
        .eq("id", id)
        .single();

      if (error || !data) {
        logger.error('GET_USER_BY_ID', `User not found`, error || new Error('No data returned'));
        return res.status(404).json({ error: "User not found" });
      }

      logger.success('GET_USER_BY_ID', `Found user assignment`, { id, user_id: data.user_id });

      // Fetch user profile
      logger.debug('GET_USER_BY_ID', `Fetching user profile`, { user_id: data.user_id });
      let { data: profile } = await supabaseAdmin
        .from("user_profiles")
        .select("first_name,last_name,avatar_url,vicidial_agent_id,vicidial_agent_ids")
        .eq("user_id", data.user_id)
        .single();
      if (!profile) {
        // Fallback if 111 (vicidial_agent_ids) isn't applied yet.
        ({ data: profile } = await supabaseAdmin
          .from("user_profiles")
          .select("first_name,last_name,avatar_url,vicidial_agent_id")
          .eq("user_id", data.user_id)
          .single());
      }

      if (profile) {
        logger.success('GET_USER_BY_ID', `Found user profile`, { first_name: profile.first_name, last_name: profile.last_name });
      } else {
        logger.warn('GET_USER_BY_ID', `No profile found for user`, { user_id: data.user_id });
      }

      // Fetch email via getUserById — targeted, no pagination issues
      let email = 'N/A';
      try {
        logger.debug('GET_USER_BY_ID', `Fetching email from auth`, { user_id: data.user_id });
        const { data: authUserData, error: authUserError } = await supabaseAdmin.auth.admin.getUserById(data.user_id);
        if (authUserData?.user?.email) {
          email = authUserData.user.email;
          logger.success('GET_USER_BY_ID', `Found auth user email`, { email });
        } else {
          logger.warn('GET_USER_BY_ID', `Auth user not found`, { user_id: data.user_id, error: authUserError?.message });
        }
      } catch (emailErr) {
        logger.error('GET_USER_BY_ID', 'Error fetching user email', emailErr);
      }

      logger.success('GET_USER_BY_ID', `Returning user details`, { id, email, role: data.custom_roles.name });

      res.json({
        id: data.id,
        user_id: data.user_id,
        email: email,
        first_name: profile?.first_name,
        last_name: profile?.last_name,
        vicidial_agent_id: ((profile?.vicidial_agent_ids && profile.vicidial_agent_ids.length) ? profile.vicidial_agent_ids.join(', ') : profile?.vicidial_agent_id) || null,
        role: data.custom_roles.name,
        role_level: data.custom_roles.level,
        company_id: data.company_id,
        is_active: data.is_active,
        created_at: data.created_at,
      });
    } catch (err) {
      logger.error('GET_USER_BY_ID', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// POST /users/bulk - Bulk create users (superadmin only)
// Body: { users: [{first_name,last_name,email,password}], role_id, company_id }
// ============================================================================
router.post('/bulk', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Bulk upload requires superadmin role' });
  }

  const { users, role_id, company_id } = req.body;
  const requestingUserId = req.user.id;

  if (!Array.isArray(users) || users.length === 0)
    return res.status(400).json({ error: 'users array is required and must not be empty' });
  if (!role_id)    return res.status(400).json({ error: 'role_id is required' });
  if (!company_id) return res.status(400).json({ error: 'company_id is required' });
  if (users.length > 200)
    return res.status(400).json({ error: 'Maximum 200 users per batch' });

  // Verify role belongs to company
  const { data: role, error: roleErr } = await supabaseAdmin
    .from('custom_roles').select('id,level,name').eq('id', role_id).single();
  if (roleErr || !role) return res.status(400).json({ error: 'Role not found' });

  const results = [];

  for (const u of users) {
    const email = (u.email || '').trim().toLowerCase();
    try {
      const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
        email,
        password: u.password,
        email_confirm: true,
      });

      if (authError || !authData?.user) {
        results.push({ email, success: false, error: authError?.message || 'Auth creation failed' });
        continue;
      }

      const authUserId = authData.user.id;
      await restrictNewUser(authUserId, requestingUserId);   // new logins: global IP rules only

      await supabaseAdmin.from('user_profiles').insert({
        user_id: authUserId,
        first_name: (u.first_name || '').trim(),
        last_name:  (u.last_name  || '').trim(),
        theme_preference: 'light',
      });

      const { error: assignError } = await supabaseAdmin.from('user_company_roles').insert({
        user_id:     authUserId,
        company_id,
        role_id,
        assigned_by: requestingUserId,
        is_active:   true,
      });

      if (assignError) {
        results.push({ email, success: false, error: assignError.message });
      } else {
        results.push({ email, success: true });
      }
    } catch (err) {
      results.push({ email, success: false, error: err.message });
    }
  }

  const succeeded = results.filter(r => r.success).length;
  const failed    = results.filter(r => !r.success).length;

  logger.info('BULK_CREATE_USERS', `${succeeded} created, ${failed} failed`, { company_id, role_id });
  res.json({ message: `${succeeded} users created, ${failed} failed`, succeeded, failed, results });
}));

// ============================================================================
// POST /users - Create new user (Admin only)
// ============================================================================
// require_verification: true  → sends invite email, user must click to activate
//                      false → creates immediately with email+password (no email needed)
// ============================================================================
router.post(
  "/",
  [
    body("email").isEmail().normalizeEmail(),
    // Accept a single full_name OR explicit first_name/last_name (for the bulk
    // user CSV and any API caller). Required-ness is enforced in the handler.
    body("full_name").optional().trim(),
    body("first_name").optional().trim(),
    body("last_name").optional().trim(),
    body("role_id").optional({ nullable: true }).isUUID().withMessage('role_id must be a valid UUID'),
    body("company_id").isUUID().optional(),
    body("password").optional().isLength({ min: 8 }),
    body("require_verification").optional().isBoolean(),
    body("vicidial_agent_id").optional({ nullable: true }).trim(),
  ],
  asyncHandler(async (req, res) => {
    logger.debug('CREATE_USER', 'POST /users request received', { email: req.body.email, full_name: req.body.full_name, role_id: req.body.role_id, require_verification: req.body.require_verification });

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      logger.error('CREATE_USER', 'Validation failed', new Error(JSON.stringify(errors.array())));
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { email, role_id, company_id, password, require_verification } = req.body;
    // Optional VICIdial dialer agent id (maps dialer dispositions → this user).
    const { primary: vicidialAgentId, ids: vicidialAgentIds, rejected: agentRejected } = parseAgentIds(req.body.vicidial_agent_id);
    if (agentRejected.length) {
      return res.status(400).json({
        error: `Not a valid VICIdial agent id: ${agentRejected.join(', ')}. Use the dialer login (e.g. ETC0895 or 5006) — an email address is usually the browser autofilling this box.`,
      });
    }
    // Derive first/last from full_name when provided; fall back to explicit fields.
    let { first_name, last_name } = req.body.full_name
      ? splitFullName(req.body.full_name)
      : { first_name: (req.body.first_name || '').trim(), last_name: (req.body.last_name || '').trim() };
    if (!first_name) {
      return res.status(400).json({ error: "Full name is required" });
    }
    const needsVerification = require_verification === true || require_verification === 'true';
    const userId = req.user.id;
    const userCompanyId = company_id || req.user.company_id;

    logger.info('CREATE_USER', `Creating user in company`, { email, first_name, last_name, role_id, userCompanyId, password_provided: !!password, company_source: company_id ? 'admin-specified' : 'user-primary' });

    try {
      // Validate password if provided, otherwise will generate secure one
      let finalPassword = password;
      let passwordSource = 'auto-generated';

      if (password) {
        logger.debug('CREATE_USER', 'Validating admin-provided password');
        const passwordValidation = validatePassword(password);
        if (!passwordValidation.valid) {
          logger.error('CREATE_USER', 'Password validation failed', new Error(passwordValidation.error));
          return res.status(400).json({ error: passwordValidation.error });
        }
        passwordSource = 'admin-provided';
        logger.success('CREATE_USER', 'Password validation successful');
      } else {
        logger.debug('CREATE_USER', 'Generating secure password for user');
        finalPassword = generateSecurePassword();
        logger.success('CREATE_USER', 'Secure password generated');
      }

      // Check if user has permission to create users
      logger.debug('CREATE_USER', 'Checking permissions', { userId, userCompanyId });
      const hasPermissionT = await hasPermission(userId, userCompanyId, "create_user");
      logger.success('CREATE_USER', `Permission check result: ${hasPermissionT}, role: ${req.user.role}`);

      if (!hasPermissionT && req.user.role !== "superadmin") {
        logger.error('CREATE_USER', 'Permission denied', new Error('User does not have create_user permission'));
        return res.status(403).json({ error: "You don't have permission to create users" });
      }

      // Validate company assignment based on user role
      if (company_id) {
        logger.info('CREATE_USER', 'Validating company assignment', { user_role: req.user.role, requested_company_id: company_id, user_company_id: req.user.company_id });

        if (req.user.role !== 'superadmin' && company_id !== req.user.company_id) {
          logger.error('CREATE_USER', 'Permission denied - cannot assign to different company', new Error('Non-superadmin cannot assign to different company'));
          return res.status(403).json({ error: "Can only assign users to your own company" });
        }

        logger.success('CREATE_USER', 'Company assignment validated');
      }

      // Verify role exists and user can assign it (only if role_id provided)
      if (role_id) {
        logger.debug('CREATE_USER', 'Verifying role exists', { role_id });
        const { data: role, error: roleError } = await supabaseAdmin
          .from("custom_roles")
          .select("level")
          .eq("id", role_id)
          .single();

        if (roleError || !role) {
          logger.error('CREATE_USER', 'Role not found', roleError || new Error('No role data'));
          return res.status(400).json({ error: "Role not found" });
        }

        logger.success('CREATE_USER', `Role verified`, { role_id, level: role.level });

        logger.debug('CREATE_USER', 'Checking role hierarchy', { userId, userCompanyId, targetRoleLevel: role.level, isSuperAdmin: req.user.role === 'superadmin' });

        let canAssign = req.user.role === 'superadmin';
        if (!canAssign) {
          canAssign = await canAssignRole(userId, userCompanyId, role.level);
        }
        logger.success('CREATE_USER', `Hierarchy check: ${canAssign}`);

        if (!canAssign) {
          logger.error('CREATE_USER', 'Cannot assign role due to hierarchy', new Error('Role level too high'));
          return res.status(403).json({
            error: "Cannot assign role with same or higher authority than yours",
          });
        }

        // Validate role level is compatible with company type
        if (userCompanyId) {
          const { data: co } = await supabaseAdmin
            .from('companies').select('company_type').eq('id', userCompanyId).single();
          if (co?.company_type) {
            const allowed = getCompanyTypeLevels(co.company_type);
            if (!allowed.includes(role.level)) {
              return res.status(400).json({
                error: `Role level "${role.level}" is not valid for a ${co.company_type} company. Allowed levels: ${allowed.join(', ')}`,
              });
            }
          }
        }
      }

      // VICIdial agent id is UNIQUE per user — reject a duplicate up front so we
      // don't create an orphan auth user whose profile insert then fails.
      if (vicidialAgentIds.length) {
        const clash = await agentIdClash(vicidialAgentIds, null);
        if (clash) {
          return res.status(400).json({ error: `VICIdial Agent ID "${clash}" is already assigned to another user.` });
        }
      }

      // Create user in Supabase Auth
      // - require_verification=true  → invite email sent, user clicks link to activate
      // - require_verification=false → created immediately, password works right away
      logger.debug('CREATE_USER', 'Creating auth user in Supabase', { email, password_source: passwordSource, needsVerification });

      let authUser, authError;

      if (needsVerification) {
        // Invite flow: Supabase sends magic link — no password yet
        const { data, error } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
          data: { first_name, last_name },
        });
        authUser = data;
        authError = error;
        passwordSource = 'invite-sent';
      } else {
        // Direct create: immediately active, no email click required
        const { data, error } = await supabaseAdmin.auth.admin.createUser({
          email,
          password: finalPassword,
          email_confirm: true,  // mark confirmed — no verification step
        });
        authUser = data;
        authError = error;
      }

      if (authError || !authUser?.user) {
        logger.error('CREATE_USER', 'Failed to create auth user', authError || new Error('No user data returned'));
        return res.status(400).json({ error: authError?.message || "Failed to create user" });
      }

      logger.success('CREATE_USER', `Auth user created`, { user_id: authUser.user.id, email, password_source: passwordSource, needsVerification });

      // New logins start IP-restricted: the global allow rules only.
      await restrictNewUser(authUser.user.id, req.user?.id);

      // Create user profile
      logger.debug('CREATE_USER', 'Creating user profile', { user_id: authUser.user.id });
      const baseProfile = { user_id: authUser.user.id, first_name, last_name, theme_preference: "light" };
      let profileResult = await supabaseAdmin.from("user_profiles").insert({
        ...baseProfile,
        ...(vicidialAgentId ? { vicidial_agent_id: vicidialAgentId, vicidial_agent_ids: vicidialAgentIds } : {}),
      });
      if (profileResult.error && /vicidial_agent_ids|column/i.test(profileResult.error.message || '')) {  // pre-111 fallback
        profileResult = await supabaseAdmin.from("user_profiles").insert({
          ...baseProfile,
          ...(vicidialAgentId ? { vicidial_agent_id: vicidialAgentId } : {}),
        });
      }

      logger.success('CREATE_USER', `User profile created`, { user_id: authUser.user.id });

      // Assign user to company with role (only if role_id provided)
      let assignmentId = null;   // surfaced in the response so the UI can set per-user access right after creation
      if (role_id && userCompanyId) {
        logger.debug('CREATE_USER', 'Assigning user to company', { user_id: authUser.user.id, company_id: userCompanyId, role_id });
        const { data: assignment, error: assignError } = await supabaseAdmin
          .from("user_company_roles")
          .insert({
            user_id: authUser.user.id,
            company_id: userCompanyId,
            role_id,
            assigned_by: userId,
            is_active: true,
          })
          .select()
          .single();

        if (assignError) {
          logger.error('CREATE_USER', 'Failed to assign user to company', assignError);
          return res.status(400).json({ error: assignError.message });
        }
        assignmentId = assignment.id;

        logger.success('CREATE_USER', `User created and assigned successfully`, { user_id: authUser.user.id, assignment_id: assignment.id, password_source: passwordSource });
      } else {
        logger.success('CREATE_USER', `User created without company assignment`, { user_id: authUser.user.id, password_source: passwordSource });
      }

      res.status(201).json({
        message: needsVerification
          ? `Invitation sent to ${email}. User must verify email before logging in.`
          : `User created successfully. They can log in immediately with the provided password.`,
        require_verification: needsVerification,
        user: {
          id: authUser.user.id,
          email: authUser.user.email,
          first_name,
          last_name,
          company_id: userCompanyId,
          role_id,
          assignment_id: assignmentId,
        },
      });
    } catch (err) {
      logger.error('CREATE_USER', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// PUT /users/:id - Update user (Admin or self)
// ============================================================================
router.put(
  "/:id",
  [
    body("full_name").trim().optional(),
    body("first_name").trim().optional(),
    body("last_name").trim().optional(),
    // checkFalsy: an edit form that submits an empty role_id/company_id (the row
    // didn't carry one) must be treated as "not provided", NOT validated as a
    // UUID — otherwise the whole details update 400s ("Validation failed"),
    // which (when chained) also blocked the password reset for managers.
    body("role_id").optional({ checkFalsy: true }).isUUID(),
    body("is_active").isBoolean().optional(),
    body("company_id").optional({ checkFalsy: true }).isUUID(), // reassignment (superadmin only, enforced below)
    body("vicidial_agent_id").optional({ nullable: true }).trim(),
  ],
  asyncHandler(async (req, res) => {
    logger.debug('UPDATE_USER', 'PUT /users/:id request received', { id: req.params.id, body: req.body });
    // A single full_name overrides first/last for the profile update.
    if (req.body.full_name !== undefined && String(req.body.full_name).trim()) {
      const split = splitFullName(req.body.full_name);
      req.body.first_name = split.first_name;
      req.body.last_name  = split.last_name;
    }

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      logger.error('UPDATE_USER', 'Validation failed', new Error(JSON.stringify(errors.array())));
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { id } = req.params;
    const { first_name, last_name, role_id, is_active, company_id } = req.body;
    // VICIdial dialer agent id — present key means "set it" (empty = clear).
    const hasAgentField = Object.prototype.hasOwnProperty.call(req.body, 'vicidial_agent_id');
    const agentParsed = hasAgentField ? parseAgentIds(req.body.vicidial_agent_id) : null;
    // Refuse a value that cannot be a dialer id instead of overwriting a good
    // mapping with it — this is the exact path Chrome autofill took when it
    // replaced working agent ids with the admin's email address.
    if (agentParsed && agentParsed.rejected.length) {
      return res.status(400).json({
        error: `Not a valid VICIdial agent id: ${agentParsed.rejected.join(', ')}. Use the dialer login (e.g. ETC0895 or 5006) — an email address is usually the browser autofilling this box.`,
      });
    }
    const vicidialAgentId  = hasAgentField ? agentParsed.primary : undefined;
    const vicidialAgentIds = hasAgentField ? agentParsed.ids : undefined;
    const userId = req.user.id;

    logger.info('UPDATE_USER', `Updating user`, { id, userId, updates: { first_name, last_name, role_id, is_active, company_id } });

    try {
      // Get the target user assignment
      logger.debug('UPDATE_USER', 'Fetching target user assignment', { id });
      const { data: targetAssignment, error: fetchError } = await supabaseAdmin
        .from("user_company_roles")
        .select("*, custom_roles(level)")
        .eq("id", id)
        .single();

      if (fetchError || !targetAssignment) {
        logger.error('UPDATE_USER', 'User assignment not found', fetchError || new Error('No data returned'));
        return res.status(404).json({ error: "User assignment not found" });
      }

      logger.success('UPDATE_USER', `Found user assignment`, { id, user_id: targetAssignment.user_id });

      // Hierarchy guard: cannot edit users with equal or higher authority (self-edit exempt)
      if (req.user.role !== 'superadmin' && userId !== targetAssignment.user_id) {
        const myLevel    = ROLE_HIERARCHY[req.user.role] ?? 999;
        const theirLevel = ROLE_HIERARCHY[targetAssignment.custom_roles?.level] ?? -1;
        if (theirLevel <= myLevel) {
          logger.error('UPDATE_USER', 'Hierarchy violation — target has equal or higher authority', new Error('Hierarchy check failed'));
          return res.status(403).json({ error: 'Cannot edit users with equal or higher authority than yours' });
        }
      }

      // Check permissions
      logger.debug('UPDATE_USER', 'Checking edit permissions', { userId, company_id: targetAssignment.company_id, isSuperAdmin: req.user.role === 'superadmin' });
      const hasEditPerm = await hasPermission(userId, targetAssignment.company_id, "edit_user");
      logger.success('UPDATE_USER', `Permission check: ${hasEditPerm}, isSuperAdmin: ${req.user.role === 'superadmin'}, isSelf: ${userId === targetAssignment.user_id}`);

      // Allow if: SuperAdmin OR has edit_user permission OR editing self
      if (req.user.role !== 'superadmin' && !hasEditPerm && userId !== targetAssignment.user_id) {
        logger.error('UPDATE_USER', 'Permission denied', new Error('User lacks edit_user permission and is not self'));
        return res.status(403).json({ error: "You don't have permission to edit this user" });
      }

      // Only a superadmin may move a user to a DIFFERENT company. Without this a
      // non-superadmin — including via self-edit, which intentionally skips the
      // edit_user check above — could set company_id to any tenant and carry
      // their role's access into it (cross-tenant escalation).
      if (company_id && company_id !== targetAssignment.company_id && req.user.role !== 'superadmin') {
        logger.error('UPDATE_USER', 'Blocked cross-company move by non-superadmin', new Error('company_id change denied'));
        return res.status(403).json({ error: 'Only a superadmin can move a user to a different company' });
      }

      // If changing role, verify hierarchy
      if (role_id && role_id !== targetAssignment.role_id) {
        logger.debug('UPDATE_USER', 'Checking role change', { old_role_id: targetAssignment.role_id, new_role_id: role_id });
        const { data: newRole } = await supabaseAdmin
          .from("custom_roles")
          .select("level")
          .eq("id", role_id)
          .single();

        logger.debug('UPDATE_USER', 'Checking hierarchy for new role', { new_role_level: newRole?.level });
        let canAssign = req.user.role === 'superadmin'; // SuperAdmin can assign any role
        if (!canAssign) {
          canAssign = await canAssignRole(userId, targetAssignment.company_id, newRole.level);
        }
        logger.success('UPDATE_USER', `Hierarchy check for new role: ${canAssign}`);

        if (!canAssign) {
          logger.error('UPDATE_USER', 'Cannot assign new role due to hierarchy', new Error('Role level too high'));
          return res.status(403).json({ error: "Cannot assign this role" });
        }

        // Validate role level is compatible with company type
        const { data: co } = await supabaseAdmin
          .from('companies').select('company_type').eq('id', targetAssignment.company_id).single();
        if (co?.company_type && newRole?.level) {
          const allowed = getCompanyTypeLevels(co.company_type);
          if (!allowed.includes(newRole.level)) {
            return res.status(400).json({
              error: `Role level "${newRole.level}" is not valid for a ${co.company_type} company. Allowed levels: ${allowed.join(', ')}`,
            });
          }
        }
      }

      // VICIdial agent ids are UNIQUE — block reassigning one already held by someone else.
      if (hasAgentField && vicidialAgentIds.length) {
        const clash = await agentIdClash(vicidialAgentIds, targetAssignment.user_id);
        if (clash) {
          return res.status(400).json({ error: `VICIdial Agent ID "${clash}" is already assigned to another user.` });
        }
      }

      // Update user profile if provided (name and/or VICIdial agent id)
      const profileUpdate = {};
      if (first_name) profileUpdate.first_name = first_name;
      if (last_name)  profileUpdate.last_name  = last_name;
      if (hasAgentField) { profileUpdate.vicidial_agent_id = vicidialAgentId; profileUpdate.vicidial_agent_ids = vicidialAgentIds || []; }
      if (Object.keys(profileUpdate).length > 0) {
        logger.debug('UPDATE_USER', 'Updating user profile', { user_id: targetAssignment.user_id });
        profileUpdate.updated_at = new Date().toISOString();
        let { error: upErr } = await supabaseAdmin
          .from("user_profiles")
          .update(profileUpdate)
          .eq("user_id", targetAssignment.user_id);
        if (upErr && /vicidial_agent_ids|column/i.test(upErr.message || '')) {  // pre-111 fallback
          const { vicidial_agent_ids, ...rest } = profileUpdate;
          await supabaseAdmin.from("user_profiles").update(rest).eq("user_id", targetAssignment.user_id);
        }

        logger.success('UPDATE_USER', `User profile updated`);
      }

      // Update assignment
      const updateData = {};
      if (role_id) updateData.role_id = role_id;
      if (is_active !== undefined) updateData.is_active = is_active;
      if (company_id) updateData.company_id = company_id;

      if (Object.keys(updateData).length > 0) {
        logger.debug('UPDATE_USER', 'Updating user assignment', { id, updateData });
        await supabaseAdmin.from("user_company_roles").update(updateData).eq("id", id);
        // Role/company/active change → drop the user's cached permissions.
        invalidateUserPerms(targetAssignment.user_id, targetAssignment.company_id);
        if (company_id && company_id !== targetAssignment.company_id) invalidateUserPerms(targetAssignment.user_id, company_id);
        logger.success('UPDATE_USER', `User assignment updated`, { updateData });
      } else {
        logger.info('UPDATE_USER', 'No assignment data to update');
      }

      logger.success('UPDATE_USER', `User updated successfully`, { id });
      res.json({ message: "User updated successfully" });
    } catch (err) {
      logger.error('UPDATE_USER', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// DELETE /users/:id - Delete/deactivate user
// ============================================================================
router.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    logger.debug('DELETE_USER', 'DELETE /users/:id request received', { id: req.params.id });

    const { id } = req.params;
    const userId = req.user.id;

    logger.info('DELETE_USER', `Deleting user`, { id, requestedBy: userId });

    try {
      // Get target user
      logger.debug('DELETE_USER', 'Fetching target user assignment', { id });
      const { data: target } = await supabaseAdmin
        .from("user_company_roles")
        .select("user_id, company_id, custom_roles(level)")
        .eq("id", id)
        .single();

      if (!target) {
        logger.error('DELETE_USER', 'User not found', new Error('No target data'));
        return res.status(404).json({ error: "User not found" });
      }

      logger.success('DELETE_USER', `Found target user`, { id, user_id: target.user_id, company_id: target.company_id });

      // Hierarchy guard: cannot delete users with equal or higher authority
      if (req.user.role !== 'superadmin') {
        const myLevel    = ROLE_HIERARCHY[req.user.role] ?? 999;
        const theirLevel = ROLE_HIERARCHY[target.custom_roles?.level] ?? -1;
        if (theirLevel <= myLevel) {
          logger.error('DELETE_USER', 'Hierarchy violation — cannot delete equal or higher authority user', new Error('Hierarchy check failed'));
          return res.status(403).json({ error: 'Cannot delete users with equal or higher authority than yours' });
        }
      }

      // Check permission
      logger.debug('DELETE_USER', 'Checking delete permissions', { userId, company_id: target.company_id, isSuperAdmin: req.user.role === 'superadmin' });
      const hasPerm = await hasPermission(userId, target.company_id, "delete_user");
      logger.success('DELETE_USER', `Permission check: ${hasPerm}, isSuperAdmin: ${req.user.role === 'superadmin'}`);

      if (req.user.role !== 'superadmin' && !hasPerm) {
        logger.error('DELETE_USER', 'Permission denied', new Error('User lacks delete_user permission'));
        return res.status(403).json({ error: "You don't have permission to delete users" });
      }

      // Delete from Supabase Auth (hard delete - allows email reuse)
      logger.debug('DELETE_USER', 'Deleting user from Supabase Auth', { user_id: target.user_id });
      try {
        await supabaseAdmin.auth.admin.deleteUser(target.user_id);
        logger.success('DELETE_USER', 'User deleted from Supabase Auth', { user_id: target.user_id });
      } catch (authDeleteError) {
        logger.warn('DELETE_USER', 'Failed to delete from Supabase Auth (may already be deleted)', { error: authDeleteError.message });
        // Don't fail the entire operation if auth deletion fails - continue with soft delete
      }

      // Soft delete in database - deactivate and keep for audit trail
      logger.debug('DELETE_USER', 'Soft deleting user in database by setting is_active=false', { id });
      await supabaseAdmin
        .from("user_company_roles")
        .update({ is_active: false })
        .eq("id", id);

      logger.success('DELETE_USER', `User deleted successfully`, { id, user_id: target.user_id, deleted_from_auth: true });
      res.json({ message: "User deleted successfully. Supabase Auth user removed - email is now available for reuse." });
    } catch (err) {
      logger.error('DELETE_USER', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// PUT /users/:id/password - Update user password
// ============================================================================
router.put(
  "/:id/password",
  [
    body("password").isLength({ min: 8 }),
  ],
  asyncHandler(async (req, res) => {
    logger.debug('UPDATE_PASSWORD', 'PUT /users/:id/password request received', { id: req.params.id });

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      logger.error('UPDATE_PASSWORD', 'Validation failed', new Error(JSON.stringify(errors.array())));
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { id } = req.params;
    const { password } = req.body;
    const userId = req.user.id;

    logger.info('UPDATE_PASSWORD', `Updating user password`, { id, requestedBy: userId });

    try {
      // Validate password
      logger.debug('UPDATE_PASSWORD', 'Validating password');
      const passwordValidation = validatePassword(password);
      if (!passwordValidation.valid) {
        logger.error('UPDATE_PASSWORD', 'Password validation failed', new Error(passwordValidation.error));
        return res.status(400).json({ error: passwordValidation.error });
      }
      logger.success('UPDATE_PASSWORD', 'Password validation successful');

      // Resolve target user. The :id can be EITHER a user_company_roles.id
      // (legacy callers, the normal case for company-scoped users) OR a
      // direct auth user_id (superadmin / readonly_admin / anyone without an
      // active company assignment). We try the assignment lookup first and
      // fall back to a direct auth.users lookup when no row is found so
      // superadmin can reset any user's password regardless of assignment.
      logger.debug('UPDATE_PASSWORD', 'Fetching target user', { id });
      let targetUserId = null;
      let targetCompanyId = null;
      let targetLevel = null;
      const { data: target } = await supabaseAdmin
        .from("user_company_roles")
        .select("user_id, company_id, custom_roles(level)")
        .eq("id", id)
        .maybeSingle();

      if (target?.user_id) {
        targetUserId = target.user_id;
        targetCompanyId = target.company_id;
        targetLevel = target.custom_roles?.level || null;
        logger.success('UPDATE_PASSWORD', `Resolved via user_company_roles`, { id, user_id: targetUserId, company_id: targetCompanyId });
      } else if (req.user.role === 'superadmin') {
        // Superadmin may target a user directly by auth user_id (covers users
        // without an active assignment — superadmins, readonly_admins, or
        // anyone in soft-disabled state).
        try {
          const { data: auth } = await supabaseAdmin.auth.admin.getUserById(id);
          if (auth?.user?.id) {
            targetUserId = auth.user.id;
            logger.success('UPDATE_PASSWORD', `Resolved via auth.users (superadmin direct)`, { user_id: targetUserId });
          }
        } catch (e) { logger.warn('UPDATE_PASSWORD', `auth.users lookup failed: ${e.message}`); }
      }

      if (!targetUserId) {
        logger.error('UPDATE_PASSWORD', 'User not found', new Error('No assignment or auth user'));
        return res.status(404).json({ error: "User not found" });
      }

      // Prevent users from changing their own password via this endpoint
      if (userId === targetUserId) {
        logger.error('UPDATE_PASSWORD', 'User attempted to change their own password via admin endpoint', new Error('Cannot change own password'));
        return res.status(403).json({ error: "Use the profile password change form for your own password" });
      }

      // Permission: superadmin always allowed; otherwise needs edit_user on
      // the resolved company. If we resolved via direct auth lookup,
      // targetCompanyId is null — only superadmin can land here.
      logger.debug('UPDATE_PASSWORD', 'Checking edit permissions', { userId, company_id: targetCompanyId, isSuperAdmin: req.user.role === 'superadmin' });
      if (req.user.role !== 'superadmin') {
        const hasPerm = targetCompanyId
          ? await hasPermission(userId, targetCompanyId, "edit_user")
          : false;
        if (!hasPerm) {
          logger.error('UPDATE_PASSWORD', 'Permission denied', new Error('User lacks edit_user permission'));
          return res.status(403).json({ error: "You don't have permission to update user passwords" });
        }
        // Hierarchy guard: a manager may only reset passwords for users BELOW
        // their own authority (mirrors the edit-user guard). Prevents an edit_user
        // holder from resetting a peer's/superior's password.
        const myLevel    = ROLE_HIERARCHY[req.user.role] ?? 999;
        const theirLevel = ROLE_HIERARCHY[targetLevel] ?? -1;
        if (theirLevel <= myLevel) {
          logger.error('UPDATE_PASSWORD', 'Hierarchy violation on password reset', new Error('Target has equal or higher authority'));
          return res.status(403).json({ error: 'You can only reset the password of users below your authority level' });
        }
      }

      // Update password in Supabase Auth
      logger.debug('UPDATE_PASSWORD', 'Updating password in Supabase Auth', { user_id: targetUserId });
      const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
        targetUserId,
        { password }
      );

      if (updateError) {
        logger.error('UPDATE_PASSWORD', 'Failed to update password in Supabase Auth', updateError);
        return res.status(400).json({ error: updateError.message || "Failed to update password" });
      }

      logger.success('UPDATE_PASSWORD', `Password updated successfully`, { id, user_id: targetUserId });
      res.json({ message: "Password updated successfully" });
    } catch (err) {
      logger.error('UPDATE_PASSWORD', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// POST /users/:id/send-invite - Resend password reset email to a user
// ============================================================================
router.post(
  "/:id/send-invite",
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const requesterId = req.user.id;

    logger.info('SEND_INVITE', `Sending invite for assignment id=${id}`, { requestedBy: requesterId });

    try {
      // Fetch the user assignment to get user_id and company_id
      const { data: target, error: fetchError } = await supabaseAdmin
        .from("user_company_roles")
        .select("user_id, company_id")
        .eq("id", id)
        .single();

      if (fetchError || !target) {
        return res.status(404).json({ error: "User not found" });
      }

      // Permission check
      const hasPerm = await hasPermission(requesterId, target.company_id, "edit_user");
      if (req.user.role !== "superadmin" && !hasPerm) {
        return res.status(403).json({ error: "Permission denied" });
      }

      // Get user email from Supabase Auth
      const { data: authUser, error: authError } = await supabaseAdmin.auth.admin.getUserById(target.user_id);
      if (authError || !authUser?.user?.email) {
        return res.status(400).json({ error: "Could not retrieve user email" });
      }

      // Send password reset email (acts as invite/welcome email)
      const { error: resetError } = await supabaseAdmin.auth.admin.generateLink({
        type: "recovery",
        email: authUser.user.email,
        options: {
          redirectTo: `${process.env.FRONTEND_URL || "http://localhost:5173"}/reset-password`,
        },
      });

      if (resetError) {
        logger.error('SEND_INVITE', 'Failed to generate invite link', resetError);
        return res.status(500).json({ error: "Failed to send invite email" });
      }

      logger.success('SEND_INVITE', `Invite sent to ${authUser.user.email}`);
      res.json({ message: "Invite email sent successfully" });
    } catch (err) {
      logger.error('SEND_INVITE', 'Unhandled exception', err);
      res.status(500).json({ error: err.message });
    }
  })
);

// ============================================================================
// GET /users/:id/overrides — Get a user's permission overrides + role base perms
// ============================================================================
router.get('/:id/overrides', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const { data: assignment } = await supabaseAdmin
    .from('user_company_roles')
    .select('user_id, company_id, role_id')
    .eq('id', id)
    .single();

  if (!assignment) return res.status(404).json({ error: 'User assignment not found' });

  const hasPerm = await hasPermission(req.user.id, assignment.company_id, 'edit_user');
  if (req.user.role !== 'superadmin' && !hasPerm) {
    return res.status(403).json({ error: 'Permission denied' });
  }

  const [{ data: rolePerms }, { data: overrides }] = await Promise.all([
    supabaseAdmin
      .from('role_permissions')
      .select('permissions(name)')
      .eq('role_id', assignment.role_id),
    supabaseAdmin
      .from('user_permission_overrides')
      .select('override_type, permissions(id, name)')
      .eq('user_id', assignment.user_id)
      .eq('company_id', assignment.company_id),
  ]);

  res.json({
    role_permissions: (rolePerms || []).map(rp => rp.permissions?.name).filter(Boolean),
    overrides: (overrides || []).map(o => ({
      permission_id: o.permissions?.id,
      permission_name: o.permissions?.name,
      type: o.override_type,
    })),
  });
}));

// ============================================================================
// PUT /users/:id/overrides — Replace all permission overrides for a user
// Body: { overrides: [{ permission_name: string, type: 'grant'|'revoke' }] }
// ============================================================================
router.put('/:id/overrides',
  [body('overrides').isArray()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

    const { id } = req.params;
    const { overrides } = req.body;

    const { data: assignment } = await supabaseAdmin
      .from('user_company_roles')
      .select('user_id, company_id')
      .eq('id', id)
      .single();

    if (!assignment) return res.status(404).json({ error: 'User assignment not found' });

    const hasPerm = await hasPermission(req.user.id, assignment.company_id, 'edit_user');
    if (req.user.role !== 'superadmin' && !hasPerm) {
      return res.status(403).json({ error: 'Permission denied' });
    }

    // Clear existing overrides for this user+company
    await supabaseAdmin
      .from('user_permission_overrides')
      .delete()
      .eq('user_id', assignment.user_id)
      .eq('company_id', assignment.company_id);

    if (!overrides?.length) return res.json({ message: 'Overrides cleared', count: 0 });

    // Resolve permission names to IDs
    const permNames = [...new Set(overrides.map(o => o.permission_name))];
    const { data: perms } = await supabaseAdmin.from('permissions').select('id, name').in('name', permNames);
    const permMap = Object.fromEntries((perms || []).map(p => [p.name, p.id]));

    const insertRows = overrides
      .filter(o => permMap[o.permission_name] && ['grant', 'revoke'].includes(o.type))
      .map(o => ({
        user_id: assignment.user_id,
        company_id: assignment.company_id,
        permission_id: permMap[o.permission_name],
        override_type: o.type,
        set_by: req.user.id,
      }));

    if (insertRows.length) {
      await supabaseAdmin.from('user_permission_overrides').insert(insertRows);
    }
    invalidateUserPerms(assignment.user_id, assignment.company_id);   // instant effect

    logger.info('USER_OVERRIDES', `Saved ${insertRows.length} overrides for user ${assignment.user_id}`);
    res.json({ message: 'Overrides saved', count: insertRows.length });
  })
);

// ============================================================================
// TOOL ACCESS FOR ONE PERSON -- /users/tool-access/:userId  (GET, PUT)
//
// The per-user feature override (mig 122) has existed since the tools did, but
// the only way to set one was the per-ASSIGNMENT editor, so turning the DNC
// check on for one fronter meant knowing which company row to open -- and a
// person with two companies needed two edits that could disagree. These two
// endpoints are about the PERSON: one row per (user, tool), written with
// company_id NULL, which resolveFeature() already accepts for any company.
//
// Saving replaces every row this user has for that tool, so a company-specific
// row left over from the old editor can never quietly win for one company.
// Rows are only touched for the tool being changed: whoever has a tool today
// keeps it until someone turns it off here.
//
// 'inherit' means no user row at all -- the company override, or the flag's
// own default, decides. That is the difference between "not decided for this
// person" and "off for this person", and collapsing the two would silently
// re-enable a tool the moment a company override changed.
// ============================================================================
const TOOL_KEY_RE = /^tool_[a-z0-9_]+$/;

// The tools that can be handed out per person: the tool_* catalog plus
// custom_workspace, which behaves the same way.
async function toolCatalog() {
  const { data } = await supabaseAdmin
    .from('feature_flags').select('key, label, description, category, default_enabled, sort_order')
    .order('sort_order');
  return (data || []).filter(f => TOOL_KEY_RE.test(f.key) || f.key === 'custom_workspace');
}

router.get('/tool-access/:userId', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const userId = req.params.userId;

  const catalog = await toolCatalog();
  const keys = catalog.map(f => f.key);

  // This person's companies, so the inherited answer can be shown per company
  // instead of as one number that is right for nobody.
  const { data: asg } = await supabaseAdmin
    .from('user_company_roles')
    .select('company_id, is_active, companies(name)')
    .eq('user_id', userId).eq('is_active', true);
  const companies = (asg || []).filter(a => a.company_id)
    .map(a => ({ id: a.company_id, name: a.companies?.name || 'Company' }));

  const [{ data: userOv }, { data: coOv }] = await Promise.all([
    supabaseAdmin.from('user_feature_flags').select('feature_key, is_enabled, company_id').eq('user_id', userId).in('feature_key', keys.length ? keys : ['-']),
    companies.length
      ? supabaseAdmin.from('company_feature_flags').select('company_id, feature_key, is_enabled').in('company_id', companies.map(c => c.id)).in('feature_key', keys.length ? keys : ['-'])
      : Promise.resolve({ data: [] }),
  ]);

  const tools = catalog.map(f => {
    const rows = (userOv || []).filter(o => o.feature_key === f.key);
    // A row with no company is the person-level answer; an older
    // company-scoped row still counts, and is reported so it can be seen.
    const anyRow = rows.find(r => r.company_id === null) || rows[0] || null;
    const perCompany = companies.map(c => {
      const co = (coOv || []).find(o => o.company_id === c.id && o.feature_key === f.key);
      return { company: c.name, enabled: co ? co.is_enabled : f.default_enabled, source: co ? 'company' : 'default' };
    });
    return {
      key: f.key, label: f.label, description: f.description, category: f.category,
      default_enabled: f.default_enabled,
      state: anyRow ? (anyRow.is_enabled ? 'on' : 'off') : 'inherit',
      scoped_to_company: !!(anyRow && anyRow.company_id),
      inherit_enabled: perCompany.length ? perCompany.some(c => c.enabled) : f.default_enabled,
      companies: perCompany,
    };
  });

  res.json({ user_id: userId, tools, companies });
}));

router.put('/tool-access/:userId',
  [body('feature_key').isString().trim().notEmpty(), body('state').isIn(['on', 'off', 'inherit'])],
  asyncHandler(async (req, res) => {
    if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

    const userId = req.params.userId;
    const key = String(req.body.feature_key).trim();
    const state = req.body.state;

    // Only tools go through here. A company-wide feature must not be flipped
    // for one person from a screen that says "tools".
    const catalog = await toolCatalog();
    if (!catalog.some(f => f.key === key)) return res.status(400).json({ error: 'Not a per-user tool' });

    const { data: u } = await supabaseAdmin.from('user_profiles').select('user_id').eq('user_id', userId).maybeSingle();
    if (!u) return res.status(404).json({ error: 'User not found' });

    // Replace whatever this user had for THIS tool only.
    const del = await supabaseAdmin.from('user_feature_flags').delete().eq('user_id', userId).eq('feature_key', key);
    if (del.error) {
      return res.status(400).json({ error: /relation .*does not exist|user_feature_flags/i.test(del.error.message)
        ? 'Per-user tool access needs migration 122 applied first.' : del.error.message });
    }
    if (state !== 'inherit') {
      const { error } = await supabaseAdmin.from('user_feature_flags')
        .insert({ user_id: userId, company_id: null, feature_key: key, is_enabled: state === 'on', set_by: req.user.id });
      if (error) return res.status(400).json({ error: error.message });
    }

    clearFeatureCache();
    logger.info('USER_TOOL_ACCESS', `${key} -> ${state} for user ${userId} by ${req.user.id}`);
    res.json({ message: 'Saved', feature_key: key, state });
  })
);

// ============================================================================
// GET /users/:id/feature-overrides — per-user feature toggles for one user
// (:id = user_company_roles.id). Returns the catalog, the company-effective
// state, and this user's overrides so the editor can show 3-state per feature.
// ============================================================================
router.get('/:id/feature-overrides', asyncHandler(async (req, res) => {
  const { data: a } = await supabaseAdmin
    .from('user_company_roles').select('user_id, company_id').eq('id', req.params.id).single();
  if (!a) return res.status(404).json({ error: 'User assignment not found' });

  const hasPerm = await hasPermission(req.user.id, a.company_id, 'edit_user');
  if (req.user.role !== 'superadmin' && !hasPerm) return res.status(403).json({ error: 'Permission denied' });

  const [{ data: catalog }, { data: companyOv }, { data: userOv }] = await Promise.all([
    supabaseAdmin.from('feature_flags').select('key, label, description, category, default_enabled, sort_order').order('sort_order'),
    supabaseAdmin.from('company_feature_flags').select('feature_key, is_enabled').eq('company_id', a.company_id),
    supabaseAdmin.from('user_feature_flags').select('feature_key, is_enabled').eq('user_id', a.user_id).eq('company_id', a.company_id),
  ]);

  const coMap = {}; (companyOv || []).forEach(o => { coMap[o.feature_key] = o.is_enabled; });
  const company_effective = {};
  (catalog || []).forEach(f => { company_effective[f.key] = coMap[f.key] !== undefined ? coMap[f.key] : f.default_enabled; });
  const user_overrides = {}; (userOv || []).forEach(o => { user_overrides[o.feature_key] = o.is_enabled; });

  res.json({ catalog: catalog || [], company_effective, user_overrides });
}));

// ============================================================================
// PUT /users/:id/feature-overrides — replace this user's feature overrides
// Body: { overrides: [{ feature_key, is_enabled: bool }] }  (omit = inherit)
// ============================================================================
router.put('/:id/feature-overrides',
  [body('overrides').isArray()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errors.array() });

    const { data: a } = await supabaseAdmin
      .from('user_company_roles').select('user_id, company_id').eq('id', req.params.id).single();
    if (!a) return res.status(404).json({ error: 'User assignment not found' });

    const hasPerm = await hasPermission(req.user.id, a.company_id, 'edit_user');
    if (req.user.role !== 'superadmin' && !hasPerm) return res.status(403).json({ error: 'Permission denied' });

    await supabaseAdmin.from('user_feature_flags')
      .delete().eq('user_id', a.user_id).eq('company_id', a.company_id);

    const rows = (req.body.overrides || [])
      .filter(o => o.feature_key && typeof o.is_enabled === 'boolean')
      .map(o => ({ user_id: a.user_id, company_id: a.company_id, feature_key: o.feature_key, is_enabled: o.is_enabled, set_by: req.user.id }));
    if (rows.length) {
      const { error } = await supabaseAdmin.from('user_feature_flags').insert(rows);
      // Surface a real failure (e.g. migration 122 not applied yet) instead of
      // silently reporting success.
      if (error) return res.status(400).json({ error: /relation .*does not exist|user_feature_flags/i.test(error.message) ? 'Per-user feature overrides need migration 122 applied first.' : error.message });
    }

    clearFeatureCache();   // feature resolution changed for this user
    logger.info('USER_FEATURE_OVERRIDES', `Saved ${rows.length} feature overrides for user ${a.user_id}`);
    res.json({ message: 'Feature overrides saved', count: rows.length });
  })
);

// ============================================================================
// POST /users/apply-overrides — apply ONE override set to MANY users at once.
// Superadmin only. Body: {
//   target_assignment_ids: [user_company_roles.id, …],
//   permission_overrides:  [{ permission_name, type }],
//   feature_overrides:     [{ feature_key, is_enabled }]
// }  Replaces each target's overrides with the given set (empty arrays = clear).
// ============================================================================
router.post('/apply-overrides', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin' && !(await isSuperAdmin(req.user.id))) {
    return res.status(403).json({ error: 'Superadmin access required' });
  }
  const { target_assignment_ids = [], permission_overrides = [], feature_overrides = [] } = req.body;
  if (!Array.isArray(target_assignment_ids) || !target_assignment_ids.length) {
    return res.status(400).json({ error: 'target_assignment_ids required' });
  }

  const { data: assignments } = await supabaseAdmin
    .from('user_company_roles').select('id, user_id, company_id').in('id', target_assignment_ids);
  if (!assignments?.length) return res.status(404).json({ error: 'No matching users' });

  const permNames = [...new Set(permission_overrides.map(o => o.permission_name))];
  const { data: perms } = permNames.length
    ? await supabaseAdmin.from('permissions').select('id, name').in('name', permNames)
    : { data: [] };
  const permMap = Object.fromEntries((perms || []).map(p => [p.name, p.id]));

  let applied = 0, featureWarn = false;
  for (const a of assignments) {
    // permissions
    await supabaseAdmin.from('user_permission_overrides').delete().eq('user_id', a.user_id).eq('company_id', a.company_id);
    const permRows = permission_overrides
      .filter(o => permMap[o.permission_name] && ['grant', 'revoke'].includes(o.type))
      .map(o => ({ user_id: a.user_id, company_id: a.company_id, permission_id: permMap[o.permission_name], override_type: o.type, set_by: req.user.id }));
    if (permRows.length) await supabaseAdmin.from('user_permission_overrides').insert(permRows);

    // features (graceful if migration 122 not applied)
    await supabaseAdmin.from('user_feature_flags').delete().eq('user_id', a.user_id).eq('company_id', a.company_id);
    const featRows = feature_overrides
      .filter(o => o.feature_key && typeof o.is_enabled === 'boolean')
      .map(o => ({ user_id: a.user_id, company_id: a.company_id, feature_key: o.feature_key, is_enabled: o.is_enabled, set_by: req.user.id }));
    if (featRows.length) {
      const { error } = await supabaseAdmin.from('user_feature_flags').insert(featRows);
      if (error) featureWarn = true;
    }
    invalidateUserPerms(a.user_id, a.company_id);   // instant effect per user
    applied++;
  }
  clearFeatureCache();   // feature overrides changed for the targeted users

  logger.info('USER_OVERRIDES', `Applied override set to ${applied} users by ${req.user.id}`);
  res.json({ applied, feature_warning: featureWarn ? 'Feature overrides skipped — apply migration 122.' : null });
}));

// ── Access templates (saved override sets) — stored in business_config global ──
const saGuard = async (req) => req.user.role === 'superadmin' || await isSuperAdmin(req.user.id);

router.get('/access-templates', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'access_templates', []);
  res.json({ templates: Array.isArray(list) ? list : [] });
}));

router.post('/access-templates', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Template name is required' });
  const { getConfig, setConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'access_templates', []);
  const arr = Array.isArray(list) ? list : [];
  const tpl = {
    id: require('crypto').randomUUID(),
    name, description: String(req.body.description || ''),
    permission_overrides: Array.isArray(req.body.permission_overrides) ? req.body.permission_overrides : [],
    feature_overrides: Array.isArray(req.body.feature_overrides) ? req.body.feature_overrides : [],
    created_by: req.user.id, created_at: new Date().toISOString(),
  };
  arr.push(tpl);
  await setConfig('global', 'access_templates', arr, req.user.id);
  res.status(201).json({ template: tpl });
}));

router.delete('/access-templates/:templateId', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig, setConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'access_templates', []);
  const arr = (Array.isArray(list) ? list : []).filter(t => t.id !== req.params.templateId);
  await setConfig('global', 'access_templates', arr, req.user.id);
  res.json({ ok: true });
}));

// ── Record-view templates (saved drawer layouts) — business_config global ──────
// A template stores up to three layouts { sale, transfer, callback }, each an
// array of section objects (same shape DrawerLayoutRules edits). Applying writes
// drawer.layout.<type>.user.<uid> for each layout present.
const RV_TYPES = ['sale', 'transfer', 'callback'];

router.get('/record-view-templates', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'record_view_templates', []);
  res.json({ templates: Array.isArray(list) ? list : [] });
}));

router.post('/record-view-templates', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Template name is required' });
  const layouts = req.body.layouts && typeof req.body.layouts === 'object' ? req.body.layouts : {};
  const clean = {};
  for (const t of RV_TYPES) if (Array.isArray(layouts[t]) && layouts[t].length) clean[t] = layouts[t];
  if (!Object.keys(clean).length) return res.status(400).json({ error: 'Nothing to save — set at least one drawer layout first.' });
  const { getConfig, setConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'record_view_templates', []);
  const arr = Array.isArray(list) ? list : [];
  const tpl = {
    id: require('crypto').randomUUID(),
    name, layouts: clean,
    created_by: req.user.id, created_at: new Date().toISOString(),
  };
  arr.push(tpl);
  await setConfig('global', 'record_view_templates', arr, req.user.id);
  res.status(201).json({ template: tpl });
}));

router.delete('/record-view-templates/:templateId', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig, setConfig } = require('../utils/businessConfig');
  const list = await getConfig(null, 'record_view_templates', []);
  const arr = (Array.isArray(list) ? list : []).filter(t => t.id !== req.params.templateId);
  await setConfig('global', 'record_view_templates', arr, req.user.id);
  res.json({ ok: true });
}));

// POST /users/apply-record-views — write a layout set onto MANY users at once.
// Body: { target_user_ids: [auth user id…], layouts: { sale?, transfer?, callback? } }
// Only the layouts present are written; absent drawers keep the user's role default.
router.post('/apply-record-views', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const ids = Array.isArray(req.body.target_user_ids) ? [...new Set(req.body.target_user_ids.filter(Boolean))] : [];
  const layouts = req.body.layouts && typeof req.body.layouts === 'object' ? req.body.layouts : {};
  if (!ids.length) return res.status(400).json({ error: 'target_user_ids required' });
  const present = RV_TYPES.filter(t => Array.isArray(layouts[t]) && layouts[t].length);
  if (!present.length) return res.status(400).json({ error: 'No layouts provided' });
  const { setConfig } = require('../utils/businessConfig');
  let applied = 0;
  for (const uid of ids) {
    for (const t of present) await setConfig('global', `drawer.layout.${t}.user.${uid}`, layouts[t], req.user.id);
    applied++;
  }
  logger.info('RECORD_VIEWS', `Applied record-view layout to ${applied} users by ${req.user.id}`);
  res.json({ applied });
}));

// ── Chat Control view limit for a delegated user (business_config global) ─────
// 0 = unlimited. Caps how many recent messages of any conversation the user can
// read in Chat Control (enforced in chatAdmin's messages route).
router.get('/chat-view-limit/:userId', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig } = require('../utils/businessConfig');
  const limit = parseInt(await getConfig(null, `chat.view_limit.${req.params.userId}`, 0), 10) || 0;
  res.json({ limit });
}));
router.put('/chat-view-limit/:userId', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const n = Math.max(0, Math.min(parseInt(req.body.limit, 10) || 0, 100000));
  const { setConfig } = require('../utils/businessConfig');
  await setConfig('global', `chat.view_limit.${req.params.userId}`, n, req.user.id);
  res.json({ ok: true, limit: n });
}));

// GET /users/:id/access-debug — why is/isn't the workspace showing for this user?
// Returns catalog presence (migrations), the user's grant rows, and the resolved
// values, so we can see exactly where the chain breaks. Superadmin only.
router.get('/:id/access-debug', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const { data: a } = await supabaseAdmin
    .from('user_company_roles').select('id, user_id, company_id, role_id, custom_roles(level)').eq('id', req.params.id).single();
  if (!a) return res.status(404).json({ error: 'User assignment not found' });

  const KEYS = ['custom_workspace', 'tool_customer_profiles', 'tool_data_analyzer', 'tool_chat_control',
    'tool_compliance_review', 'tool_business_rules', 'tool_feature_admin', 'tool_company_admin'];

  const { data: cat } = await supabaseAdmin.from('feature_flags').select('key, default_enabled').in('key', KEYS);
  const catalogued = (cat || []).map(c => c.key);
  const missing = KEYS.filter(k => !catalogued.includes(k));

  let grants = [];
  try {
    const { data } = await supabaseAdmin.from('user_feature_flags').select('feature_key, is_enabled, company_id').eq('user_id', a.user_id);
    grants = data || [];
  } catch { grants = []; }

  // Same company-tolerant resolution the app now uses.
  const resolve = (key) => {
    const rows = grants.filter(g => g.feature_key === key);
    if (!rows.length) { const c = (cat || []).find(x => x.key === key); return c ? !!c.default_enabled : '(NOT in catalog — apply migration)'; }
    const match = rows.find(r => r.company_id === a.company_id);
    return !!(match || rows[0]).is_enabled;
  };
  const resolved = {}; KEYS.forEach(k => { resolved[k] = resolve(k); });

  res.json({
    assignment: { assignment_id: a.id, user_id: a.user_id, company_id: a.company_id, role: a.custom_roles?.level || null },
    migrations_applied: missing.length === 0,
    missing_flags: missing,
    grant_rows: grants,
    resolved,
    hint: missing.length ? 'Some flags are NOT in the catalog — apply migrations 126–129 in Supabase.'
      : (resolved.custom_workspace === true ? 'custom_workspace resolves TRUE — the user should reach /workspace after a fresh login/hard-refresh.'
      : 'custom_workspace resolves FALSE — it is not granted to this user (grant it in Tabs & Features and Save).'),
  });
}));

// GET /users/access-overview?company_id= — who has custom access (override counts)
router.get('/access-overview', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin access required' });
  const companyId = req.query.company_id;
  let pq = supabaseAdmin.from('user_permission_overrides').select('user_id, company_id, override_type');
  let fq = supabaseAdmin.from('user_feature_flags').select('user_id, company_id');
  if (companyId) { pq = pq.eq('company_id', companyId); fq = fq.eq('company_id', companyId); }
  const [{ data: po }, fRes] = await Promise.all([pq, fq.then(r => r, () => ({ data: [] }))]);
  const fo = fRes?.data || [];

  const mk = (user_id, company_id) => ({ user_id, company_id, grants: 0, revokes: 0, features: 0, record_views: 0 });
  const map = {};
  (po || []).forEach(o => {
    const k = `${o.user_id}|${o.company_id}`;
    map[k] = map[k] || mk(o.user_id, o.company_id);
    o.override_type === 'grant' ? map[k].grants++ : map[k].revokes++;
  });
  (fo || []).forEach(o => {
    const k = `${o.user_id}|${o.company_id}`;
    map[k] = map[k] || mk(o.user_id, o.company_id);
    map[k].features++;
  });

  // Record-view overrides live in business_config global keys
  // drawer.layout.<type>.user.<uid> — count distinct drawers customized per user.
  const { data: rvCfg } = await supabaseAdmin
    .from('business_config').select('key')
    .eq('scope', 'global').like('key', 'drawer.layout.%.user.%');
  const rvByUser = {};
  (rvCfg || []).forEach(r => {
    const m = /^drawer\.layout\.[^.]+\.user\.(.+)$/.exec(r.key || '');
    if (m) rvByUser[m[1]] = (rvByUser[m[1]] || 0) + 1;
  });

  // Resolve names + assignments for override users AND record-view-only users.
  const uids = [...new Set([...Object.values(map).map(r => r.user_id), ...Object.keys(rvByUser)])];
  const names = {};
  if (uids.length) {
    const { data: profs } = await supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', uids);
    (profs || []).forEach(p => { names[p.user_id] = [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Unknown'; });

    let ucrQ = supabaseAdmin.from('user_company_roles').select('id, user_id, company_id').in('user_id', uids);
    if (companyId) ucrQ = ucrQ.eq('company_id', companyId);
    const { data: ucr } = await ucrQ;
    (ucr || []).forEach(a => {
      const k = `${a.user_id}|${a.company_id}`;
      // A record-view-only user has no perm/feature row yet — add one so they list.
      if (!map[k] && rvByUser[a.user_id]) map[k] = { ...mk(a.user_id, a.company_id), assignment_id: a.id };
      if (map[k]) map[k].assignment_id = a.id;
    });
  }
  // Stamp the record-view count onto every row (global per user).
  Object.values(map).forEach(r => { r.record_views = rvByUser[r.user_id] || 0; });

  const rows = Object.values(map);
  res.json({ users: rows.map(r => ({ ...r, name: names[r.user_id] || 'Unknown' }))
    .sort((a, b) => (b.grants + b.revokes + b.features + b.record_views) - (a.grants + a.revokes + a.features + a.record_views)) });
}));

// ============================================================================
// POST /users/:userId/impersonate — superadmin only
// Generates a one-time magic link for any user; link is returned to the caller
// (never sent by email) so the superadmin can open it directly in a browser.
// ============================================================================
router.post('/:userId/impersonate', asyncHandler(async (req, res) => {
  const callerId = req.user.id;
  const { userId } = req.params;

  const sa = await isSuperAdmin(callerId);
  if (!sa) return res.status(403).json({ error: 'Superadmin access required' });

  const { data: authUser, error: authErr } = await supabaseAdmin.auth.admin.getUserById(userId);
  if (authErr || !authUser?.user) return res.status(404).json({ error: 'User not found' });

  const email = authUser.user.email;
  if (!email) return res.status(400).json({ error: 'User has no email address' });

  const frontendUrl = (process.env.FRONTEND_URL || 'https://crm.vertexpakistan.com').replace(/\/$/, '');
  const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
    type: 'magiclink',
    email,
    options: { redirectTo: `${frontendUrl}/impersonate-callback` },
  });

  if (linkErr || !linkData?.properties?.action_link) {
    return res.status(500).json({ error: linkErr?.message || 'Failed to generate login link' });
  }

  logger.info('IMPERSONATE', `Superadmin ${callerId} generated login link for user ${userId} (${email})`);
  res.json({ link: linkData.properties.action_link, email });
}));

// ============================================================================
// Per-user CLIENT ACCESS (which warranty clients a user may work). Superadmin.
// Stored in business_config global key `client_access.<userId>` = array of
// client names. ABSENT / null / empty = UNRESTRICTED (sees all clients) — this
// default keeps every existing user's Sale/Transfer form exactly as it was.
// The selling user reads their own list off /auth/me (client_access); the forms
// filter the client dropdown by it (plans follow the client via the cascade).
// ============================================================================
const CLIENT_ACCESS_KEY = (uid) => `client_access.${uid}`;

router.get('/:userId/client-access', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Superadmin access required' });
  const { getConfig } = require('../utils/businessConfig');
  const clients = await getConfig(null, CLIENT_ACCESS_KEY(req.params.userId), null);
  res.json({ clients: (Array.isArray(clients) && clients.length) ? clients : null });   // null/[] = unrestricted
}));

router.put('/:userId/client-access', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Superadmin access required' });
  const { setConfig } = require('../utils/businessConfig');
  const raw = Array.isArray(req.body?.clients) ? req.body.clients : [];
  const clean = [...new Set(raw.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))];
  // business_config.value is JSONB NOT NULL — NEVER store null. Empty selection =
  // unrestricted → store [] (the resolvers/forms treat empty as "no filter").
  await setConfig('global', CLIENT_ACCESS_KEY(req.params.userId), clean, req.user.id);
  logger.success('CLIENT_ACCESS', `Set client access for ${req.params.userId}: ${clean.length ? clean.length + ' clients' : 'unrestricted'}`);
  res.json({ clients: clean.length ? clean : null });
}));

// ============================================================================
// Profile verification — superadmin asks staff to confirm their own details.
//
// The dialer agent id is the field this exists for: a wrong or missing id means
// resolveAgent() can't match the dialer, so that person's transfers and
// dispositions are dropped silently. Admins can't know every agent's dialer
// login — the agent can. Name and email stay read-only (identity is not
// self-service); the dialer id is the one thing the user may correct.
//
// Open request  = profile_verify_requested_at > COALESCE(profile_verified_at, 0)
// Withdraw      = set profile_verify_requested_at back to NULL (works whether or
//                 not the user ever completed it — the "toggle off" path).
// See migration 251.
// ============================================================================

// Apply one review decision. Shared by the single-user route and the bulk route
// so approving from either place behaves identically — including the clash
// re-check, which matters because an id can be taken between submission and
// review. Returns { ok } rather than throwing so a bulk run can continue.
async function applyReview(userId, approve, reviewerId) {
  const { data: p } = await supabaseAdmin.from('user_profiles')
    .select('profile_verify_submitted_ids,profile_verify_submitted_at,profile_verify_submitted_first_name,profile_verify_submitted_last_name,profile_verify_fields')
    .eq('user_id', userId).maybeSingle();
  if (!p || !p.profile_verify_submitted_at) return { ok: false, error: 'nothing submitted' };

  if (!approve) {
    // Discard the proposal but leave the request open so they can try again.
    await supabaseAdmin.from('user_profiles').update({
      profile_verify_submitted_at: null, profile_verify_submitted_ids: null,
      profile_verify_previous_ids: null, profile_verify_reviewed_by: reviewerId,
      profile_verify_submitted_first_name: null, profile_verify_submitted_last_name: null,
    }).eq('user_id', userId);
    return { ok: true, action: 'rejected' };
  }

  const ids = p.profile_verify_submitted_ids || [];
  const clash = await agentIdClash(ids, userId);
  if (clash) return { ok: false, error: `dialer ID ${clash} is now assigned to another user` };

  const asked = (p.profile_verify_fields && p.profile_verify_fields.length) ? p.profile_verify_fields : ['vicidial_agent_id'];
  const patch = {
    vicidial_agent_id: ids[0] || null,
    vicidial_agent_ids: ids,
    profile_verified_at: new Date().toISOString(),
    profile_verify_reviewed_by: reviewerId,
    profile_verify_submitted_at: null,
    profile_verify_submitted_ids: null,
    profile_verify_previous_ids: null,
    profile_verify_submitted_first_name: null,
    profile_verify_submitted_last_name: null,
  };
  // Only promote a name if the name was asked for AND the user actually gave one.
  if (asked.includes('name')) {
    if (p.profile_verify_submitted_first_name) patch.first_name = p.profile_verify_submitted_first_name;
    if (p.profile_verify_submitted_last_name)  patch.last_name  = p.profile_verify_submitted_last_name;
  }
  let { error } = await supabaseAdmin.from('user_profiles').update(patch).eq('user_id', userId);
  if (error && /vicidial_agent_ids|column/i.test(error.message || '')) {   // pre-111 fallback
    const { vicidial_agent_ids, ...rest } = patch;
    ({ error } = await supabaseAdmin.from('user_profiles').update(rest).eq('user_id', userId));
  }
  if (error) return { ok: false, error: error.message };
  return { ok: true, action: 'approved', ids };
}

// Is this user currently being asked to verify? Cheap: the shells poll it.
router.get('/me/profile-verification', asyncHandler(async (req, res) => {
  const { data: p } = await supabaseAdmin
    .from('user_profiles')
    .select('first_name,last_name,vicidial_agent_id,vicidial_agent_ids,profile_verify_requested_at,profile_verified_at,profile_verify_submitted_at,profile_verify_submitted_ids,profile_verify_fields')
    .eq('user_id', req.user.id).maybeSingle();
  if (!p) return res.json({ required: false });
  const reqAt = p.profile_verify_requested_at ? new Date(p.profile_verify_requested_at).getTime() : 0;
  const okAt  = p.profile_verified_at ? new Date(p.profile_verified_at).getTime() : 0;
  const subAt = p.profile_verify_submitted_at ? new Date(p.profile_verify_submitted_at).getTime() : 0;
  const ids = (p.vicidial_agent_ids && p.vicidial_agent_ids.length)
    ? p.vicidial_agent_ids : (p.vicidial_agent_id ? [p.vicidial_agent_id] : []);
  const open = !!reqAt && reqAt > okAt;
  res.json({
    // `required` opens the form; `awaiting_review` keeps the prompt visible but
    // in its "sent for confirmation" state so the user isn't asked twice.
    required: open && !(subAt > okAt),
    awaiting_review: open && subAt > okAt,
    // Which fields to render as editable. NULL predates migration 252 and means
    // "dialer id only", so old requests keep behaving exactly as they did.
    fields: (p.profile_verify_fields && p.profile_verify_fields.length)
      ? p.profile_verify_fields : ['vicidial_agent_id'],
    submitted_ids: (p.profile_verify_submitted_ids || []).join(', '),
    profile: {
      first_name: p.first_name || '',
      last_name:  p.last_name || '',
      email:      req.user.email || '',
      vicidial_agent_id: ids.join(', '),
    },
  });
}));

// The user submits. This does NOT change their profile — the answer is held for
// superadmin approval. The whole feature exists to correct wrong dialer ids, so
// self-applying an unreviewed one would just relocate the problem. Identity
// fields are ignored even if posted, so a tampered request can't rename anyone.
router.post('/me/profile-verification/confirm', asyncHandler(async (req, res) => {
  const { ids, rejected } = parseAgentIds(req.body.vicidial_agent_id);
  if (rejected.length) {
    return res.status(400).json({
      error: `Not a valid dialer ID: ${rejected.join(', ')}. Use your dialer login (e.g. ETC0895 or 5006) — an email address here is usually the browser autofilling the box.`,
    });
  }
  // Warn early rather than at approval time, while the user can still fix it.
  const clash = await agentIdClash(ids, req.user.id);
  if (clash) return res.status(409).json({ error: `Dialer ID ${clash} is already assigned to another user. Check it with your manager.` });

  const { data: cur } = await supabaseAdmin.from('user_profiles')
    .select('vicidial_agent_id,vicidial_agent_ids,profile_verify_fields').eq('user_id', req.user.id).maybeSingle();
  const previous = (cur?.vicidial_agent_ids && cur.vicidial_agent_ids.length)
    ? cur.vicidial_agent_ids : (cur?.vicidial_agent_id ? [cur.vicidial_agent_id] : []);
  const asked = (cur?.profile_verify_fields && cur.profile_verify_fields.length)
    ? cur.profile_verify_fields : ['vicidial_agent_id'];

  const patch = {
    profile_verify_submitted_at:  new Date().toISOString(),
    profile_verify_submitted_ids: ids,
    profile_verify_previous_ids:  previous,
  };
  // Only accept a name when the name was actually asked for — otherwise a
  // crafted request could smuggle a rename through the verification flow.
  if (asked.includes('name')) {
    patch.profile_verify_submitted_first_name = String(req.body.first_name || '').trim() || null;
    patch.profile_verify_submitted_last_name  = String(req.body.last_name || '').trim() || null;
  }

  const { error } = await supabaseAdmin.from('user_profiles').update(patch).eq('user_id', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  logger.success('PROFILE_VERIFY', `${req.user.email} submitted for review: ${previous.join(', ') || '(none)'} -> ${ids.join(', ') || '(none)'}`);
  res.json({ ok: true, awaiting_review: true, submitted_ids: ids, previous_ids: previous });
}));

// Superadmin: raise or withdraw the request for one user, a list, or everyone.
router.post('/profile-verification', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin only' });
  const action = req.body.action === 'cancel' ? 'cancel' : 'request';
  const all = req.body.all === true;
  const userIds = Array.isArray(req.body.user_ids) ? req.body.user_ids.filter(Boolean) : [];
  if (!all && !userIds.length) return res.status(400).json({ error: 'Pick at least one user, or pass all:true' });

  // Which details to ask for. Unknown names are dropped rather than trusted, and
  // the dialer id is always included — it is the reason this feature exists.
  const ALLOWED_FIELDS = ['vicidial_agent_id', 'name'];
  const asked = Array.isArray(req.body.fields)
    ? [...new Set(['vicidial_agent_id', ...req.body.fields.filter(f => ALLOWED_FIELDS.includes(f))])]
    : ['vicidial_agent_id'];

  const patch = action === 'cancel'
    ? { profile_verify_requested_at: null, profile_verify_requested_by: null }
    : { profile_verify_requested_at: new Date().toISOString(), profile_verify_requested_by: req.user.id, profile_verify_fields: asked };

  let q = supabaseAdmin.from('user_profiles').update(patch);
  if (all) {
    // Everyone holding an active company role. portal_client accounts are
    // external customers, never CRM staff, and must never be prompted.
    const { data: staff } = await supabaseAdmin
      .from('user_company_roles').select('user_id').eq('is_active', true);
    const ids = [...new Set((staff || []).map(r => r.user_id).filter(Boolean))];
    if (!ids.length) return res.json({ ok: true, affected: 0 });
    q = q.in('user_id', ids);
  } else {
    q = q.in('user_id', userIds);
  }
  const { data, error } = await q.select('user_id');
  if (error) return res.status(500).json({ error: error.message });
  const affected = (data || []).length;
  logger.success('PROFILE_VERIFY', `${req.user.email} ${action === 'cancel' ? 'withdrew' : 'raised'} profile verification for ${all ? 'ALL staff' : affected + ' user(s)'}`);
  res.json({ ok: true, affected, action });
}));

// Superadmin: everything awaiting approval, across all users. This is the queue
// the UCC badge counts and the review list renders.
router.get('/profile-verification/pending', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin only' });
  const { data, error } = await supabaseAdmin
    .from('user_profiles')
    .select('user_id,first_name,last_name,profile_verify_submitted_at,profile_verify_submitted_ids,profile_verify_previous_ids,profile_verified_at,profile_verify_submitted_first_name,profile_verify_submitted_last_name,profile_verify_fields')
    .not('profile_verify_submitted_at', 'is', null)
    .order('profile_verify_submitted_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  // Only rows whose submission is newer than the last approval are still open.
  const open = (data || []).filter(p => {
    const s = new Date(p.profile_verify_submitted_at).getTime();
    const v = p.profile_verified_at ? new Date(p.profile_verified_at).getTime() : 0;
    return s > v;
  });
  // Company + role for each, so the queue can be filtered by side (fronter vs
  // closer/staff) rather than being one undifferentiated list.
  const ids = open.map(p => p.user_id);
  let ctx = {};
  if (ids.length) {
    const { data: roles } = await supabaseAdmin
      .from('user_company_roles')
      .select('user_id, custom_roles(level), companies(name)')
      .in('user_id', ids).eq('is_active', true);
    (roles || []).forEach(r => {
      if (!ctx[r.user_id]) ctx[r.user_id] = { role: r.custom_roles?.level || null, company: r.companies?.name || null };
    });
  }
  res.json({
    pending: open.map(p => ({
      user_id: p.user_id,
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || p.user_id.slice(0, 8),
      role: ctx[p.user_id]?.role || null,
      company: ctx[p.user_id]?.company || null,
      submitted_at: p.profile_verify_submitted_at,
      fields: (p.profile_verify_fields && p.profile_verify_fields.length) ? p.profile_verify_fields : ['vicidial_agent_id'],
      previous_ids: p.profile_verify_previous_ids || [],
      submitted_ids: p.profile_verify_submitted_ids || [],
      submitted_first_name: p.profile_verify_submitted_first_name || null,
      submitted_last_name:  p.profile_verify_submitted_last_name || null,
    })),
  });
}));

// Approve/reject MANY at once. Each user is applied independently so one clash
// (an id taken since submission) can never abort the rest of the batch — the
// caller gets a per-user result and can act on just the failures.
router.post('/profile-verification/review-bulk', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin only' });
  const approve = req.body.action !== 'reject';
  const all = req.body.all === true;
  let userIds = Array.isArray(req.body.user_ids) ? req.body.user_ids.filter(Boolean) : [];

  if (all) {   // everything currently awaiting review
    const { data } = await supabaseAdmin.from('user_profiles')
      .select('user_id,profile_verify_submitted_at,profile_verified_at')
      .not('profile_verify_submitted_at', 'is', null);
    userIds = (data || []).filter(p => {
      const s = new Date(p.profile_verify_submitted_at).getTime();
      const v = p.profile_verified_at ? new Date(p.profile_verified_at).getTime() : 0;
      return s > v;
    }).map(p => p.user_id);
  }
  if (!userIds.length) return res.json({ ok: true, approved: 0, rejected: 0, failed: [] });

  let approved = 0, rejected = 0;
  const failed = [];
  for (const uid of userIds) {
    const r = await applyReview(uid, approve, req.user.id);
    if (r.ok) { approve ? approved++ : rejected++; }
    else failed.push({ user_id: uid, error: r.error });
  }
  logger.success('PROFILE_VERIFY', `${req.user.email} bulk ${approve ? 'approved' : 'rejected'} ${approved + rejected} submission(s), ${failed.length} failed`);
  res.json({ ok: true, approved, rejected, failed });
}));

// Superadmin: approve (apply the user's ids) or reject (discard, prompt stays open).
router.post('/:userId/profile-verification/review', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin only' });
  const approve = req.body.action !== 'reject';
  const r = await applyReview(req.params.userId, approve, req.user.id);
  if (!r.ok) {
    if (r.error === 'nothing submitted') return res.status(404).json({ error: 'Nothing submitted for this user' });
    if (/now assigned to another user/.test(r.error)) return res.status(409).json({ error: `Cannot approve — ${r.error}.` });
    return res.status(500).json({ error: r.error });
  }
  logger.success('PROFILE_VERIFY', `${req.user.email} ${r.action} ${req.params.userId}${r.ids ? ' -> dialer ids ' + (r.ids.join(', ') || '(none)') : ''}`);
  res.json({ ok: true, action: r.action, vicidial_agent_ids: r.ids || [] });
}));

// Superadmin: current state for one user (drives the UCC panel).
router.get('/:userId/profile-verification', asyncHandler(async (req, res) => {
  if (!(await saGuard(req))) return res.status(403).json({ error: 'Superadmin only' });
  const { data: p } = await supabaseAdmin
    .from('user_profiles')
    .select('profile_verify_requested_at,profile_verified_at,profile_verify_requested_by,profile_verify_submitted_at,profile_verify_submitted_ids,profile_verify_previous_ids')
    .eq('user_id', req.params.userId).maybeSingle();
  const reqAt = p?.profile_verify_requested_at ? new Date(p.profile_verify_requested_at).getTime() : 0;
  const okAt  = p?.profile_verified_at ? new Date(p.profile_verified_at).getTime() : 0;
  const subAt = p?.profile_verify_submitted_at ? new Date(p.profile_verify_submitted_at).getTime() : 0;
  res.json({
    requested_at: p?.profile_verify_requested_at || null,
    verified_at:  p?.profile_verified_at || null,
    submitted_at: p?.profile_verify_submitted_at || null,
    previous_ids: p?.profile_verify_previous_ids || [],
    submitted_ids: p?.profile_verify_submitted_ids || [],
    pending: !!reqAt && reqAt > okAt,                 // still being asked
    awaiting_review: !!subAt && subAt > okAt,         // answered, needs approval
  });
}));

module.exports = router;
