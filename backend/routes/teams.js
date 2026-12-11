// ============================================================================
// /api/teams — team structure per company (mig 211). ADDITIVE: teams group users
// for the org chart + team dashboards; they do NOT restrict existing access.
//
// Manage (create/edit/delete team, assign anyone): superadmin | company_admin |
// operations_manager (in that company). A team LEAD can manage their own team's
// membership. Everyone in the company can view the org chart; team reports are
// visible to managers + that team's lead/members. readonlyGuard blocks writes.
// ============================================================================
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { isSuperAdmin, getUserRole, isCompanyMember, isCloserSideScope, getCompanyType } = require('../models/helpers');
const { resolveTeamMemberIds, teamMetrics, invalidateTeamMemberCache } = require('../utils/teamMetrics');
const { attachAttainment } = require('../utils/quotaMetrics');
const { roReadsCompany } = require('../utils/readonlyGovernance');

const router = express.Router();
const MANAGER_LEVELS = ['company_admin', 'operations_manager'];

async function canManageCompany(req, companyId) {
  if (!companyId) return false;
  if (await isSuperAdmin(req.user.id)) return true;
  const r = await getUserRole(req.user.id, companyId);
  return MANAGER_LEVELS.includes(r?.role_level);
}
async function teamById(id) {
  const { data } = await supabaseAdmin.from('teams').select('*').eq('id', id).maybeSingle();
  return data;
}
// name lookup for a batch of user ids (never a raw UUID in the UI)
async function nameMap(ids) {
  const out = {};
  const uniq = [...new Set((ids || []).filter(Boolean))];
  if (!uniq.length) return out;
  const { data } = await supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', uniq);
  (data || []).forEach(p => { out[p.user_id] = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown'; });
  uniq.forEach(id => { if (!out[id]) out[id] = 'Unknown'; });
  return out;
}

// ── company roster (for the assign picker + unassigned detection) ─────────────
// Every active user of a company + their role + current team (if any).
router.get('/company-members', asyncHandler(async (req, res) => {
  const companyId = req.query.company_id;
  if (!companyId) return res.status(400).json({ error: 'company_id required' });
  // compliance_manager reads every company read-only (same rule as the rest of
  // the Compliance shell) — needed so it can pick a roster to assign a quiz to
  // outside its own home company.
  if (!(await isSuperAdmin(req.user.id)) && req.user.role !== 'compliance_manager' && !(await roReadsCompany(req, companyId)) && !(await isCompanyMember(req.user.id, companyId))) {
    return res.status(403).json({ error: 'Not a member of this company' });
  }
  const { data: ucr } = await supabaseAdmin.from('user_company_roles')
    .select('user_id, custom_roles(level)').eq('company_id', companyId).eq('is_active', true);
  const { data: tm } = await supabaseAdmin.from('team_members')
    .select('user_id, team_id, role_in_team').eq('company_id', companyId);
  const teamOf = Object.fromEntries((tm || []).map(m => [m.user_id, m]));
  const ids = (ucr || []).map(u => u.user_id);
  const names = await nameMap(ids);
  const members = (ucr || []).map(u => ({
    user_id: u.user_id, name: names[u.user_id] || 'Unknown', role: u.custom_roles?.level || null,
    team_id: teamOf[u.user_id]?.team_id || null, role_in_team: teamOf[u.user_id]?.role_in_team || null,
  }));
  res.json({ members });
}));

// ── list / org chart for a company ────────────────────────────────────────────
router.get('/', asyncHandler(async (req, res) => {
  const companyId = req.query.company_id;
  if (!companyId) return res.status(400).json({ error: 'company_id required' });
  // Same compliance_manager cross-company read exception as /company-members above.
  if (!(await isSuperAdmin(req.user.id)) && req.user.role !== 'compliance_manager' && !(await roReadsCompany(req, companyId)) && !(await isCompanyMember(req.user.id, companyId))) {
    return res.status(403).json({ error: 'Not a member of this company' });
  }
  const { data: teams } = await supabaseAdmin.from('teams').select('*')
    .eq('company_id', companyId).eq('is_active', true).order('created_at', { ascending: true });
  const { data: tm } = await supabaseAdmin.from('team_members').select('team_id, user_id, role_in_team').eq('company_id', companyId);
  const byTeam = {};
  (tm || []).forEach(m => { (byTeam[m.team_id] = byTeam[m.team_id] || []).push(m); });
  const leadIds = (teams || []).map(t => t.lead_user_id).filter(Boolean);
  const memberIds = (tm || []).map(m => m.user_id);
  const names = await nameMap([...leadIds, ...memberIds]);
  const decorated = (teams || []).map(t => ({
    ...t, lead_name: t.lead_user_id ? (names[t.lead_user_id] || 'Unknown') : null,
    member_count: (byTeam[t.id] || []).length,
    members: (byTeam[t.id] || []).map(m => ({ user_id: m.user_id, name: names[m.user_id] || 'Unknown', role_in_team: m.role_in_team })),
  }));
  res.json({ teams: decorated });
}));

// ── create ────────────────────────────────────────────────────────────────────
router.post('/', asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!b.company_id || !b.name) return res.status(400).json({ error: 'company_id and name required' });
  if (!(await canManageCompany(req, b.company_id))) return res.status(403).json({ error: 'Not allowed to manage teams for this company' });
  const row = {
    company_id: b.company_id, name: String(b.name).slice(0, 120), description: b.description || null,
    team_type: ['fronter', 'closer', 'mixed', 'general'].includes(b.team_type) ? b.team_type : 'general',
    lead_user_id: b.lead_user_id || null, parent_team_id: b.parent_team_id || null,
    goal_monthly_sales: b.goal_monthly_sales != null && b.goal_monthly_sales !== '' ? +b.goal_monthly_sales : null,
    goal_monthly_transfers: b.goal_monthly_transfers != null && b.goal_monthly_transfers !== '' ? +b.goal_monthly_transfers : null,
    color: b.color || null, lead_can_edit: !!b.lead_can_edit, created_by: req.user.id, updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabaseAdmin.from('teams').insert(row).select().single();
  if (error) return res.status(500).json({ error: error.message });
  // A lead is implicitly a member of their team too (org-chart completeness).
  if (row.lead_user_id) await addMember(data.id, data.company_id, row.lead_user_id, 'lead', req.user.id);
  logger.success('TEAMS', `Created team ${data.name} in company ${data.company_id}`);
  res.json({ team: data });
}));

// ── update ────────────────────────────────────────────────────────────────────
router.put('/:id', asyncHandler(async (req, res) => {
  const team = await teamById(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const isLead = team.lead_user_id === req.user.id;
  const canManage = await canManageCompany(req, team.company_id);
  // A lead may edit their OWN team only if the manager granted it (lead_can_edit).
  if (!canManage && !(isLead && team.lead_can_edit)) return res.status(403).json({ error: 'Not allowed to edit this team' });
  const b = req.body || {};
  const patch = { updated_at: new Date().toISOString() };
  if (b.name != null) patch.name = String(b.name).slice(0, 120);
  if (b.description !== undefined) patch.description = b.description || null;
  if (b.team_type && ['fronter', 'closer', 'mixed', 'general'].includes(b.team_type)) patch.team_type = b.team_type;
  if (b.color !== undefined) patch.color = b.color || null;
  if (b.goal_monthly_sales !== undefined) patch.goal_monthly_sales = b.goal_monthly_sales === '' || b.goal_monthly_sales == null ? null : +b.goal_monthly_sales;
  if (b.goal_monthly_transfers !== undefined) patch.goal_monthly_transfers = b.goal_monthly_transfers === '' || b.goal_monthly_transfers == null ? null : +b.goal_monthly_transfers;
  // lead + parent + active are manager-only (structural)
  if (canManage) {
    if (b.lead_user_id !== undefined) patch.lead_user_id = b.lead_user_id || null;
    if (b.parent_team_id !== undefined) patch.parent_team_id = b.parent_team_id || null;
    if (b.is_active !== undefined) patch.is_active = !!b.is_active;
    if (b.lead_can_edit !== undefined) patch.lead_can_edit = !!b.lead_can_edit;   // manager-only switch
  }
  const { data, error } = await supabaseAdmin.from('teams').update(patch).eq('id', team.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  if (patch.lead_user_id) await addMember(team.id, team.company_id, patch.lead_user_id, 'lead', req.user.id);
  res.json({ team: data });
}));

// ── delete (soft) ─────────────────────────────────────────────────────────────
router.delete('/:id', asyncHandler(async (req, res) => {
  const team = await teamById(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  if (!(await canManageCompany(req, team.company_id))) return res.status(403).json({ error: 'Not allowed' });
  await supabaseAdmin.from('teams').update({ is_active: false, updated_at: new Date().toISOString() }).eq('id', team.id);
  await supabaseAdmin.from('team_members').delete().eq('team_id', team.id);   // free the members (one-per-company)
  invalidateTeamMemberCache();
  res.json({ ok: true });
}));

// ── members ───────────────────────────────────────────────────────────────────
// Upsert on (user_id, company_id) MOVES a user to this team (one team per user
// per company). Returns the row.
async function addMember(teamId, companyId, userId, roleInTeam, addedBy) {
  const res = await supabaseAdmin.from('team_members').upsert(
    { team_id: teamId, user_id: userId, company_id: companyId, role_in_team: roleInTeam || 'member', added_by: addedBy },
    { onConflict: 'user_id,company_id' },
  );
  // The quota routes cache resolved member ids for 60s. Without this, allocating
  // to someone you just added failed with "not a member of this team" until the
  // TTL lapsed.
  invalidateTeamMemberCache();
  return res;
}
router.post('/:id/members', asyncHandler(async (req, res) => {
  const team = await teamById(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const isLead = team.lead_user_id === req.user.id;
  if (!(await canManageCompany(req, team.company_id)) && !isLead) return res.status(403).json({ error: 'Not allowed' });
  const userId = req.body?.user_id;
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  if (!(await isCompanyMember(userId, team.company_id))) return res.status(400).json({ error: 'User is not a member of this company' });
  const { error } = await addMember(team.id, team.company_id, userId, req.body?.role_in_team === 'lead' ? 'lead' : 'member', req.user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, team_id: team.id, user_id: userId });
}));
router.delete('/:id/members/:userId', asyncHandler(async (req, res) => {
  const team = await teamById(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const isLead = team.lead_user_id === req.user.id;
  if (!(await canManageCompany(req, team.company_id)) && !isLead) return res.status(403).json({ error: 'Not allowed' });
  await supabaseAdmin.from('team_members').delete().eq('team_id', team.id).eq('user_id', req.params.userId);
  invalidateTeamMemberCache();   // removal must be as immediate as addition
  res.json({ ok: true });
}));

// ── team report (progress + per-member leaderboard + trend + goal) ────────────
router.get('/:id/report', asyncHandler(async (req, res) => {
  const team = await teamById(req.params.id);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const isLead = team.lead_user_id === req.user.id;
  const isMember = !!(await supabaseAdmin.from('team_members').select('id').eq('team_id', team.id).eq('user_id', req.user.id).maybeSingle()).data;
  if (!(await canManageCompany(req, team.company_id)) && !isLead && !isMember && !(await roReadsCompany(req, team.company_id))) return res.status(403).json({ error: 'Not allowed' });
  const from = req.query.from || null, to = req.query.to || null;
  const includeSub = req.query.includeSub !== 'false';   // flexibility: this-team-only vs full rollup
  const ids = await resolveTeamMemberIds(team.id, { includeSub, companyId: team.company_id });
  const report = await teamMetrics({ ids, companyId: team.company_id, from, to });

  // Prior equal-length window → period-over-period momentum. Skipped when no
  // range is given so we never trigger a full-history scan.
  let previous = null, momentum = null;
  if (from && to) {
    const f = new Date(from), t2 = new Date(to);
    const len = Math.max(1, Math.round((t2 - f) / 864e5) + 1);
    const iso = (d) => d.toISOString().slice(0, 10);
    const pTo = new Date(f.getTime() - 864e5);
    const pFrom = new Date(pTo.getTime() - (len - 1) * 864e5);
    const prevRep = await teamMetrics({ ids, companyId: team.company_id, from: iso(pFrom), to: iso(pTo) });
    previous = prevRep.totals;
    const pct = (c, p) => (p > 0 ? +(100 * (c - p) / p).toFixed(1) : null);   // null = 'NEW' (no prior)
    momentum = {
      sales_pct:     pct(report.totals.sales, previous.sales),
      gross_pct:     pct(report.totals.gross, previous.gross),
      transfers_pct: pct(report.totals.transfers, previous.transfers),
      mrr_pct:       pct(report.totals.mrr, previous.mrr),
    };
  }

  // ── Targets now come from team_quotas (mig 216), NOT teams.goal_monthly_*.
  // Those two columns were one fixed metric pair on a monthly-only period with
  // no per-member split; the quota table supersedes them. They still exist in
  // the DB (a later cleanup drops them) but nothing reads them from here.
  //
  // Attainment is measured over each QUOTA's own window, never the report's
  // date filter — a monthly quota stays monthly while you look at a 7-day view,
  // otherwise the ring would read 12% every Monday morning and mean nothing.
  // Company type decides the side, not the viewer's role: a superadmin matches
  // no closer role, so a role-based answer told them a CLOSER company was
  // fronter-side and credited the wrong column. Role is only the fallback when
  // the company row can't be read.
  const coType = await getCompanyType(team.company_id);
  const closerSide = (coType === 'closer' || coType === 'fronter')
    ? coType === 'closer'
    : await isCloserSideScope(req.user.role, team.company_id);

  // ── Credited output, by SIDE. teamMetrics credits `sales`/`gross` through
  // closer_id and a fronter is never a sale's closer — so on a fronter company
  // every one of those fields is structurally zero. Measured on production:
  // all four live teams are fronter teams and every one reported 0 sales / $0
  // gross while between them having produced 73 approved deals worth $9,259.
  // That is why half the dashboard rendered empty.
  //
  // The raw fields stay exactly as they were (nothing downstream breaks); a
  // `credited_*` pair is added that resolves to the side this company is
  // actually judged on, and the UI reads those.
  const creditSales = (r) => (closerSide ? r.sales : r.fronted);
  const creditGross = (r) => (closerSide ? r.gross : r.fronted_gross);
  const creditMrr   = (r) => (closerSide ? r.mrr : (r.fronted_mrr || 0));
  report.members = (report.members || []).map(r => ({
    ...r,
    credited_sales: creditSales(r),
    credited_gross: creditGross(r),
    credited_mrr: creditMrr(r),
    credited_avg_deal: creditSales(r) ? +(creditGross(r) / creditSales(r)).toFixed(2) : null,
  }));
  report.totals = {
    ...report.totals,
    credited_sales: creditSales(report.totals),
    credited_gross: creditGross(report.totals),
    credited_mrr: creditMrr(report.totals),
    credited_avg_deal: creditSales(report.totals) ? +(creditGross(report.totals) / creditSales(report.totals)).toFixed(2) : null,
    credited_conversion: report.totals.transfers > 0
      ? +(100 * creditSales(report.totals) / report.totals.transfers).toFixed(1) : null,
  };

  const { data: quotaRows } = await supabaseAdmin.from('team_quotas').select('*')
    .eq('team_id', team.id).eq('status', 'active')
    .order('starts_at', { ascending: false });
  const quotas = await attachAttainment(quotaRows || [], {
    companyId: team.company_id, closerSide, memberIdsByTeam: { [team.id]: ids },
  });
  const teamQuotas   = quotas.filter(q => !q.user_id);
  const memberQuotas = quotas.filter(q => q.user_id);

  // Legacy `goal` shape kept verbatim so TeamAnalytics' pace ring keeps working
  // — it is just fed from the current-month quota now. Picks the newest live
  // quota for each metric so a team with both a July and an August target
  // reports the one running today.
  const today = new Date().toISOString().slice(0, 10);
  const live  = (key) => teamQuotas.find(q => q.metric === key && q.starts_at <= today && q.ends_at >= today)
                      || teamQuotas.find(q => q.metric === key) || null;
  const gSales = live('sales_won'), gTransfers = live('transfers');
  const goal = {
    monthly_sales:     gSales     ? Number(gSales.target_value)     : null,
    monthly_transfers: gTransfers ? Number(gTransfers.target_value) : null,
    // Percentages are the quota's own attainment, so this number and the Quotas
    // panel below it are the same figure from the same counter.
    sales_pct:     gSales     ? Math.round(gSales.pct ?? 0)     : null,
    transfers_pct: gTransfers ? Math.round(gTransfers.pct ?? 0) : null,
  };

  res.json({
    team: { id: team.id, name: team.name, team_type: team.team_type, lead_user_id: team.lead_user_id, lead_can_edit: team.lead_can_edit },
    ...report, goal, quotas: teamQuotas, member_quotas: memberQuotas,
    // The UI must not re-derive this from team_type: a team may be typed
    // 'general' while sitting in a closer company. Company type is the truth.
    side: closerSide ? 'closer' : 'fronter',
    previous, momentum, range: { from, to }, member_count: ids.length,
  });
}));

// ── my team (for the Manager shell) ───────────────────────────────────────────
router.get('/my', asyncHandler(async (req, res) => {
  const companyId = req.query.company_id || req.user.company_id;
  if (!companyId) return res.status(400).json({ error: 'company_id required' });
  // team I lead first, else the team I'm a member of
  const { data: led } = await supabaseAdmin.from('teams').select('*')
    .eq('company_id', companyId).eq('is_active', true).eq('lead_user_id', req.user.id).maybeSingle();
  let team = led;
  if (!team) {
    const { data: mem } = await supabaseAdmin.from('team_members').select('team_id').eq('company_id', companyId).eq('user_id', req.user.id).maybeSingle();
    if (mem) team = await teamById(mem.team_id);
  }
  if (!team) return res.json({ team: null });
  res.json({ team, is_lead: team.lead_user_id === req.user.id });
}));

module.exports = router;
