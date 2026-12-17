const express = require('express');
const { body, validationResult } = require('express-validator');
const { supabaseAdmin, supabaseClient } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { authMiddleware, requireRole } = require('../middleware/authMiddleware');
const { resolveGovernance } = require('../utils/readonlyGovernance');
const { resolveExportPerms } = require('../utils/egressGuard');
const { guardLogin, restrictNewUser } = require('../utils/ipAccess');

const router = express.Router();

// Client-portal user: an isolated external login that has NO company role. They
// only ever reach the recordings portal (frontend routes role 'portal_client' to
// /portal and blocks every CRM screen). Returns the portal user shape or null.
async function portalClientShape(authUser) {
  if (!authUser?.id) return null;
  const { data: pc } = await supabaseAdmin
    .from('portal_clients')
    .select('id, name, is_active')
    .eq('auth_user_id', authUser.id)
    .eq('is_active', true)
    .maybeSingle();
  if (!pc) return null;
  return {
    id: authUser.id,
    email: authUser.email,
    role: 'portal_client',
    role_name: 'Client',
    portal_client: true,
    portal_client_id: pc.id,
    name: pc.name,
    first_name: pc.name,
    company_id: null,
    permissions: [],
  };
}

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.VITE_SUPABASE_ANON_KEY;

// ============================================================================
// GET /auth/me — Returns fresh role + permissions for the logged-in user.
// Called by frontend on app load to keep role/permissions in sync with DB.
// ============================================================================
router.get('/me', authMiddleware, asyncHandler(async (req, res) => {
  const userId = req.user.id;

  // SUPERADMIN check FIRST — authMiddleware already resolved role for token-based requests.
  // Trust it: if middleware set role=superadmin, honor it here too.
  if (req.user.role === 'superadmin') {
    const [{ data: allPerms }, { data: profile }] = await Promise.all([
      supabaseAdmin.from('permissions').select('name'),
      supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', userId).single(),
    ]);
    return res.json({
      id: userId,
      email: req.user.email,
      role: 'superadmin',
      role_name: 'Super Admin',
      company_id: null,
      company_name: null,
      first_name: profile?.first_name,
      last_name: profile?.last_name,
      permissions: (allPerms || []).map(p => p.name),
    });
  }

  // READONLY_ADMIN — same fast-path as superadmin (no user_company_roles row).
  // Returns every permission name (so hasPermission never hides a surface) PLUS
  // the resolved governance blob, which the frontend reads SYNCHRONOUSLY to hide
  // tabs / buttons / exports and to enable copy-protection with no flash.
  if (req.user.role === 'readonly_admin') {
    const [{ data: allPerms }, { data: profile }, governance] = await Promise.all([
      supabaseAdmin.from('permissions').select('name'),
      supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', userId).single(),
      resolveGovernance(userId),
    ]);
    return res.json({
      id: userId,
      email: req.user.email,
      role: 'readonly_admin',
      role_name: governance.display_role_label || 'Read-only Admin',
      company_id: null,
      company_name: null,
      first_name: profile?.first_name,
      last_name: profile?.last_name,
      permissions: (allPerms || []).map(p => p.name),
      governance,
    });
  }

  const [{ data: userRoles }, { data: profile }] = await Promise.all([
    supabaseAdmin
      .from('user_company_roles')
      .select('role_id, company_id, custom_roles(id, name, level), companies(name, company_type, logo_url, logo_light_url, logo_dark_url, internal_timezone)')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1),
    supabaseAdmin
      .from('user_profiles')
      .select('first_name, last_name, vicidial_agent_id, vicidial_agent_ids')
      .eq('user_id', userId)
      .single(),
  ]);

  if (!userRoles?.length) {
    const portalUser = await portalClientShape({ id: userId, email: req.user.email });
    if (portalUser) return res.json(portalUser);
    return res.status(401).json({ error: 'No active company assignment' });
  }

  const ur = userRoles[0];
  const roleLevel = ur.custom_roles.level;

  let userPermissions;
  if (roleLevel === 'superadmin') {
    const { data: allPerms } = await supabaseAdmin.from('permissions').select('name');
    userPermissions = (allPerms || []).map(p => p.name);
  } else {
    const { data: perms } = await supabaseAdmin
      .from('role_permissions')
      .select('permissions(name)')
      .eq('role_id', ur.role_id);
    userPermissions = (perms || []).map(p => p.permissions.name);

    // Apply per-user permission overrides (grant extra / revoke existing)
    const { data: overrides } = await supabaseAdmin
      .from('user_permission_overrides')
      .select('override_type, permissions(name)')
      .eq('user_id', userId)
      .eq('company_id', ur.company_id);
    for (const ov of (overrides || [])) {
      const name = ov.permissions?.name;
      if (!name) continue;
      if (ov.override_type === 'grant' && !userPermissions.includes(name)) userPermissions.push(name);
      if (ov.override_type === 'revoke') userPermissions = userPermissions.filter(p => p !== name);
    }
  }

  const export_perms = await resolveExportPerms({ userId, companyId: ur.company_id, role: roleLevel });
  // Per-user client access (superadmin-set). null/absent = unrestricted → forms
  // show all clients exactly as before. When set, the Sale/Transfer client
  // dropdown is filtered to these client names (plans follow via the cascade).
  const clientAccessRaw = await require('../utils/businessConfig').getConfig(null, `client_access.${userId}`, null);
  res.json({
    id: userId,
    client_access: (Array.isArray(clientAccessRaw) && clientAccessRaw.length) ? clientAccessRaw : null,
    email: req.user.email,
    role: roleLevel,
    role_name: ur.custom_roles.name,
    company_id: ur.company_id,
    company_name: ur.companies?.name,
    // 'fronter' | 'closer'. The shell needs it to show a company_admin the
    // surfaces their side of the pipeline actually owns — a fronter company
    // admin runs lead distribution, a closer company admin runs sale tooling.
    company_type: ur.companies?.company_type || null,
    company_logo_url: ur.companies?.logo_url || null,
    company_logo_light_url: ur.companies?.logo_light_url || null,
    company_logo_dark_url:  ur.companies?.logo_dark_url  || null,
    company_timezone: ur.companies?.internal_timezone || 'Asia/Karachi',
    first_name: profile?.first_name,
    last_name: profile?.last_name,
    // Read-only for the user themselves: their own dialer id(s). Managers set it.
    vicidial_agent_id: ((profile?.vicidial_agent_ids && profile.vicidial_agent_ids.length)
      ? profile.vicidial_agent_ids.join(', ')
      : profile?.vicidial_agent_id) || null,
    permissions: userPermissions,
    export_perms,   // per-user/role export-button permissions (egress mig 210)
  });
}));

// ============================================================================
// POST /auth/login - Login with email and password
// ============================================================================
router.post(
  "/login",
  [
    body("email").isEmail().normalizeEmail(),
    body("password").isLength({ min: 6 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { email, password } = req.body;

    try {
      // Authenticate with Supabase
      const { data, error } = await supabaseClient.auth.signInWithPassword({
        email,
        password,
      });

      if (error || !data.user) {
        return res.status(401).json({ error: "Invalid email or password" });
      }

      // IP access control (mig 319): credentials are good, now the network.
      // Supabase has already minted the session, so a denial revokes it here and
      // the tokens never leave the server. No-op while the feature is off.
      const ipBlock = await guardLogin(req, { user: data.user, session: data.session, event: 'login' });
      if (ipBlock) return res.status(ipBlock.status).json(ipBlock.body);

      // SUPERADMIN check FIRST — env-level superadmins bypass company role lookup.
      // Case-insensitive + check app_metadata.role (set by startup sync).
      const superadminEmails = (process.env.SUPERADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      const readonlyEmails = (process.env.READONLY_ADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      const loginEmail = (data.user.email || '').toLowerCase();
      if (data.user.app_metadata?.role === 'superadmin' || superadminEmails.includes(loginEmail)) {
        const [{ data: allPerms }, { data: saProfile }] = await Promise.all([
          supabaseAdmin.from('permissions').select('name'),
          supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', data.user.id).single(),
        ]);
        return res.json({
          token:         data.session.access_token,
          refresh_token: data.session.refresh_token,
          user: {
            id: data.user.id,
            email: data.user.email,
            role: 'superadmin',
            role_name: 'Super Admin',
            company_id: null,
            company_name: null,
            first_name: saProfile?.first_name,
            last_name: saProfile?.last_name,
            permissions: (allPerms || []).map(p => p.name),
          },
        });
      }

      // READONLY_ADMIN — same fast-path as superadmin. They don't get a
      // user_company_roles row (they audit cross-company), so without
      // this branch the assignment lookup below 401s "User not assigned
      // to any company" and the invite-set password appears broken.
      // Recognized via app_metadata.role (stamped on invite + by
      // syncReadonlyAdminMetadata on boot) OR the env list.
      if (data.user.app_metadata?.role === 'readonly_admin' || readonlyEmails.includes(loginEmail)) {
        const [{ data: allPerms }, { data: roProfile }, governance] = await Promise.all([
          supabaseAdmin.from('permissions').select('name'),
          supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', data.user.id).single(),
          resolveGovernance(data.user.id),
        ]);
        return res.json({
          token:         data.session.access_token,
          refresh_token: data.session.refresh_token,
          user: {
            id: data.user.id,
            email: data.user.email,
            role: 'readonly_admin',
            role_name: governance.display_role_label || 'Read-only Admin',
            company_id: null,
            company_name: null,
            first_name: roProfile?.first_name,
            last_name: roProfile?.last_name,
            // Hand them every permission name so hasPermission() checks
            // never hide a surface from them. readonlyGuard middleware
            // still 403s every write on the backend regardless of UI.
            permissions: (allPerms || []).map(p => p.name),
            // Governance rides on the user object so the frontend hydrates it
            // synchronously from localStorage → tabs/buttons hidden with no flash.
            governance,
          },
        });
      }

      // Get user's role and company info
      const { data: userRoles, error: roleError } = await supabaseAdmin
        .from("user_company_roles")
        .select(
          `
          id,
          role_id,
          company_id,
          custom_roles (id, name, level),
          companies (name, company_type, logo_url)
        `
        )
        .eq("user_id", data.user.id)
        .eq("is_active", true)
        .limit(1);

      // Get user profile (needed in both branches)
      const { data: profile } = await supabaseAdmin
        .from("user_profiles")
        .select("*")
        .eq("user_id", data.user.id)
        .single();

      if (roleError || !userRoles || userRoles.length === 0) {
        const portalUser = await portalClientShape(data.user);
        if (portalUser) {
          return res.json({
            token:         data.session.access_token,
            refresh_token: data.session.refresh_token,
            user:          portalUser,
          });
        }
        return res.status(401).json({ error: "User not assigned to any company" });
      }

      const userRole = userRoles[0];
      const roleData = userRole.custom_roles;
      const companyData = userRole.companies;

      // Get user permissions
      const { data: permissions } = await supabaseAdmin
        .from("role_permissions")
        .select("permissions(name)")
        .eq("role_id", userRole.role_id);

      const permSet = new Set((permissions || []).map((p) => p.permissions.name));

      // Apply per-user permission overrides (same logic as /auth/me)
      const { data: overrides } = await supabaseAdmin
        .from('user_permission_overrides')
        .select('override_type, permissions(name)')
        .eq('user_id', data.user.id)
        .eq('company_id', userRole.company_id);
      for (const ov of (overrides || [])) {
        const name = ov.permissions?.name;
        if (!name) continue;
        if (ov.override_type === 'grant')  permSet.add(name);
        if (ov.override_type === 'revoke') permSet.delete(name);
      }
      const userPermissions = [...permSet];

      // Return user data and token
      const export_perms = await resolveExportPerms({ userId: data.user.id, companyId: userRole.company_id, role: roleData.level });
      // Per-user client access, so a restricted closer is filtered from the very
      // first render after login (null = unrestricted → unchanged behaviour).
      const clientAccessLogin = await require('../utils/businessConfig').getConfig(null, `client_access.${data.user.id}`, null);
      res.json({
        token:         data.session.access_token,
        refresh_token: data.session.refresh_token,
        user: {
          id: data.user.id,
          email: data.user.email,
          role: roleData.level,
          role_name: roleData.name,
          company_id: userRole.company_id,
          company_name: companyData.name,
          // This is the branch POST /auth/login actually returns from — it
          // builds the user from `companyData`, not the `ur.companies` shape
          // /auth/me uses. Adding company_type only there left a fresh login
          // with company_type undefined until /auth/me happened to refresh it,
          // so the shell fell back to the shared card order.
          company_type: companyData.company_type || null,
          company_logo_url: companyData.logo_url || null,
          first_name: profile?.first_name,
          last_name: profile?.last_name,
          permissions: userPermissions,
          client_access: (Array.isArray(clientAccessLogin) && clientAccessLogin.length) ? clientAccessLogin : null,
          export_perms,
        },
      });
    } catch (err) {
      console.error("Login error:", err);
      res.status(500).json({ error: "Login failed", details: err.message });
    }
  })
);

// ============================================================================
// POST /auth/signup - Sign up new user (with invitation code)
// ============================================================================
router.post(
  "/signup",
  [
    body("email").isEmail().normalizeEmail(),
    body("password").isLength({ min: 6 }),
    body("first_name").trim().isLength({ min: 1 }),
    body("last_name").trim().isLength({ min: 1 }),
    body("invitation_code").trim(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { email, password, first_name, last_name, invitation_code } = req.body;

    try {
      // For now, we'll skip invitation code validation (backend should issue codes)
      // This is a simplified signup - in production, validate the code

      // Create user in Supabase Auth
      const { data, error: signupError } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: false,
      });

      if (signupError || !data.user) {
        return res.status(400).json({
          error: signupError?.message || "Failed to create user",
        });
      }

      await restrictNewUser(data.user.id);   // new logins: global IP rules only

      // Create user profile
      const { error: profileError } = await supabaseAdmin
        .from("user_profiles")
        .insert({
          user_id: data.user.id,
          first_name,
          last_name,
          theme_preference: "light",
        });

      if (profileError) {
        console.error("Failed to create profile:", profileError);
      }

      res.status(201).json({
        message: "Signup successful. Please check your email to confirm.",
        user_id: data.user.id,
      });
    } catch (err) {
      console.error("Signup error:", err);
      res.status(500).json({ error: "Signup failed", details: err.message });
    }
  })
);

// ============================================================================
// PUT /auth/me/profile — Update own first_name / last_name
// ============================================================================
router.put('/me/profile', authMiddleware, [
  body('first_name').trim().isLength({ min: 1 }).optional(),
  body('last_name').trim().isLength({ min: 1 }).optional(),
], asyncHandler(async (req, res) => {
  const errs = validationResult(req);
  if (!errs.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errs.array() });

  const { first_name, last_name } = req.body;
  const userId = req.user.id;

  const updates = {};
  if (first_name !== undefined) updates.first_name = first_name;
  if (last_name  !== undefined) updates.last_name  = last_name;

  if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to update' });

  // Upsert profile row (in case it doesn't exist yet)
  const { error } = await supabaseAdmin
    .from('user_profiles')
    .upsert({ user_id: userId, ...updates }, { onConflict: 'user_id' });

  if (error) return res.status(400).json({ error: error.message });

  res.json({ message: 'Profile updated', first_name, last_name });
}));

// ============================================================================
// PUT /auth/me/password — Change own password (requires current_password)
// ============================================================================
router.put('/me/password', authMiddleware, [
  body('current_password').isLength({ min: 6 }),
  body('new_password').isLength({ min: 8 }),
], asyncHandler(async (req, res) => {
  const errs = validationResult(req);
  if (!errs.isEmpty()) return res.status(400).json({ error: 'Validation failed', details: errs.array() });

  const { current_password, new_password } = req.body;
  const email = req.user.email;

  // Verify current password by attempting sign-in
  const { error: signInErr } = await supabaseClient.auth.signInWithPassword({ email, password: current_password });
  if (signInErr) return res.status(400).json({ error: 'Current password is incorrect' });

  // Update password
  const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, { password: new_password });
  if (updateErr) return res.status(400).json({ error: updateErr.message });

  res.json({ message: 'Password updated successfully' });
}));

// ============================================================================
// POST /auth/logout - Logout (frontend handles token removal)
// ============================================================================
router.post("/logout", (req, res) => {
  // Token is removed on frontend localStorage
  res.json({ message: "Logged out successfully" });
});

// ============================================================================
// POST /auth/refresh - Refresh access token
// ============================================================================
router.post(
  "/refresh",
  [body("refresh_token").trim()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: "Validation failed" });
    }

    const { refresh_token } = req.body;

    try {
      const { data, error } = await supabaseClient.auth.refreshSession({
        refresh_token,
      });

      if (error || !data.session) {
        return res.status(401).json({ error: "Failed to refresh session" });
      }

      // A session must not be renewed from a network the user may not use.
      const ipBlock = await guardLogin(req, { user: data.user, session: data.session, event: 'refresh' });
      if (ipBlock) return res.status(ipBlock.status).json(ipBlock.body);

      res.json({
        token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
    } catch (err) {
      res.status(500).json({ error: "Token refresh failed" });
    }
  })
);

// ============================================================================
// POST /auth/invite - Send invitation email (SuperAdmin/CompanyAdmin only)
// ============================================================================
router.post(
  "/invite",
  authMiddleware,
  requireRole(['superadmin', 'company_admin']),
  [
    body("email").isEmail().normalizeEmail(),
    body("company_id").isUUID(),
    body("role_id").isUUID(),
    body("first_name").trim().optional(),
    body("last_name").trim().optional(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { email, company_id, role_id, first_name, last_name } = req.body;

    try {
      // Create user via Supabase invite (sends email automatically)
      const { data, error: inviteError } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
        redirectTo: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/accept-invite`,
        data: { first_name, last_name },
      });

      if (inviteError) {
        return res.status(400).json({ error: inviteError.message });
      }

      const userId = data.user.id;
      await restrictNewUser(userId, req.user?.id);   // new logins: global IP rules only

      // Create user profile
      await supabaseAdmin.from("user_profiles").upsert({
        user_id: userId,
        first_name: first_name || "",
        last_name: last_name || "",
        theme_preference: "light",
      });

      // Assign user to company with role
      await supabaseAdmin.from("user_company_roles").insert({
        user_id: userId,
        company_id,
        role_id,
        is_active: true,
      });

      res.status(201).json({
        message: "Invitation sent successfully",
        user_id: userId,
      });
    } catch (err) {
      res.status(500).json({ error: "Failed to send invitation", details: err.message });
    }
  })
);

// ============================================================================
// POST /auth/verify-email - Verify email token
// ============================================================================
router.post(
  "/verify-email",
  [body("token").trim()],
  asyncHandler(async (req, res) => {
    const { token } = req.body;

    try {
      const { data, error } = await supabaseClient.auth.verifyOtp({
        token_hash: token,
        type: "email",
      });

      if (error) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      res.json({
        message: "Email verified successfully",
        user_id: data.user?.id,
      });
    } catch (err) {
      res.status(500).json({ error: "Email verification failed" });
    }
  })
);

// ============================================================================
// POST /auth/forgot-password - Request password reset
// ============================================================================
router.post(
  "/forgot-password",
  [body("email").isEmail().normalizeEmail()],
  asyncHandler(async (req, res) => {
    const { email } = req.body;

    try {
      const { error } = await supabaseClient.auth.resetPasswordForEmail(email, {
        redirectTo: `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset-password`,
      });

      if (error) {
        console.error("Password reset error:", error);
      }

      // Always return success for security
      res.json({ message: "If email exists, password reset link has been sent" });
    } catch (err) {
      res.json({ message: "If email exists, password reset link has been sent" });
    }
  })
);

// ============================================================================
// POST /auth/reset-password - Confirm password reset
// ============================================================================
router.post(
  "/reset-password",
  [body("token_hash").trim().notEmpty(), body("new_password").isLength({ min: 6 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: "Validation failed", details: errors.array() });
    }

    const { token_hash, new_password } = req.body;

    try {
      // Step 1: Verify the OTP token to get the user identity
      const { data: otpData, error: otpError } = await supabaseClient.auth.verifyOtp({
        token_hash,
        type: "recovery",
      });

      if (otpError || !otpData?.user) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }

      // Step 2: Update password using admin API (bypasses session requirement)
      const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(
        otpData.user.id,
        { password: new_password }
      );

      if (updateError) {
        return res.status(400).json({ error: "Failed to update password" });
      }

      res.json({ message: "Password reset successfully" });
    } catch (err) {
      res.status(500).json({ error: "Password reset failed" });
    }
  })
);

// ============================================================================
// POST /auth/exchange
// Validates a Supabase access_token (from a magic-link hash) and returns the
// same login payload as POST /auth/login. Used by the /auth/impersonate page
// so the frontend can establish a session without knowing the user's password.
// No auth middleware — the token IS the credential.
// ============================================================================
router.post('/exchange', asyncHandler(async (req, res) => {
  const { access_token, refresh_token } = req.body;
  if (!access_token) return res.status(400).json({ error: 'access_token required' });

  // Validate the token and get the Supabase user
  const { data: { user }, error } = await supabaseAdmin.auth.getUser(access_token);
  if (error || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  // A magic-link sign-in is a sign-in: same network check as POST /login.
  const ipBlock = await guardLogin(req, { user, session: { access_token }, event: 'exchange' });
  if (ipBlock) return res.status(ipBlock.status).json(ipBlock.body);

  const userId = user.id;
  const email  = user.email;

  // Superadmin check
  const superadminEmails = (process.env.SUPERADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  if (user.app_metadata?.role === 'superadmin' || superadminEmails.includes(email.toLowerCase())) {
    const [{ data: allPerms }, { data: profile }] = await Promise.all([
      supabaseAdmin.from('permissions').select('name'),
      supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', userId).single(),
    ]);
    return res.json({
      token: access_token,
      refresh_token: refresh_token || null,
      user: {
        id: userId, email, role: 'superadmin', role_name: 'Super Admin',
        company_id: null, company_name: null,
        first_name: profile?.first_name, last_name: profile?.last_name,
        permissions: (allPerms || []).map(p => p.name),
      },
    });
  }

  // Readonly_admin — mirror the login fast-path (no company role) + governance.
  const readonlyEmails = (process.env.READONLY_ADMIN_EMAIL || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  if (user.app_metadata?.role === 'readonly_admin' || readonlyEmails.includes((email || '').toLowerCase())) {
    const [{ data: allPerms }, { data: roProfile }, governance] = await Promise.all([
      supabaseAdmin.from('permissions').select('name'),
      supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', userId).single(),
      resolveGovernance(userId),
    ]);
    return res.json({
      token: access_token,
      refresh_token: refresh_token || null,
      user: {
        id: userId, email, role: 'readonly_admin', role_name: governance.display_role_label || 'Read-only Admin',
        company_id: null, company_name: null,
        first_name: roProfile?.first_name, last_name: roProfile?.last_name,
        permissions: (allPerms || []).map(p => p.name),
        governance,
      },
    });
  }

  // Regular user — fetch role + company
  const [{ data: userRoles }, { data: profile }] = await Promise.all([
    supabaseAdmin
      .from('user_company_roles')
      .select('role_id, company_id, custom_roles(id, name, level), companies(name, company_type, logo_url, logo_light_url, logo_dark_url, internal_timezone)')
      .eq('user_id', userId).eq('is_active', true)
      .order('created_at', { ascending: false }).limit(1),
    supabaseAdmin.from('user_profiles').select('first_name, last_name').eq('user_id', userId).single(),
  ]);

  if (!userRoles?.length) return res.status(401).json({ error: 'User has no active company assignment' });

  const ur       = userRoles[0];
  const roleLevel = ur.custom_roles.level;

  let userPermissions = [];
  const { data: perms } = await supabaseAdmin
    .from('role_permissions').select('permissions(name)').eq('role_id', ur.role_id);
  const permSet = new Set((perms || []).map(p => p.permissions.name));

  const { data: overrides } = await supabaseAdmin
    .from('user_permission_overrides').select('override_type, permissions(name)')
    .eq('user_id', userId).eq('company_id', ur.company_id);
  for (const ov of (overrides || [])) {
    const name = ov.permissions?.name;
    if (!name) continue;
    if (ov.override_type === 'grant')  permSet.add(name);
    if (ov.override_type === 'revoke') permSet.delete(name);
  }
  userPermissions = [...permSet];

  const export_perms = await resolveExportPerms({ userId, companyId: ur.company_id, role: roleLevel });
  res.json({
    token: access_token,
    refresh_token: refresh_token || null,
    user: {
      id: userId, email, role: roleLevel, role_name: ur.custom_roles.name,
      company_id: ur.company_id, company_name: ur.companies?.name,
      company_type: ur.companies?.company_type || null,
      company_logo_url: ur.companies?.logo_url || null,
    company_logo_light_url: ur.companies?.logo_light_url || null,
    company_logo_dark_url:  ur.companies?.logo_dark_url  || null,
      company_timezone: ur.companies?.internal_timezone || 'Asia/Karachi',
      first_name: profile?.first_name, last_name: profile?.last_name,
      permissions: userPermissions,
      export_perms,
    },
  });
}));

module.exports = router;
