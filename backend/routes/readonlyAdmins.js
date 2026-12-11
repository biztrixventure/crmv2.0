// ============================================================================
// /api/readonly-admins — SuperAdmin tool for managing readonly_admin users.
//
//   GET    /readonly-admins              → list every user the system treats
//                                          as readonly_admin (env-stamped +
//                                          custom_roles assignment), each
//                                          enriched with their per-user nav
//                                          allowlist from business_config.
//   PUT    /readonly-admins/:userId/nav  → update the user's allowed tab IDs
//   POST   /readonly-admins              → create a new readonly_admin user
//                                          (auth user + role + initial nav)
//   DELETE /readonly-admins/:userId      → revoke role (deactivate the
//                                          custom_roles row + strip
//                                          app_metadata). NEVER deletes the
//                                          auth user — operator can re-grant
//                                          later without re-inviting.
//
// Per-user nav config lives under business_config keys shaped
// `readonly_admin.nav.<user_id>` = ["dashboard","calendar", ...]. Missing
// config = full SuperAdmin parity (current default after commit 17810d0).
// ============================================================================
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { setConfig } = require('../utils/businessConfig');
const {
  DEFAULT_FLAGS, EXPORT_AREAS, allExportOn, sanitizeFlags, sanitizeExport, cleanLabel,
  invalidateGovernance,
} = require('../utils/readonlyGovernance');

const { sanitizeWrites, catalog: writeCatalog } = require('../utils/readonlyWrites');

const router = express.Router();

// Only superadmin may use these routes. readonly_admin sees the page but the
// page itself never calls these endpoints from a readonly session.
router.use((req, res, next) => {
  if (req.user?.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin only.' });
  }
  next();
});

// business_config keys for each governance facet (scope 'global').
const NAV_KEY       = (uid) => `readonly_admin.nav.${uid}`;
const FLAGS_KEY     = (uid) => `readonly_admin.flags.${uid}`;
const COMPANIES_KEY = (uid) => `readonly_admin.companies.${uid}`;
const EXPORT_KEY    = (uid) => `readonly_admin.export.${uid}`;
const CONTROLS_KEY  = (uid) => `readonly_admin.controls.${uid}`;
const LABEL_KEY     = (uid) => `readonly_admin.label.${uid}`;
const WRITES_KEY    = (uid) => `readonly_admin.writes.${uid}`;
const DEFAULTS_KEY  = 'readonly_admin.defaults';

// Persist one governance facet + bust BOTH caches (businessConfig getConfig +
// the merged ro_gov cache) so /auth/me reflects the change on the RO's next load.
async function writeGov(key, value, updatedBy, uid) {
  await setConfig('global', key, value, updatedBy);   // clears businessConfig cache for key
  invalidateGovernance(uid || null);                  // clears merged governance cache
}

const cleanIdList = (v) => Array.isArray(v)
  ? [...new Set(v.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))].slice(0, 200)
  : null;

// Resolve the env list of readonly admin emails so the list endpoint can
// distinguish env-stamped from DB-assigned. Env users can't be revoked from
// the UI alone — the env var must change too.
const envReadonlyEmails = () =>
  new Set((process.env.READONLY_ADMIN_EMAIL || '')
    .split(',').map(e => e.trim().toLowerCase()).filter(Boolean));

router.get('/', asyncHandler(async (req, res) => {
  // Pull every auth user and the active custom_roles assignments. We
  // surface BOTH stamp paths so the operator sees who got there how:
  //   - env-stamped: email matches READONLY_ADMIN_EMAIL
  //   - app_metadata.role='readonly_admin' (env-stamped historically)
  //   - active user_company_roles row with custom_roles.level='readonly_admin'
  const envSet = envReadonlyEmails();
  const { data: authData, error: authErr } = await supabaseAdmin.auth.admin.listUsers({ perPage: 1000 });
  if (authErr) return res.status(500).json({ error: authErr.message });

  // Find role IDs whose level is readonly_admin so we can list active assigns.
  const { data: roles } = await supabaseAdmin
    .from('custom_roles').select('id, name').eq('level', 'readonly_admin');
  const roIds = (roles || []).map(r => r.id);

  let assignedUserIds = new Set();
  if (roIds.length) {
    const { data: ucr } = await supabaseAdmin
      .from('user_company_roles').select('user_id, company_id, role_id, is_active')
      .in('role_id', roIds).eq('is_active', true);
    (ucr || []).forEach(r => assignedUserIds.add(r.user_id));
  }

  // Pull every governance facet row in one shot.
  const { data: cfgRows } = await supabaseAdmin
    .from('business_config').select('key, value')
    .like('key', 'readonly_admin.%');
  const navByUserId = new Map();
  const flagsByUserId = new Map();
  const compByUserId = new Map();
  const expByUserId = new Map();
  const controlsByUserId = new Map();
  const labelByUserId = new Map();
  const writesByUserId = new Map();
  let roleDefaults = null;
  (cfgRows || []).forEach(r => {
    if (r.key === 'readonly_admin.defaults') { roleDefaults = r.value; return; }
    if (r.key.startsWith('readonly_admin.nav.'))       navByUserId.set(r.key.slice('readonly_admin.nav.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.flags.'))     flagsByUserId.set(r.key.slice('readonly_admin.flags.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.companies.')) compByUserId.set(r.key.slice('readonly_admin.companies.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.export.'))    expByUserId.set(r.key.slice('readonly_admin.export.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.controls.'))  controlsByUserId.set(r.key.slice('readonly_admin.controls.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.label.'))     labelByUserId.set(r.key.slice('readonly_admin.label.'.length), r.value);
    else if (r.key.startsWith('readonly_admin.writes.'))    writesByUserId.set(r.key.slice('readonly_admin.writes.'.length), r.value);
  });

  const users = (authData?.users || []).filter(u => {
    const e = (u.email || '').toLowerCase();
    return envSet.has(e)
      || u.app_metadata?.role === 'readonly_admin'
      || assignedUserIds.has(u.id);
  });

  // Pull profile names in one round-trip.
  const ids = users.map(u => u.id);
  let profileMap = {};
  if (ids.length) {
    const { data: profiles } = await supabaseAdmin
      .from('user_profiles').select('user_id, first_name, last_name').in('user_id', ids);
    (profiles || []).forEach(p => { profileMap[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim(); });
  }

  const enriched = users.map(u => {
    const e = (u.email || '').toLowerCase();
    return {
      id:           u.id,
      email:        u.email,
      name:         profileMap[u.id] || null,
      created_at:   u.created_at,
      last_sign_in: u.last_sign_in_at || null,
      via_env:      envSet.has(e),
      via_metadata: u.app_metadata?.role === 'readonly_admin',
      via_role:     assignedUserIds.has(u.id),
      first_name:   u.user_metadata?.first_name || null,
      last_name:    u.user_metadata?.last_name || null,
      // Sign-in paused by a superadmin (PUT /:userId/suspend).
      suspended:    !!(u.banned_until && new Date(u.banned_until) > new Date()),
      // EFFECTIVE values = per-user override ← role-default template ← hardcoded
      // default (mirrors resolveGovernance), so the manager displays exactly what
      // the server enforces — never a misleading "parity" for a restricted RO.
      nav_allowed:  navByUserId.get(u.id) ?? (Array.isArray(roleDefaults?.tabs) ? roleDefaults.tabs : null),
      flags:        sanitizeFlags(flagsByUserId.get(u.id), sanitizeFlags(roleDefaults?.flags, DEFAULT_FLAGS)),
      companies:    compByUserId.get(u.id) ?? (Array.isArray(roleDefaults?.companies) ? roleDefaults.companies : null),
      export:       sanitizeExport(expByUserId.get(u.id), sanitizeExport(roleDefaults?.export, allExportOn())),
      controls:     cleanIdList(controlsByUserId.get(u.id)) ?? (Array.isArray(roleDefaults?.controls) ? roleDefaults.controls : []),
      // Vanity role label shown in the RO's own profile/header. null = real label.
      display_role_label: cleanLabel(labelByUserId.get(u.id)) ?? cleanLabel(roleDefaults?.label) ?? null,
      // What they may CHANGE. Empty = read-only, which is every account until ticked.
      writes:       sanitizeWrites(writesByUserId.has(u.id) ? writesByUserId.get(u.id) : roleDefaults?.writes),
    };
  });

  res.json({
    readonly_admins: enriched,
    count: enriched.length,
    role_defaults: roleDefaults || null,   // the role-wide template (may be null)
    export_areas: EXPORT_AREAS,            // catalog for the manager UI
    write_areas: writeCatalog(),           // areas a write can be ticked for
    flag_keys: Object.keys(DEFAULT_FLAGS),
  });
}));

router.put('/:userId/nav', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const allowed = Array.isArray(req.body?.allowed) ? req.body.allowed : null;
  if (!allowed) return res.status(400).json({ error: '"allowed" must be an array of tab IDs.' });

  // Clean: keep strings only, dedup, cap at 64 entries.
  const clean = [...new Set(allowed.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))].slice(0, 64);
  await writeGov(NAV_KEY(userId), clean, req.user.id, userId);
  logger.success('READONLY_ADMIN_NAV', `Updated nav allowlist for ${userId}: ${clean.length} tabs`);
  res.json({ user_id: userId, nav_allowed: clean });
}));

router.put('/:userId/flags', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const clean = sanitizeFlags(req.body?.flags || req.body);
  await writeGov(FLAGS_KEY(userId), clean, req.user.id, userId);
  logger.success('READONLY_ADMIN_FLAGS', `Updated flags for ${userId}`);
  res.json({ user_id: userId, flags: clean });
}));

// Company scope — the ids this RO may see (server-enforced everywhere). An
// array = strictly those companies; an empty array = none; omit/null = clear
// the override → full parity (all companies).
router.put('/:userId/companies', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const raw = req.body?.companies;
  if (raw === null || raw === undefined) {
    // clear → parity: delete the key so resolveGovernance falls back to null(all)
    await supabaseAdmin.from('business_config').delete().eq('scope', 'global').eq('key', COMPANIES_KEY(userId));
    invalidateGovernance(userId);
    logger.success('READONLY_ADMIN_COMPANIES', `Cleared company scope for ${userId} (parity)`);
    return res.json({ user_id: userId, companies: null });
  }
  const clean = cleanIdList(raw) || [];
  await writeGov(COMPANIES_KEY(userId), clean, req.user.id, userId);
  logger.success('READONLY_ADMIN_COMPANIES', `Set company scope for ${userId}: ${clean.length} companies`);
  res.json({ user_id: userId, companies: clean });
}));

// Per-area export toggles ({ sales:true, transfers:false, ... }).
router.put('/:userId/export', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const clean = sanitizeExport(req.body?.export || req.body);
  await writeGov(EXPORT_KEY(userId), clean, req.user.id, userId);
  logger.success('READONLY_ADMIN_EXPORT', `Updated export areas for ${userId}`);
  res.json({ user_id: userId, export: clean });
}));

// Per-button controls — the list of DISABLED action keys (e.g.
// 'data-analyzer.send_batch'). Absent/empty = every action allowed (parity).
router.put('/:userId/controls', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const disabled = cleanIdList(req.body?.controls) || [];
  await writeGov(CONTROLS_KEY(userId), disabled, req.user.id, userId);
  logger.success('READONLY_ADMIN_CONTROLS', `Updated disabled controls for ${userId}: ${disabled.length}`);
  res.json({ user_id: userId, controls: disabled });
}));

// What this person may CHANGE: a list of '<area>.change' / '<area>.delete'
// keys (utils/readonlyWrites.js). An empty list = read-only again. Enforced in
// readonlyGuard; unknown keys are dropped, never stored.
router.put('/:userId/writes', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const clean = sanitizeWrites(req.body?.writes);
  await writeGov(WRITES_KEY(userId), clean, req.user.id, userId);
  logger.success('READONLY_ADMIN_WRITES', `Set write grants for ${userId}: ${clean.join(', ') || '(none)'}`, { by: req.user.id });
  res.json({ user_id: userId, writes: clean });
}));

// Display role label — the vanity role name the RO sees in their own profile /
// header (e.g. "Super Admin"). Display-only; never changes the enforced role.
// Empty string / blank clears it → the real "Read-only Admin" label is shown.
router.put('/:userId/label', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const label = cleanLabel(req.body?.display_role_label ?? req.body?.label);
  if (label) {
    await writeGov(LABEL_KEY(userId), label, req.user.id, userId);
  } else {
    // Clear → fall back to role-default / real label.
    await supabaseAdmin.from('business_config').delete().eq('scope', 'global').eq('key', LABEL_KEY(userId));
    invalidateGovernance(userId);
  }
  logger.success('READONLY_ADMIN_LABEL', `Set display label for ${userId}: ${label || '(cleared)'}`);
  res.json({ user_id: userId, display_role_label: label });
}));

// ── The account itself: name, email, password, pause ────────────────────────
// A readonly admin has no company assignment, so the ordinary user routes
// (keyed on an assignment id) cannot reach them. These are keyed on the auth
// user id and refuse anyone who is not a readonly admin -- above all a
// superadmin, whose password must never be settable from this screen.
async function roTarget(userId) {
  let target = null;
  try {
    const { data } = await supabaseAdmin.auth.admin.getUserById(userId);
    target = data?.user || null;
  } catch { /* falls through to 404 */ }
  if (!target) return { error: 'User not found.', status: 404 };
  const email = (target.email || '').toLowerCase();
  const superEnv = new Set((process.env.SUPERADMIN_EMAIL || '')
    .split(',').map(e => e.trim().toLowerCase()).filter(Boolean));
  if (target.app_metadata?.role === 'superadmin' || superEnv.has(email)) {
    return { error: 'This account is a superadmin, not a readonly admin.', status: 400 };
  }
  let isRo = target.app_metadata?.role === 'readonly_admin' || envReadonlyEmails().has(email);
  if (!isRo) {
    const { data: roles } = await supabaseAdmin.from('custom_roles').select('id').eq('level', 'readonly_admin');
    if (roles?.length) {
      const { data: ucr } = await supabaseAdmin.from('user_company_roles').select('id')
        .eq('user_id', userId).eq('is_active', true).in('role_id', roles.map(r => r.id)).limit(1);
      isRo = !!ucr?.length;
    }
  }
  if (!isRo) return { error: 'This account is not a readonly admin.', status: 400 };
  return { target };
}

router.put('/:userId/account', asyncHandler(async (req, res) => {
  const { target, error, status } = await roTarget(req.params.userId);
  if (error) return res.status(status).json({ error });
  const first = String(req.body?.first_name ?? '').trim();
  const last  = String(req.body?.last_name ?? '').trim();
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!first) return res.status(400).json({ error: 'A first name is required.' });
  if (first.length > 60 || last.length > 60) return res.status(400).json({ error: 'Name is too long (60 characters max per field).' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'That email address is not valid.' });

  const patch = { user_metadata: { ...(target.user_metadata || {}), first_name: first, last_name: last } };
  const emailChanged = !!email && email !== (target.email || '').toLowerCase();
  if (emailChanged) { patch.email = email; patch.email_confirm = true; }
  const { error: upErr } = await supabaseAdmin.auth.admin.updateUserById(target.id, patch);
  if (upErr) return res.status(400).json({ error: upErr.message });
  await supabaseAdmin.from('user_profiles').upsert({
    user_id: target.id, first_name: first, last_name: last || null, updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' });
  logger.success('READONLY_ADMIN_ACCOUNT', `Updated account ${target.id}${emailChanged ? ' (email changed)' : ''}`, { by: req.user.id });
  res.json({ user_id: target.id, first_name: first, last_name: last, email: emailChanged ? email : target.email });
}));

router.put('/:userId/password', asyncHandler(async (req, res) => {
  const { target, error, status } = await roTarget(req.params.userId);
  if (error) return res.status(status).json({ error });
  const password = String(req.body?.password || '');
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const { error: upErr } = await supabaseAdmin.auth.admin.updateUserById(target.id, { password });
  if (upErr) return res.status(400).json({ error: upErr.message });
  logger.success('READONLY_ADMIN_PASSWORD', `Password reset for ${target.id}`, { by: req.user.id });
  res.json({ user_id: target.id, ok: true });
}));

// Pause / resume sign-in. The role and every setting stay as they are, so
// resuming puts the person back exactly where they were. A session already
// open keeps working until its token runs out (up to an hour): Revoke is the
// tool for removing the access itself.
router.put('/:userId/suspend', asyncHandler(async (req, res) => {
  const { target, error, status } = await roTarget(req.params.userId);
  if (error) return res.status(status).json({ error });
  const suspended = req.body?.suspended === true;
  const { error: upErr } = await supabaseAdmin.auth.admin.updateUserById(target.id, {
    ban_duration: suspended ? '876000h' : 'none',
  });
  if (upErr) return res.status(400).json({ error: upErr.message });
  logger.success('READONLY_ADMIN_SUSPEND', `${suspended ? 'Paused' : 'Resumed'} sign-in for ${target.id}`, { by: req.user.id });
  res.json({ user_id: target.id, suspended });
}));

// Role-wide default TEMPLATE applied to every RO under their per-user overrides.
router.get('/defaults', asyncHandler(async (req, res) => {
  const { data } = await supabaseAdmin.from('business_config')
    .select('value').eq('scope', 'global').eq('key', DEFAULTS_KEY).maybeSingle();
  res.json({ defaults: data?.value || null, export_areas: EXPORT_AREAS, flag_keys: Object.keys(DEFAULT_FLAGS) });
}));

router.put('/defaults', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const value = {
    tabs:      cleanIdList(body.tabs),                        // null = parity (all)
    flags:     body.flags ? sanitizeFlags(body.flags) : undefined,
    companies: cleanIdList(body.companies),                   // null = parity (all)
    export:    body.export ? sanitizeExport(body.export) : undefined,
    controls:  cleanIdList(body.controls),                    // disabled action keys (null = none)
    label:     cleanLabel(body.label),                        // default vanity role label (null = real)
    writes:    Array.isArray(body.writes) ? sanitizeWrites(body.writes) : undefined,
  };
  // Drop undefined so the template only carries what the operator set.
  Object.keys(value).forEach(k => value[k] === undefined && delete value[k]);
  await setConfig('global', DEFAULTS_KEY, value, req.user.id);
  invalidateGovernance(null);   // every RO's merged config depends on the template
  logger.success('READONLY_ADMIN_DEFAULTS', 'Updated role-wide default template');
  res.json({ defaults: value });
}));

// Merged activity timeline for one RO: readonly_activity_log (tab/view/copy/
// blocked-write) UNION export_audit_log (exports/recordings), newest first.
router.get('/:userId/activity', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const [{ data: acts }, { data: exps }] = await Promise.all([
    supabaseAdmin.from('readonly_activity_log')
      .select('created_at, action_type, surface, dataset, record_id, http_method, path, detail, source')
      .eq('user_id', userId).order('created_at', { ascending: false }).limit(limit),
    supabaseAdmin.from('export_audit_log')
      .select('created_at, action_type, dataset, surface, status, deny_reason, row_count, filters_applied')
      .eq('user_id', userId).order('created_at', { ascending: false }).limit(limit),
  ]);
  const norm = [];
  (acts || []).forEach(a => norm.push({
    created_at: a.created_at, action_type: a.action_type, surface: a.surface,
    dataset: a.dataset, record_id: a.record_id, http_method: a.http_method,
    path: a.path, detail: a.detail, status: a.action_type === 'blocked_write' ? 'blocked' : 'ok',
    source: a.source, verified: a.source === 'server',
  }));
  (exps || []).forEach(e => norm.push({
    created_at: e.created_at, action_type: e.action_type, surface: e.surface,
    dataset: e.dataset, record_id: null, http_method: null, path: null,
    detail: { row_count: e.row_count, filters: e.filters_applied }, status: e.status,
    deny_reason: e.deny_reason, source: 'server', verified: true,
  }));
  norm.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json({ user_id: userId, activity: norm.slice(0, limit), count: norm.length });
}));

router.post('/', asyncHandler(async (req, res) => {
  const email      = String(req.body?.email || '').trim().toLowerCase();
  const password   = String(req.body?.password || '').trim();
  const first_name = String(req.body?.first_name || '').trim();
  const last_name  = String(req.body?.last_name || '').trim();
  const allowed    = Array.isArray(req.body?.allowed) ? req.body.allowed : null;
  const flags      = req.body?.flags ? sanitizeFlags(req.body.flags) : null;
  const companies  = req.body?.companies !== undefined ? cleanIdList(req.body.companies) : undefined;
  const exportCfg  = req.body?.export ? sanitizeExport(req.body.export) : null;
  // send_invite=true → use inviteUserByEmail so Supabase sends the welcome
  // email with a magic link to set their password. send_invite=false (or
  // missing) → use createUser with the supplied password (no email sent
  // because email_confirm=true short-circuits Supabase's confirmation).
  const sendInvite = req.body?.send_invite === true;

  if (!email) return res.status(400).json({ error: 'email is required' });
  if (!sendInvite && password.length < 8) {
    return res.status(400).json({ error: 'password must be at least 8 chars (or set send_invite=true to email a link)' });
  }

  let userId;
  if (sendInvite) {
    // Resolve the frontend base URL the same way the existing /users
    // invite-email path does. Without redirectTo, Supabase falls back to
    // the project's Site URL, which on a fresh project is empty / wrong
    // and the link 404s after Supabase verifies the OTP. With it set,
    // Supabase appends the access_token to this URL's hash fragment and
    // the AcceptInvite page picks it up.
    const appBase = (process.env.FRONTEND_URL || process.env.CORS_ORIGIN || 'http://localhost:5173').replace(/\/$/, '');
    const { data: invited, error: inviteErr } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
      data: { first_name, last_name, role: 'readonly_admin' },
      redirectTo: `${appBase}/accept-invite`,
    });
    if (inviteErr) return res.status(400).json({ error: inviteErr.message });
    userId = invited.user?.id;
    if (!userId) return res.status(500).json({ error: 'Invite sent but no user id returned.' });
    // Invite doesn't carry app_metadata; stamp the role on the returned id.
    try {
      await supabaseAdmin.auth.admin.updateUserById(userId, {
        app_metadata: { ...(invited.user?.app_metadata || {}), role: 'readonly_admin' },
      });
    } catch (e) { logger.warn('READONLY_ADMIN_CREATE', `metadata stamp on invite failed: ${e.message}`); }
  } else {
    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email, password, email_confirm: true,
      user_metadata: { first_name, last_name },
      app_metadata:  { role: 'readonly_admin' },
    });
    if (createErr) return res.status(400).json({ error: createErr.message });
    userId = created.user?.id;
    if (!userId) return res.status(500).json({ error: 'User created but no id returned.' });
  }

  // Profile row for the user-list display. Non-fatal.
  try {
    await supabaseAdmin.from('user_profiles').upsert({
      user_id: userId, first_name, last_name,
    }, { onConflict: 'user_id' });
  } catch { /* ignore */ }

  // Initial governance facets (nav / flags / companies / export).
  if (allowed && allowed.length) {
    const clean = [...new Set(allowed.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))].slice(0, 64);
    await writeGov(NAV_KEY(userId), clean, req.user.id, userId);
  }
  if (flags)                    await writeGov(FLAGS_KEY(userId), flags, req.user.id, userId);
  if (Array.isArray(companies)) await writeGov(COMPANIES_KEY(userId), companies, req.user.id, userId);
  if (exportCfg)                await writeGov(EXPORT_KEY(userId), exportCfg, req.user.id, userId);
  const initLabel = cleanLabel(req.body?.display_role_label ?? req.body?.label);
  if (initLabel)                await writeGov(LABEL_KEY(userId), initLabel, req.user.id, userId);
  if (Array.isArray(req.body?.controls)) await writeGov(CONTROLS_KEY(userId), cleanIdList(req.body.controls) || [], req.user.id, userId);
  if (Array.isArray(req.body?.writes))   await writeGov(WRITES_KEY(userId), sanitizeWrites(req.body.writes), req.user.id, userId);

  logger.success('READONLY_ADMIN_CREATE', `Created readonly_admin ${email} (${userId}) via ${sendInvite ? 'invite' : 'password'}`);
  res.status(201).json({ user_id: userId, email, invited: sendInvite });
}));

router.delete('/:userId', asyncHandler(async (req, res) => {
  const userId = req.params.userId;
  // ?permanent=true → wipe the auth user entirely (cascades user_profiles
  // via FK; business_config keys cleaned up explicitly below). Default
  // (no flag) only revokes the readonly_admin grant so re-grant is cheap.
  const permanent = String(req.query?.permanent || '').toLowerCase() === 'true';

  if (!permanent) {
    // Soft revoke: strip metadata role + deactivate role assignments.
    try {
      const { data: u } = await supabaseAdmin.auth.admin.getUserById(userId);
      if (u?.user) {
        const meta = { ...(u.user.app_metadata || {}) };
        if (meta.role === 'readonly_admin') {
          delete meta.role;
          await supabaseAdmin.auth.admin.updateUserById(userId, { app_metadata: meta });
        }
      }
    } catch (err) { logger.warn('READONLY_ADMIN_REVOKE', `metadata strip failed: ${err.message}`); }

    const { data: roles } = await supabaseAdmin
      .from('custom_roles').select('id').eq('level', 'readonly_admin');
    if (roles?.length) {
      await supabaseAdmin.from('user_company_roles')
        .update({ is_active: false })
        .eq('user_id', userId).in('role_id', roles.map(r => r.id));
    }
    await supabaseAdmin.from('business_config').delete()
      .eq('scope', 'global').in('key', [NAV_KEY(userId), FLAGS_KEY(userId), COMPANIES_KEY(userId), EXPORT_KEY(userId), CONTROLS_KEY(userId), LABEL_KEY(userId), WRITES_KEY(userId)]);
    invalidateGovernance(userId);
    logger.success('READONLY_ADMIN_REVOKE', `Soft-revoked readonly_admin from ${userId}`);
    return res.json({ user_id: userId, revoked: true, permanent: false });
  }

  // Permanent: wipe config + delete auth user.
  await supabaseAdmin.from('business_config').delete()
    .eq('scope', 'global').in('key', [NAV_KEY(userId), FLAGS_KEY(userId), COMPANIES_KEY(userId), EXPORT_KEY(userId), CONTROLS_KEY(userId), LABEL_KEY(userId), WRITES_KEY(userId)]);
    invalidateGovernance(userId);

  // Best-effort deactivate role assignments first so any FK on
  // user_company_roles → auth.users doesn't block the delete.
  const { data: roles } = await supabaseAdmin
    .from('custom_roles').select('id').eq('level', 'readonly_admin');
  if (roles?.length) {
    await supabaseAdmin.from('user_company_roles').delete()
      .eq('user_id', userId).in('role_id', roles.map(r => r.id));
  }

  const { error: delErr } = await supabaseAdmin.auth.admin.deleteUser(userId);
  if (delErr) {
    logger.error('READONLY_ADMIN_DELETE', `auth.admin.deleteUser failed: ${delErr.message}`);
    return res.status(500).json({ error: delErr.message });
  }
  logger.success('READONLY_ADMIN_DELETE', `PERMANENTLY deleted readonly_admin ${userId}`);
  res.json({ user_id: userId, revoked: true, permanent: true });
}));

module.exports = router;
