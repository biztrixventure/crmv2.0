const express = require('express');
const { body, validationResult } = require('express-validator');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const cardConfirm = require('../utils/cardConfirm');
const { etDateToUtcStart, etDateToUtcEnd } = require('../utils/etUtils');
const notifications = require('../utils/notificationService');
const { hasPermission, isSuperAdmin, isCompanyMember, isCloserSideScope } = require('../models/helpers');
const { requireFeature } = require('../utils/featureGate');
const { escapeOrValue, safeUuid } = require('../utils/searchSanitize');
const { applySort } = require('../utils/sortHelper');
const { applyColumnFilters, resolveColumnAccess } = require('../utils/columnFilter');
const { SALE_COLUMNS } = require('../config/recordColumns');
const { saleStatusCatalog } = require('../utils/statusCatalog');
const { statusCountsExact } = require('../utils/statusCounts');
const { excludePostDate, isPostDateDispo } = require('../utils/postDate');
const { shouldHideResellsForUser } = require('../utils/resellPrivacy');
const { titleCase, titleCaseFormData } = require('../utils/titleCase');
const { expandStateInFormData } = require('../utils/stateMap');
const { stampActor } = require('../utils/auditColumnGuard');
const { getConfig } = require('../utils/businessConfig');
const { onSalesActivityChanged: spiffOnSalesChanged } = require('../utils/spiffMetrics');

const router = express.Router();

// ============================================================================
// canAccessSale — the ONE cross-tenant guard for every :id-addressed sale route.
//
// WHY: several :id endpoints checked only the caller's ROLE ("is this person a
// manager?") and never whether the sale actually belonged to them. Because the
// role list included ordinary per-company roles (company_admin, closer_manager,
// fronter_manager, operations_manager), a manager at Company A could read — and
// on some routes mutate — ANY sale in the estate just by knowing its UUID, which
// deep-links and reference numbers hand out freely. Role is not authorisation:
// it must be paired with "…and this record is in a company you belong to".
//
// Access is granted when the caller is:
//   • the sale's own closer/creator/fronter (ownership), OR
//   • a genuinely cross-company role (superadmin / readonly_admin /
//     compliance_manager — these are cross-tenant by design per CLAUDE.md), OR
//   • a manager-tier role AND an active member of the sale's company.
// Everything else is denied. Fails CLOSED on a missing sale/company.
// ============================================================================
const SALE_MANAGER_ROLES = [
  'company_admin', 'manager', 'operations_manager', 'closer_manager', 'fronter_manager',
];
const SALE_GLOBAL_ROLES = ['superadmin', 'readonly_admin', 'compliance_manager'];

// The ONLY genuinely cross-tenant roles per CLAUDE.md. The customer-history /
// timeline / chain / group routes below used to lump company_admin and
// operations_manager in with these, which handed two ordinary per-company roles
// an unscoped, all-companies query — a company_admin could pull any other
// company's customer timeline and resell chain by phone or sale id.
const SALE_TRUE_GLOBAL     = ['compliance_manager', 'superadmin', 'readonly_admin'];
const COMPANY_SCOPED_ROLES = ['company_admin', 'operations_manager'];
// Scope a sales query to the caller's own company; a caller with no company
// resolves to a deliberately impossible id rather than an unfiltered query.
const scopeToOwnCompany = (query, companyId) =>
  companyId ? query.eq('company_id', companyId) : query.eq('id', '00000000-0000-0000-0000-000000000000');

async function canAccessSale(req, sale) {
  if (!sale) return false;
  const userId = req.user.id;
  const role   = req.user.role;
  if (sale.created_by === userId || sale.closer_id === userId || sale.fronter_id === userId) return true;
  if (SALE_GLOBAL_ROLES.includes(role)) return true;
  if (!SALE_MANAGER_ROLES.includes(role)) return false;
  if (!sale.company_id) return false;                      // fail closed
  if (sale.company_id === req.user.company_id) return true;
  return await isCompanyMember(userId, sale.company_id);   // multi-company managers
}

// READ-ONLY twin of canAccessSale, for opening one sale's detail. It adds the
// one case canAccessSale cannot see: a manager of a CLOSER company. Every sale
// is filed under the FRONTER company, so the company test above is false for
// them even on their own team's sale -- while GET /sales and /sales/search
// already list it for them (closer on their company's roster). The detail must
// open for exactly the rows those lists return. Never use this on a write.
async function canReadSale(req, sale) {
  if (await canAccessSale(req, sale)) return true;
  if (!sale || !sale.closer_id || !req.user.company_id) return false;
  if (!SALE_MANAGER_ROLES.includes(req.user.role)) return false;
  if (!(await isCloserSideScope(req.user.role, req.user.company_id))) return false;
  return await isCompanyMember(sale.closer_id, req.user.company_id);
}

// Load a sale's ownership columns and authorise in one step. Returns the sale on
// success, or null after having already sent the 404/403 response.
async function loadSaleForAccess(req, res, saleId, columns = 'id, company_id, created_by, closer_id, fronter_id') {
  const { data: sale } = await supabaseAdmin
    .from('sales').select(columns).eq('id', saleId).maybeSingle();
  if (!sale) { res.status(404).json({ error: 'Sale not found' }); return null; }
  if (!(await canAccessSale(req, sale))) { res.status(403).json({ error: 'Access denied' }); return null; }
  return sale;
}

// Resell privacy moved to utils/resellPrivacy.js — the Reports leaderboards now
// count sales server-side and have to apply the identical rule (see the note in
// that file). Imported below, not redefined.

// Client sort key -> real column lives in the shared catalog now
// (config/recordColumns.js SALE_COLUMNS). resolveColumnAccess derives the map
// applySort needs, per caller, so the sortable set and the per-column filter
// set are the same list and cannot drift — see utils/columnFilter.js.

// Generate a reference number like "MBH4220SBN"
function generateReferenceNo() {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const num   = '0123456789';
  const r = (s, n) => Array.from({ length: n }, () => s[Math.floor(Math.random() * s.length)]).join('');
  return r(alpha, 3) + r(num, 4) + r(alpha, 3);
}

// ============================================================================
// GET /sales/search?q=...&company_id=... — Fast full-text sale search
// Requires search_sales permission OR superadmin.
// Uses pg_trgm GIN indexes for sub-10ms partial match on name/phone/ref/vin.
// ============================================================================
router.get('/search', requireFeature('search_sales'), asyncHandler(async (req, res) => {
  const userId    = req.user.id;
  const userRole  = req.user.role;
  let companyId   = req.query.company_id || req.user.company_id;
  const q         = (req.query.q || '').trim();

  // Cross-tenant guard — the same one GET /sales applies. Without it this
  // endpoint took ?company_id= from anyone and only failed shut by accident
  // (hasPermission against a foreign company happens to return false).
  if (req.query.company_id && req.query.company_id !== req.user.company_id
      && !['superadmin', 'readonly_admin'].includes(userRole)
      && !(await isCompanyMember(userId, req.query.company_id))) {
    companyId = req.user.company_id;
  }

  if (!q || q.length < 2) return res.json({ sales: [], total: 0 });

  // Permission gate
  const superadmin  = await isSuperAdmin(userId);
  const canSearch   = superadmin || await hasPermission(userId, companyId, 'search_sales');
  if (!canSearch) {
    return res.status(403).json({ error: 'You do not have permission to search sale records' });
  }

  // Build OR filter across all searchable columns using ilike (leverages trgm GIN indexes)
  const s = escapeOrValue(q);
  const filter = [
    `customer_name.ilike.%${s}%`,
    `customer_phone.ilike.%${s}%`,
    `customer_phone_2.ilike.%${s}%`,
    `customer_email.ilike.%${s}%`,
    `reference_no.ilike.%${s}%`,
    `car_vin.ilike.%${s}%`,
    `client_name.ilike.%${s}%`,
  ].join(',');

  let searchQuery = supabaseAdmin
    .from('sales')
    .select('id,customer_name,customer_phone,customer_email,reference_no,car_year,car_make,car_model,car_vin,status,monthly_payment,sale_date,closer_id,fronter_id,plan,client_name,created_at,closer_disposition,charge_at,sale_group_id', { count: 'exact' });

  // Search must return exactly the rows GET /sales would return for this caller
  // — no more (a leak) and no fewer (this used to filter closer-side callers by
  // company_id, which sales never carry for a closer company, so every search
  // came back empty).
  if (['superadmin', 'readonly_admin'].includes(userRole)) {
    if (req.query.company_id) searchQuery = searchQuery.eq('company_id', req.query.company_id);
  } else if (userRole === 'closer') {
    searchQuery = searchQuery.eq('closer_id', userId);
  } else if (userRole === 'fronter') {
    searchQuery = searchQuery.eq('fronter_id', userId);
  } else if (await isCloserSideScope(userRole, companyId)) {
    const { data: coUsers } = await supabaseAdmin
      .from('user_company_roles').select('user_id')
      .eq('company_id', companyId).eq('is_active', true);
    const closerUserIds = (coUsers || []).map(u => u.user_id);
    if (!closerUserIds.length) return res.json({ sales: [], total: 0 });
    searchQuery = searchQuery.in('closer_id', closerUserIds);
  } else if (companyId) {
    searchQuery = searchQuery.eq('company_id', companyId);
  } else {
    return res.json({ sales: [], total: 0 });   // never fall through unscoped
  }
  const { data, error, count } = await searchQuery
    .or(filter)
    .order('created_at', { ascending: false })
    .limit(30);

  if (error) return res.status(500).json({ error: error.message });

  logger.info('SEARCH_SALES', `q="${q}", hits=${count}, user=${userId}`);
  // Item 5.2 — bundle sizes for the result page ("N-car deal" chip).
  const searchGroupIds = [...new Set((data || []).map(s => s.sale_group_id).filter(Boolean))];
  const searchGroupCount = {};
  if (searchGroupIds.length) {
    const { data: g } = await supabaseAdmin.from('sales').select('sale_group_id').in('sale_group_id', searchGroupIds);
    (g || []).forEach(r => { searchGroupCount[r.sale_group_id] = (searchGroupCount[r.sale_group_id] || 0) + 1; });
  }
  res.json({ sales: (data || []).map(s => ({ ...s, group_count: s.sale_group_id ? (searchGroupCount[s.sale_group_id] || 0) : 0 })), total: count || 0 });
}));

// ============================================================================
// GET /sales - List sales (role-based filtering)
// ============================================================================
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const userRole = req.user.role;
    let companyId = req.query.company_id || req.user.company_id;
    // Cross-tenant guard: a non-superadmin may only scope to a company they
    // belong to. A foreign company_id falls back to their own — never another
    // tenant's data. (Admins are handled explicitly in the branch below.)
    if (req.query.company_id && req.query.company_id !== req.user.company_id
        && !['superadmin', 'readonly_admin'].includes(userRole)
        && !(await isCompanyMember(userId, req.query.company_id))) {
      companyId = req.user.company_id;
    }
    const { status, disposition, charge_from, charge_to, search, page = 1, limit = 50, date_from, date_to, user_id, sort_by, sort_dir, filters, exclude_post_date, incentive_status } = req.query;

    logger.info('GET_SALES', `user=${userId}, role=${userRole}, company=${companyId}`);

    // NOTE: the nested transfer's form_data is intentionally NOT selected — it's
    // a large JSONB the list view never reads (the drawer uses the sale's own
    // form_data), so shipping it per row was pure egress waste. Keep the cheap
    // id/status/created_by in case a caller needs the linkage.
    // Which columns THIS caller may sort/filter on (narrowed for a masked RO).
    const access = await resolveColumnAccess(req, SALE_COLUMNS);

    // ── Scope, expressed as REPLAYABLE STEPS ───────────────────────────────
    // Each filter is pushed as a closure instead of mutating one builder, so
    // the identical chain can be rebuilt from scratch. That is what makes the
    // status count strip trustworthy: the boxes are counted from these same
    // steps minus `status`, so a box and the list it filters cannot disagree.
    // Supabase builders are single-use, so sharing one object would let the
    // first status consume it and return nothing for the rest.
    //
    // Every early return answers with the same shape the success path does, or
    // the client reads `status_counts` off undefined.
    const steps = [];
    const emptyPage = () => res.json({
      sales: [], total: 0, page: parseInt(page), limit: parseInt(limit),
      status_counts: {}, status_catalog: [],
    });

    if (['superadmin', 'readonly_admin'].includes(userRole)) {
      // Apply company filter only when admin explicitly passes company_id param
      if (req.query.company_id) {
        const { data: co } = await supabaseAdmin
          .from('companies').select('company_type').eq('id', req.query.company_id).single();
        if (co?.company_type === 'fronter') {
          const cid = req.query.company_id;
          steps.push(q => q.eq('company_id', cid));
        } else {
          const { data: coUsers } = await supabaseAdmin
            .from('user_company_roles').select('user_id')
            .eq('company_id', req.query.company_id).eq('is_active', true);
          const closerUserIds = (coUsers || []).map(u => u.user_id);
          if (!closerUserIds.length) return emptyPage();
          steps.push(q => q.in('closer_id', closerUserIds));
        }
      }
      // else: no filter — global view
    } else if (userRole === 'closer') {
      // Closer: their own sales only, regardless of which company_id the sale has
      steps.push(q => q.eq('closer_id', userId));
    } else if (userRole === 'fronter') {
      // Individual FRONTER: only the sales they are CREDITED for (fronter_id),
      // NOT the whole fronter company — matches how stats + transfers scope a
      // fronter. Resells belong to the closer company, so hide them per config.
      steps.push(q => q.eq('fronter_id', userId));
      if (await shouldHideResellsForUser(userRole, companyId, 'fronter')) {
        steps.push(q => q.eq('is_resell', false));
      }
    } else if (companyId) {
      // Detect company type to determine scoping strategy
      const { data: co } = await supabaseAdmin
        .from('companies').select('company_type').eq('id', companyId).single();

      if (co?.company_type === 'fronter') {
        // Fronter-side MANAGERS (fronter_manager / ops / company_admin): the whole
        // fronter company downstream sales (they inherit its company_id).
        steps.push(q => q.eq('company_id', companyId));
        if (await shouldHideResellsForUser(userRole, companyId, 'fronter')) {
          steps.push(q => q.eq('is_resell', false));
        }
      } else {
        // Closer-side (closer_manager, ops_manager, company_admin, compliance_manager):
        // scope by closer_id across all users in this company
        const { data: coUsers } = await supabaseAdmin
          .from('user_company_roles').select('user_id')
          .eq('company_id', companyId).eq('is_active', true);
        const closerUserIds = (coUsers || []).map(u => u.user_id);
        if (!closerUserIds.length) return emptyPage();
        steps.push(q => q.in('closer_id', closerUserIds));
      }
    } else {
      // Non-privileged user with no resolvable company → never fall through to an
      // unscoped (global) query. Return nothing.
      return emptyPage();
    }

    // Agent filter: managers can scope to a specific closer
    const isManagerRole = !['closer', 'fronter'].includes(userRole);
    const safeCloserId = safeUuid(user_id);
    if (safeCloserId && isManagerRole) steps.push(q => q.eq('closer_id', safeCloserId));

    // Closer-facing "incentive status" — a derived read of two payout columns
    // (mig 244/246), not a column of its own. Mirrors incentivePill() in
    // StaffShell.jsx exactly: no payout_confirmed row (NULL) reads as pending.
    if (incentive_status) {
      const vals = String(incentive_status).split(',').filter(Boolean);
      const orParts = [];
      if (vals.includes('not_eligible')) orParts.push('payout_confirmed.eq.no');
      if (vals.includes('pending'))      orParts.push('payout_confirmed.eq.pending', 'payout_confirmed.is.null');
      if (vals.includes('eligible'))     orParts.push('and(payout_confirmed.eq.yes,paid_to_closer.eq.false)');
      if (vals.includes('paid'))         orParts.push('and(payout_confirmed.eq.yes,paid_to_closer.eq.true)');
      if (orParts.length) steps.push(q => q.or(orParts.join(',')));
    }
    // Disposition tab filter (closer_disposition) — drives the dynamic per-
    // disposition tabs (e.g. "Post Date"). Generic: the frontend resolves which
    // value is the post-date one from the live form-field options and passes it.
    if (disposition) steps.push(q => q.eq('closer_disposition', disposition));
    // …and its inverse: every OTHER section hides un-charged post-dates, so the
    // list agrees with the stat counters (which now exclude them unconditionally
    // — utils/postDate.js). Opt-in rather than automatic because this endpoint
    // also backs exports and admin tooling, which must still be able to see
    // every row; the closer/manager shells pass the flag, those callers don't.
    // Same clause compliance.js uses. NULL-safe.
    else if (exclude_post_date === 'true' || exclude_post_date === true) steps.push(q => excludePostDate(q));
    // Charge-date window (post-dated sales) — closer + compliance Post Date tabs.
    if (charge_from) steps.push(q => q.gte('charge_at', charge_from));
    if (charge_to)   steps.push(q => q.lte('charge_at', charge_to));
    // Date filter keys on sale_date (the business day the sale happened) so the
    // "Today" preset and any custom range match what the UI Date column shows.
    // Bulk-uploaded April sales no longer count as "Today" just because they
    // were inserted today. sale_date is a DATE column → string compare works.
    if (date_from) steps.push(q => q.gte('sale_date', date_from));
    if (date_to)   steps.push(q => q.lte('sale_date', date_to));
    if (search) {
      const s = escapeOrValue(search);
      steps.push(q => q.or(
        `customer_name.ilike.%${s}%,` +
        `customer_phone.ilike.%${s}%,` +
        `reference_no.ilike.%${s}%,` +
        `client_name.ilike.%${s}%`
      ));
    }
    // Per-column header filters LAST, so they narrow inside the role/company
    // scope established above rather than around it.
    steps.push(q => applyColumnFilters(q, filters, SALE_COLUMNS, access.blocked));

    /**
     * Replay every step onto a fresh builder. The count strip passes a lighter
     * select: it needs no rows and no embedded transfer, only the count.
     */
    const scoped = (selectCols, selectOpts) => steps.reduce(
      (q, step) => step(q),
      supabaseAdmin.from('sales').select(selectCols, selectOpts),
    );

    let query = applySort(
      scoped(`*, transfers(id, status, created_by)`, { count: 'exact' }),
      sort_by, sort_dir, access.sortMap, { col: 'created_at', asc: false },
    );
    if (status) {
      // A closer's own "My Sales" filter bar picks several at once
      // (MultiFilterSelect); a single value keeps the plain .eq() it always had.
      const statusList = status.split(',').filter(Boolean);
      query = statusList.length > 1 ? query.in('status', statusList) : query.eq('status', statusList[0] || status);
    }

    const offset = (page - 1) * limit;
    query = query.range(offset, offset + parseInt(limit) - 1);

    const { data, error, count } = await query;

    if (error) {
      logger.error('GET_SALES', 'Query failed', error);
      return res.status(500).json({ error: error.message });
    }

    // ── Clickable status dashboard ─────────────────────────────────────────
    // Counted from `steps` minus status, so every box matches the list it
    // filters under every combination of date range, agent, disposition,
    // search and column filter. The statuses come from the company's own
    // catalog, so this strip shows the same five the Overview's Sales section
    // does rather than the eleven-key legacy list.
    //
    // includeZero keeps the box SET stable: a box that disappears when its
    // count hits 0 makes the dashboard look broken and shifts the other boxes
    // under the cursor mid-click.
    //
    // Page 1 only — the totals do not change between pages of the same query,
    // and every filter change resets to page 1. null on later pages means
    // "unchanged", and the client keeps what it has.
    let status_counts = null;
    const statusCatalogList = await saleStatusCatalog(companyId);
    if (parseInt(page) === 1) {
      status_counts = await statusCountsExact(
        () => scoped('id', { count: 'exact', head: true }),
        statusCatalogList.map(c => c.key),
        { includeZero: true },
      );
    }

    // Enrich with closer AND fronter names.
    //
    // The fronter half was missing, which is why the Manager shell's Team Sales
    // table rendered an em-dash in every Fronter cell: that column reads
    // `s.fronter_name` and nothing here ever set it. /compliance/sales has
    // always resolved it, which is why the same record shows a fronter there
    // and a blank here.
    //
    // Same NULL fallback as compliance: sales.fronter_id is empty on legacy
    // rows (written before the column was populated) and on bulk-uploaded sales
    // whose file carried no fronter — in both cases the LINKED TRANSFER's
    // created_by IS the fronter for that lead by definition. The transfer is
    // already embedded in this query's select (`transfers(id, status,
    // created_by)`), so the fallback costs no extra round-trip.
    const resolvedFronterId = (s) => s.fronter_id || s.transfers?.created_by || null;

    // One profile query for both roles rather than two — the ids go into the
    // same .in() list, so adding the fronter name adds no query at all.
    const closerIds  = [...new Set((data || []).map(s => s.closer_id).filter(Boolean))];
    const fronterIds = [...new Set((data || []).map(resolvedFronterId).filter(Boolean))];
    const lookupIds  = [...new Set([...closerIds, ...fronterIds])];
    const closerProfileMap = {};
    if (lookupIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('user_profiles')
        .select('user_id, first_name, last_name')
        .in('user_id', lookupIds);
      (profiles || []).forEach(p => { closerProfileMap[p.user_id] = p; });
    }
    const profileName = (id) => {
      const p = id ? closerProfileMap[id] : null;
      return p ? (`${p.first_name || ''} ${p.last_name || ''}`.trim() || null) : null;
    };

    // Item 5.2 — bundle sizes for this page (one set-based count query) so the
    // closer's own list can chip "N-car deal". No-op pre-mig-165.
    const listGroupIds = [...new Set((data || []).map(s => s.sale_group_id).filter(Boolean))];
    const listGroupCount = {};
    if (listGroupIds.length) {
      const { data: g } = await supabaseAdmin.from('sales').select('sale_group_id').in('sale_group_id', listGroupIds);
      (g || []).forEach(r => { listGroupCount[r.sale_group_id] = (listGroupCount[r.sale_group_id] || 0) + 1; });
    }

    const enriched = (data || []).map(s => {
      const frId = resolvedFronterId(s);
      return {
        ...s,
        closer_name: profileName(s.closer_id) || 'Unknown',
        // Surface the RESOLVED id as well, so a UI linking to the fronter's
        // profile doesn't have to repeat the transfer fallback itself.
        fronter_id:   s.fronter_id || frId,
        // '—' rather than 'Unknown': a sale genuinely can have no fronter (a
        // closer self-generated it), and labelling that "Unknown" reads as a
        // lookup failure. The closer above keeps 'Unknown' — every sale has one.
        fronter_name: profileName(frId) || '—',
        group_count: s.sale_group_id ? (listGroupCount[s.sale_group_id] || 0) : 0,
      };
    });

    res.json({
      sales: enriched,
      total: count || 0,
      page: parseInt(page),
      limit: parseInt(limit),
      // What the header menu may offer — resolved server-side per caller.
      columns: access.catalog,
      // The clickable status strip, and the vocabulary that produced it. They
      // travel together so the client renders the labels that were actually
      // counted rather than its own copy of the catalog.
      status_counts, status_catalog: statusCatalogList,
    });
  })
);

// ============================================================================
// POST /sales - Create sale (closer fills full sale details)
// ============================================================================
router.post(
  '/',
  [
    body('company_id').isUUID().optional(),
    body('transfer_id').isUUID().optional(),
    // Customer info
    body('customer_name').trim().notEmpty().withMessage('Customer name is required'),
    body('customer_phone').trim().notEmpty().withMessage('Phone number is required'),
    body('customer_phone_2').trim().optional(),
    body('customer_email').trim().optional({ nullable: true, checkFalsy: true }),
    body('customer_address').trim().optional(),
    // Vehicle info
    body('car_year').isInt({ min: 1900, max: 2100 }).optional({ nullable: true, checkFalsy: true }),
    body('car_make').trim().optional(),
    body('car_model').trim().optional(),
    body('car_miles').isInt({ min: 0 }).optional({ nullable: true, checkFalsy: true }),
    body('car_vin').trim().optional(),
    // Deal info
    body('plan').trim().optional(),
    body('down_payment').isFloat({ min: 0 }).optional({ nullable: true, checkFalsy: true }),
    body('monthly_payment').isFloat({ min: 0 }).optional({ nullable: true, checkFalsy: true }),
    body('payment_due_note').trim().optional(),
    body('reference_no').trim().optional(),
    body('client_name').trim().optional(),
    body('fronter_id').isUUID().optional({ nullable: true, checkFalsy: true }),
    body('sale_date').isISO8601().optional({ nullable: true, checkFalsy: true }),
    body('status').isIn(['open', 'sold', 'cancelled', 'follow_up', 'closed_won', 'closed_lost']).optional(),
    body('form_data').isObject().optional(),
    body('closer_disposition').trim().optional(),
    // Multi-car: extra vehicles for the same customer/transfer. Each becomes its
    // own sale row sharing the customer columns but with its own car + deal fields.
    body('additional_cars').isArray().optional(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    // Card confirmation (mig 367): name on card, billing address, card number +
    // expiry, filled in by the closer in a popup before the sale is sent.
    // Checked BEFORE anything is written, so a bad one never leaves a half-made
    // sale. It is NOT required here on purpose: the popup is what makes
    // everyone fill it, and a hard requirement on the server would refuse
    // every sale from a browser tab still on the previous build.
    // Switched off in Business Rules -> Payment Confirmation = nothing is
    // checked and nothing is stored, even when a browser tab that loaded
    // before the switch still sends one.
    let cardValue = null;
    const payCfg = req.body.card_confirmation != null ? await cardConfirm.load(req.user.company_id) : null;
    if (payCfg && payCfg.enabled) {
      const checked = cardConfirm.clean(req.body.card_confirmation);
      if (!checked.ok) return res.status(400).json({ error: checked.error, code: 'CARD_CONFIRM_INVALID' });
      // "No, nothing to enter" is refused for a mode a superadmin marked as
      // "must be entered" in Business Rules (mig 369).
      if (!cardConfirm.maySkip(payCfg, checked.value)) {
        return res.status(400).json({ error: 'The payment details are required for this payment mode.', code: 'CARD_CONFIRM_INVALID' });
      }
      cardValue = checked.value;
    }

    const userId = req.user.id;
    // company_id comes from the TRANSFER (fronter company) if linked,
    // otherwise from the closer's own company (for direct sales)
    let companyId = req.body.company_id || req.user.company_id;

    if (!companyId) {
      return res.status(400).json({ error: 'Company ID is required' });
    }

    // Toggleable: create_sale. Checked against the user's OWN company (not the
    // sale's, which can be the fronter company). Migration 136 grants create_sale
    // to the roles that create sales today, so this only bites when revoked.
    if (req.user.role !== 'superadmin' && !(await hasPermission(userId, req.user.company_id, 'create_sale'))) {
      return res.status(403).json({ error: 'You do not have permission to create sales' });
    }

    logger.info('CREATE_SALE', `user=${userId}, company=${companyId}`);

    const {
      transfer_id,
      customer_name, customer_phone, customer_phone_2, customer_email, customer_address,
      car_year, car_make, car_model, car_miles, car_vin,
      plan, down_payment, monthly_payment, payment_due_note,
      reference_no, client_name, fronter_id,
      sale_date, status, form_data, closer_disposition, charge_at,
      additional_cars,
    } = req.body;

    // Fairness: the fronter who generated the lead must get credit even if the
    // closer leaves the fronter field blank. Defaulted from transfer.created_by
    // (the fronter who made/confirmed the transfer) below.
    let transferFronterId = null;

    // If linked to a transfer, validate it. Multiple sales may now share one
    // transfer (one per vehicle), so the previous one-sale-per-transfer guard
    // is gone.
    if (transfer_id) {
      const { data: transfer, error: tErr } = await supabaseAdmin
        .from('transfers').select('*').eq('id', transfer_id).single();
      if (tErr || !transfer) return res.status(404).json({ error: 'Transfer not found' });

      // Sale inherits the FRONTER company's company_id so it appears in their records
      if (transfer.company_id) companyId = transfer.company_id;
      // The transfer's creator is the fronter — credit them when not overridden.
      transferFronterId = transfer.created_by || null;

      // Auto-complete the transfer; if unassigned, claim it for the closer
      const transferUpdates = await stampActor('transfers', { status: 'completed', updated_at: new Date().toISOString() }, userId);
      if (!transfer.assigned_closer_id) {
        transferUpdates.assigned_closer_id = userId;
        transferUpdates.assigned_to        = userId;
      }
      await supabaseAdmin.from('transfers').update(transferUpdates).eq('id', transfer_id);
    }

    const saleDate = sale_date || new Date().toISOString().split('T')[0];

    // G16 manual parity — reference_no collision check on create. If the
    // closer typed (or pasted) a ref that's already in use anywhere in
    // the system, reject up-front with a precise message rather than
    // bouncing off the mig 077 unique index with a generic 23505.
    const refsToCheck = [reference_no, ...(Array.isArray(additional_cars) ? additional_cars.map(c => c.reference_no) : [])]
      .map(r => String(r || '').trim()).filter(Boolean);
    // MULTI-CAR: the cars of ONE submit are checked against each other too.
    // Two cars sharing a Reference No hit the unique index and came back as a
    // raw 500; the same VIN for the same client on two cars is one car keyed
    // twice, and the VIN rule (mig 091) then silently retires one of the sales
    // -- 6 of 194 bundles had been saved that way.
    if (Array.isArray(additional_cars) && additional_cars.length) {
      const lower = refsToCheck.map(r => r.toLowerCase());
      const dupRef = refsToCheck.find((r, i) => lower.indexOf(r.toLowerCase()) !== i);
      if (dupRef) {
        return res.status(409).json({ error: `Reference No "${dupRef}" is on two of the cars in this sale. Each car needs its own.`, code: 'REF_COLLISION' });
      }
      const seen = new Set();
      const cars = [{ car_vin, client_name }, ...additional_cars.map(c => ({ car_vin: c.car_vin, client_name: c.client_name || client_name }))];
      for (const c of cars) {
        const vin = String(c.car_vin || '').trim().toUpperCase();
        if (!vin) continue;
        const key = `${vin}|${String(c.client_name || '').trim().toLowerCase()}`;
        if (seen.has(key)) {
          return res.status(409).json({ error: `VIN ${vin} is on two of the cars in this sale for the same client. Each car needs its own VIN.`, code: 'DUP_FINGERPRINT' });
        }
        seen.add(key);
      }
    }
    if (refsToCheck.length) {
      const { data: collisions } = await supabaseAdmin
        .from('sales').select('id, reference_no, customer_name, sale_date')
        .in('reference_no', refsToCheck);
      if (collisions?.length) {
        return res.status(409).json({
          error: `Reference No "${collisions[0].reference_no}" already exists on sale ${collisions[0].id.slice(0,8)} (${collisions[0].customer_name || '—'} · ${collisions[0].sale_date || '—'}). Pick a different one.`,
          collisions: collisions.map(c => ({ id: c.id, reference_no: c.reference_no, customer_name: c.customer_name, sale_date: c.sale_date })),
          code: 'REF_COLLISION',
        });
      }
    }

    // Scenario 6 manual parity — dup-fingerprint detection. A closer
    // re-keying the same deal on the same transfer (same VIN OR same
    // car_year+make+model, same client_name, same sale_date) almost
    // always means a double-submit. Block instead of inserting a near-
    // identical row that audit will have to clean up later.
    if (transfer_id && customer_phone) {
      const carVin   = car_vin ? String(car_vin).toUpperCase() : null;
      const ymmKey   = (car_year && car_make && car_model)
        ? `${car_year}|${String(car_make).toLowerCase()}|${String(car_model).toLowerCase()}` : null;
      const clientNorm = String(client_name || '').trim().toLowerCase();
      if ((carVin || ymmKey) && clientNorm && saleDate) {
        const { data: priorOnTransfer } = await supabaseAdmin
          .from('sales').select('id, reference_no, car_vin, car_year, car_make, car_model, client_name, sale_date, status')
          .eq('transfer_id', transfer_id);
        const dup = (priorOnTransfer || []).find(s => {
          const sVin = (s.car_vin || '').toUpperCase();
          const sYmm = (s.car_year && s.car_make && s.car_model)
            ? `${s.car_year}|${String(s.car_make).toLowerCase()}|${String(s.car_model).toLowerCase()}` : null;
          const sameCar = (carVin && sVin && carVin === sVin) || (ymmKey && sYmm && ymmKey === sYmm);
          const sameClient = String(s.client_name || '').trim().toLowerCase() === clientNorm;
          const sameDate   = String(s.sale_date || '').slice(0,10) === String(saleDate).slice(0,10);
          return sameCar && sameClient && sameDate;
        });
        if (dup) {
          return res.status(409).json({
            error: `A sale with the same vehicle + client + sale_date already exists on this transfer (ref ${dup.reference_no || dup.id.slice(0,8)}, status ${dup.status}). If this is a renewal or resell, open the Resell flow on that sale instead.`,
            duplicate_sale_id: dup.id,
            code: 'DUP_FINGERPRINT',
          });
        }
      }
    }

    // ── Customer identity, resolved ONCE (shared by the cancel-cooldown guard
    // and the Item-4 active-policy recompute below). Cheap single lookup.
    let customerAnchorUuid = null;
    if (customer_phone) {
      const digitsOnly = String(customer_phone).replace(/\D/g, '');
      const normPhone = digitsOnly.length === 11 && digitsOnly.startsWith('1') ? digitsOnly.slice(1) : digitsOnly;
      if (normPhone.length >= 7) {
        const { data: anchor } = await supabaseAdmin
          .from('sales').select('customer_uuid').not('customer_uuid', 'is', null)
          .or(`customer_phone.eq.${normPhone},customer_phone.eq.+1${normPhone}`)
          .limit(1).maybeSingle();
        customerAnchorUuid = anchor?.customer_uuid || null;
      }
    }

    // FIX 3 (sale-lifecycle audit) — cancel-then-fresh-sell no longer dodges
    // the resell cooldown. If this customer has a sale CANCELLED within
    // resell.cooldown_days, a brand-new sale is blocked with a pointer to the
    // Resell flow — the same window POST /:id/resell enforces. Compliance/
    // superadmin bypass (they correct records post-hoc).
    if (!['compliance_manager', 'superadmin'].includes(req.user.role) && customerAnchorUuid) {
      const cooldownDays = parseInt(await getConfig(companyId, 'resell.cooldown_days', 7), 10) || 0;
      if (cooldownDays > 0) {
        const cutoff = new Date(Date.now() - cooldownDays * 86400000).toISOString().slice(0, 10);
        const { data: recentCancels } = await supabaseAdmin
          .from('sales')
          .select('id, reference_no, status, cancellation_date, updated_at')
          .eq('customer_uuid', customerAnchorUuid)
          .eq('status', 'cancelled')
          .or(`cancellation_date.gte.${cutoff},and(cancellation_date.is.null,updated_at.gte.${cutoff}T00:00:00Z)`)
          .limit(1);
        if (recentCancels?.length) {
          const rc = recentCancels[0];
          // Item 3 (UX audit) — blocked attempts leave a trace. One disposition
          // row per attempt (reportable via every existing disposition
          // surface); when the SAME closer trips the block a 2nd time in this
          // window for this customer, managers get a one-time bell (fires
          // exactly at attempt #2 — ===, not >=, so it can't re-fire on every
          // later attempt). Fire-and-forget.
          (async () => {
            try {
              const oldRef = rc.reference_no || rc.id.slice(0, 8);
              const note = `Sale blocked: cancel-cooldown (ref ${oldRef}, ${cooldownDays}-day window)`;
              if (transfer_id) {
                await supabaseAdmin.from('disposition_actions').insert({
                  transfer_id, company_id: companyId, user_id: userId,
                  disposition_name: 'Blocked: cancel-cooldown', color: '#dc2626',
                  note, setter_role: req.user.role || null,
                });
                const cutoffIso = new Date(Date.now() - cooldownDays * 86400000).toISOString();
                const { count } = await supabaseAdmin.from('disposition_actions')
                  .select('id', { count: 'exact', head: true })
                  .eq('user_id', userId)
                  .eq('disposition_name', 'Blocked: cancel-cooldown')
                  .ilike('note', `%ref ${oldRef}%`)
                  .gte('created_at', cutoffIso);
                if ((count || 0) === 2) {
                  const { data: prof } = await supabaseAdmin
                    .from('user_profiles').select('first_name, last_name').eq('user_id', userId).maybeSingle();
                  const closerName = `${prof?.first_name || ''} ${prof?.last_name || ''}`.trim() || 'A closer';
                  await notifications.notifyManagers(companyId, {
                    type: 'cooldown_bypass_attempts',
                    title: 'Repeated resell-flow bypass attempts',
                    message: `${closerName} tried twice to create a fresh sale for a customer cancelled within ${cooldownDays} days (old ref ${oldRef}). The Resell flow is the sanctioned path — worth a look.`,
                    data: { closer_id: userId, cancelled_sale_id: rc.id, reference_no: oldRef },
                    dedupBase: `cooldown_abuse_${userId}_${rc.id}`,
                  });
                }
              } else {
                logger.warn('CANCEL_COOLDOWN', `blocked (no transfer): closer=${userId} customer_uuid=${customerAnchorUuid} old_ref=${oldRef} window=${cooldownDays}d`);
              }
            } catch (e) { logger.warn('CANCEL_COOLDOWN', `attempt-log failed: ${e.message}`); }
          })();
          return res.status(409).json({
            error: `This customer has a sale cancelled within the last ${cooldownDays} day(s) (ref ${rc.reference_no || rc.id.slice(0, 8)}). A fresh sale this soon after a cancel must go through the Resell flow on that sale — open it from the phone search and pick the intent there.`,
            code: 'CANCEL_COOLDOWN',
            cancelled_sale_id: rc.id,
          });
        }
      }
    }

    // Item 4 (UX audit) — SERVER-SIDE active-policy recompute at create time.
    // The banner is informational and outrunnable (async fetch, fail-silent),
    // so the trail can't depend on the client: recompute here, for every
    // creator, and (a) seed an 'active_policy_warning_shown' edit_history
    // entry on the new sale rows, (b) return a non-blocking advisory the UI
    // surfaces post-create. Variant: 'scoped' = this closer's own active
    // policy, 'unscoped' = another agent's, 'both' = both. Counts only.
    let activeAdvisory = null;
    if (customerAnchorUuid) {
      const ACTIVE_POLICY = new Set(['closed_won', 'sold']);
      const { data: activeRowsAll } = await supabaseAdmin
        .from('sales').select('closer_id, status').eq('customer_uuid', customerAnchorUuid);
      const act = (activeRowsAll || []).filter(r => ACTIVE_POLICY.has(r.status));
      const activeAll = act.length;
      const activeOwn = act.filter(r => r.closer_id === userId).length;
      if (activeAll > 0) {
        const variant = activeOwn > 0 ? (activeAll > activeOwn ? 'both' : 'scoped') : 'unscoped';
        activeAdvisory = { active_policy: true, active_count: activeAll, variant };
      }
    }


    // G22 — vehicle eligibility for the primary car + every additional car.
    const { enforceOrAttach: enforceEligibility } = require('../utils/vehicleEligibility');
    const allCarsForCheck = [
      { plan, car_year, car_make, car_miles },
      ...(Array.isArray(additional_cars) ? additional_cars.map(c => ({ plan: c.plan || plan, car_year: c.car_year, car_make: c.car_make, car_miles: c.car_miles })) : []),
    ];
    for (const car of allCarsForCheck) {
      if (!car.plan) continue;
      const enf = await enforceEligibility(car, companyId);
      if (!enf.ok) return res.status(enf.status).json(enf.payload);
    }

    // Default status — config-driven via compliance.default_new_sale_status.
    // 'open' lets closer iterate; 'pending_review' auto-submits.
    const defaultStatus = await getConfig(companyId, 'compliance.default_new_sale_status', 'open');

    // Shared customer/identity columns — identical across every car for this sale.
    const sharedCols = await stampActor('sales', {
      transfer_id: transfer_id || null,
      created_by:  userId,
      closer_id:   userId,
      company_id:  companyId,
      status:      status || defaultStatus,
      customer_name:    titleCase(customer_name),
      customer_phone,
      customer_phone_2: customer_phone_2 || null,
      // Empty email coerced to the shared sentinel so downstream consumers
      // never see NULL/'' for a column they treat as searchable.
      customer_email:   (customer_email && String(customer_email).trim()) ? customer_email : 'no@email.com',
      customer_address: customer_address || null,
      client_name: titleCase(client_name) || null,
      // Closer's explicit pick wins; otherwise credit the transfer's fronter.
      fronter_id:  fronter_id  || transferFronterId || null,
      sale_date:   saleDate,
      // Scheduled charge for a post-dated sale (null for normal sales).
      charge_at:   charge_at || null,
      // Item 4 — the active-policy warning leaves a trail on the sale itself,
      // recomputed server-side (immune to the banner's fetch race / a hidden
      // client). A manager can later see the closer proceeded despite it.
      ...(activeAdvisory ? { edit_history: [{
        edited_at: new Date().toISOString(), at: new Date().toISOString(), by: userId, role: req.user.role,
        action: 'active_policy_warning_shown', variant: activeAdvisory.variant,
        note: `Customer held ${activeAdvisory.active_count} active polic${activeAdvisory.active_count === 1 ? 'y' : 'ies'} (${activeAdvisory.variant}) at creation`,
      }] } : {}),
    }, userId);

    // Build the per-vehicle portion of a sale row from a car payload.
    const buildCarRow = (car) => ({
      ...sharedCols,
      car_year:  car.car_year  || null,
      car_make:  car.car_make  || null,
      car_model: car.car_model || null,
      car_miles: car.car_miles || null,
      car_vin:   car.car_vin ? String(car.car_vin).toUpperCase() : null,
      plan:             car.plan             || null,
      down_payment:     car.down_payment     || null,
      monthly_payment:  car.monthly_payment  || null,
      payment_due_note: car.payment_due_note || null,
      reference_no:     car.reference_no     || generateReferenceNo(),
      // The charging date belongs to the POST-DATED cars only: a normal sale
      // riding in the same submit must not get a charge reminder.
      charge_at:        isPostDateDispo(car.closer_disposition) ? (charge_at || null) : null,
      form_data:        titleCaseFormData(expandStateInFormData(car.form_data || form_data)) || null,
      closer_disposition: car.closer_disposition || null,
    });

    // First car comes from the top-level body; the rest from additional_cars.
    const carPayloads = [
      { car_year, car_make, car_model, car_miles, car_vin,
        plan, down_payment, monthly_payment, payment_due_note,
        reference_no, form_data, closer_disposition },
      ...(Array.isArray(additional_cars) ? additional_cars : []),
    ];

    // FIX 4 — one group id per multi-car submit so every surface can see the
    // bundle. Single-car sales stay NULL (NULL = "not a bundle"; keeps
    // group-count lookups off the common case).
    const saleGroupId = carPayloads.length > 1 ? require('crypto').randomUUID() : null;

    // Attach the group id only on bundles (single-car inserts never carry the
    // key, so they can't trip on a not-yet-applied mig 165).
    const rows = carPayloads.map(buildCarRow).map(r => (saleGroupId ? { ...r, sale_group_id: saleGroupId } : r));

    let { data: createdSales, error: saleError } = await supabaseAdmin
      .from('sales')
      .insert(rows)
      .select();
    // Pre-165 fallback: column missing → retry ungrouped rather than failing the sale.
    if (saleError && saleGroupId && /sale_group_id/i.test(saleError.message || '')) {
      logger.warn('CREATE_SALE', 'sale_group_id column missing (mig 165 not applied) — inserting ungrouped');
      ({ data: createdSales, error: saleError } = await supabaseAdmin
        .from('sales').insert(carPayloads.map(buildCarRow)).select());
    }

    if (saleError || !createdSales?.length) {
      logger.error('CREATE_SALE', 'Insert failed', saleError);
      return res.status(500).json({ error: saleError?.message || 'Failed to create sale' });
    }

    const primarySale = createdSales[0];
    logger.success('CREATE_SALE', `${createdSales.length} sale(s) created for transfer=${transfer_id || 'none'} primary=${primarySale.id}`);

    // Auto-log "Sent to Compliance" disposition once on the linked transfer
    // (await — the query builder has no .catch; never throw on a logging failure).
    if (transfer_id) {
      try {
        await supabaseAdmin.from('disposition_actions').insert({
          transfer_id,
          company_id:       companyId,
          user_id:          userId,
          disposition_name: 'Sent to Compliance',
          color:            '#f59e0b',
          note:             closer_disposition ? `Disposition: ${closer_disposition}` : 'Sale submitted to compliance',
          setter_role:      req.user.role || null,
        });
      } catch (err) { logger.error('DISPO_AUTO', 'sale create dispo log failed', err); }
    }

    // The card confirmation goes to its own encrypted table, never onto the
    // sale row. save() cannot throw: the sale above is already made.
    const cardSaved = cardValue
      ? await cardConfirm.save(createdSales.map(s => s.id), cardValue, userId)
      : null;

    res.status(201).json({
      sale: primarySale,
      sales: createdSales,
      count: createdSales.length,
      card_confirmation_saved: cardSaved,
      // Item 4 — non-blocking post-create advisory (UI surfaces it): even a
      // closer who outran the banner learns the customer holds an active policy.
      advisory: activeAdvisory,
    });
  })
);

// ============================================================================
// GET /sales/compliance — compliance_manager sees sales for their own company
// NOTE: must be defined BEFORE /:id to prevent 'compliance' being caught as an id
// ============================================================================
router.get('/compliance', asyncHandler(async (req, res) => {
  const userId   = req.user.id;
  const userRole = req.user.role;
  const companyId = req.user.company_id;

  if (userRole !== 'compliance_manager' && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Access denied' });
  }

  const { status, search, date_from, date_to, page = 1, limit = 50 } = req.query;

  let query = supabaseAdmin
    .from('sales')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false });

  // Superadmin sees everything. Compliance_manager scopes by closer_id IN [company users]
  // because sales from the fronter pipeline now carry the fronter company's company_id,
  // not the closer company's — so company_id filtering would miss them.
  if (userRole === 'compliance_manager' && companyId) {
    const { data: coUsers } = await supabaseAdmin
      .from('user_company_roles').select('user_id')
      .eq('company_id', companyId).eq('is_active', true);
    const closerUserIds = (coUsers || []).map(u => u.user_id);
    if (closerUserIds.length > 0) {
      query = query.in('closer_id', closerUserIds);
    } else {
      return res.json({ sales: [], total: 0, page: parseInt(page), limit: parseInt(limit) });
    }
  }
  // superadmin: no filter

  if (status)     query = query.eq('status', status);
  // Same sale_date semantics as GET /sales — see comment there.
  if (date_from)  query = query.gte('sale_date', date_from);
  if (date_to)    query = query.lte('sale_date', date_to);

  if (search) {
    const s = escapeOrValue(search);
    query = query.or([
      `customer_name.ilike.%${s}%`,
      `customer_phone.ilike.%${s}%`,
      `reference_no.ilike.%${s}%`,
    ].join(','));
  }

  const offset = (parseInt(page) - 1) * parseInt(limit);
  query = query.range(offset, offset + parseInt(limit) - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // Enrich with closer/fronter names and company names
  const closerIds  = [...new Set((data || []).map(s => s.closer_id).filter(Boolean))];
  const fronterIds = [...new Set((data || []).map(s => s.fronter_id).filter(Boolean))];
  const allUids    = [...new Set([...closerIds, ...fronterIds])];
  const compIds    = [...new Set((data || []).map(s => s.company_id).filter(Boolean))];

  let profileMap = {}, companyMap = {};
  const [profilesRes, companiesRes] = await Promise.all([
    allUids.length ? supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', allUids) : { data: [] },
    compIds.length ? supabaseAdmin.from('companies').select('id,name').in('id', compIds)                               : { data: [] },
  ]);
  (profilesRes.data  || []).forEach(p => { profileMap[p.user_id] = p; });
  (companiesRes.data || []).forEach(c => { companyMap[c.id]       = c; });

  // FIX 4 — bundle sizes for this page's groups (one set-based count query),
  // so the list can chip "N-car deal". Absent pre-mig-165 (no column → no ids).
  const groupIds = [...new Set((data || []).map(s => s.sale_group_id).filter(Boolean))];
  const groupCount = {};
  if (groupIds.length) {
    const { data: g } = await supabaseAdmin.from('sales').select('sale_group_id').in('sale_group_id', groupIds);
    (g || []).forEach(r => { groupCount[r.sale_group_id] = (groupCount[r.sale_group_id] || 0) + 1; });
  }

  const enriched = (data || []).map(s => ({
    ...s,
    user_profiles: profileMap[s.closer_id]  || null,
    companies:     companyMap[s.company_id] || null,
    closer_name:  profileMap[s.closer_id]  ? `${profileMap[s.closer_id].first_name  || ''} ${profileMap[s.closer_id].last_name  || ''}`.trim() || null : null,
    fronter_name: profileMap[s.fronter_id] ? `${profileMap[s.fronter_id].first_name || ''} ${profileMap[s.fronter_id].last_name || ''}`.trim() || null : null,
    group_count:  s.sale_group_id ? (groupCount[s.sale_group_id] || 0) : 0,
  }));

  res.json({ sales: enriched, total: count || 0, page: parseInt(page), limit: parseInt(limit) });
}));

// ============================================================================
// GET /sales/:id/group — sibling sales of a multi-car bundle (FIX 4).
// Same scoping philosophy as /:id/chain: the caller must reach the anchor,
// then siblings are role-trimmed so nothing leaks beyond the list views.
// ============================================================================
router.get('/:id/group', asyncHandler(async (req, res) => {
  const role = req.user.role;
  const userId = req.user.id;
  const companyId = req.user.company_id;

  const { data: anchor } = await supabaseAdmin
    .from('sales').select('id, sale_group_id').eq('id', req.params.id).maybeSingle();
  if (!anchor) return res.status(404).json({ error: 'Sale not found' });
  if (!anchor.sale_group_id) return res.json({ sale_group_id: null, siblings: [] });

  let query = supabaseAdmin
    .from('sales')
    .select('id, reference_no, status, sale_date, plan, car_year, car_make, car_model, car_vin, monthly_payment, closer_id, fronter_id, company_id, is_resell')
    .eq('sale_group_id', anchor.sale_group_id)
    .neq('id', anchor.id)
    .order('created_at', { ascending: true });

  if (role === 'fronter') query = query.eq('fronter_id', userId).eq('is_resell', false);
  else if (role === 'fronter_manager') query = (companyId ? query.eq('company_id', companyId).eq('is_resell', false) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (role === 'closer') query = query.eq('closer_id', userId);
  else if (role === 'closer_manager') query = (companyId ? query.eq('company_id', companyId) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (COMPANY_SCOPED_ROLES.includes(role)) query = scopeToOwnCompany(query, companyId);
  else if (!SALE_TRUE_GLOBAL.includes(role)) {
    return res.status(403).json({ error: 'Not permitted' });
  }

  const { data: siblings, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ sale_group_id: anchor.sale_group_id, siblings: siblings || [] });
}));

// Who leads the fronter of this sale -- for the sheet copy buttons ("Team Lead").
// 1. the lead of an active team the fronter is a member of (the sale's company
//    first); 2. with no team, the fronter company's admin (the oldest active
//    one). Never the fronter themselves. Any failure answers null: this is a
//    label on a read, it must not fail the read.
async function teamLeadName(sale) {
  try {
    let leadId = null;
    if (sale.fronter_id) {
      const { data: mem } = await supabaseAdmin
        .from('team_members')
        .select('teams(company_id, lead_user_id, is_active)')
        .eq('user_id', sale.fronter_id);
      const teams = (mem || []).map(m => m.teams).filter(t => t && t.is_active !== false
        && t.lead_user_id && t.lead_user_id !== sale.fronter_id);
      const pick = teams.find(t => t.company_id === sale.company_id) || teams[0];
      leadId = pick?.lead_user_id || null;
    }
    if (!leadId && sale.company_id) {
      const { data: roles } = await supabaseAdmin
        .from('custom_roles').select('id').eq('level', 'company_admin');
      const roleIds = (roles || []).map(r => r.id);
      if (roleIds.length) {
        const { data: admins } = await supabaseAdmin
          .from('user_company_roles')
          .select('user_id')
          .eq('company_id', sale.company_id).eq('is_active', true)
          .in('role_id', roleIds)
          .order('created_at', { ascending: true }).limit(1);
        leadId = admins?.[0]?.user_id || null;
      }
    }
    if (!leadId) return null;
    const { data: p } = await supabaseAdmin
      .from('user_profiles').select('first_name,last_name').eq('user_id', leadId).maybeSingle();
    return p ? (`${p.first_name || ''} ${p.last_name || ''}`.trim() || null) : null;
  } catch { return null; }
}

// The company each person on a sale works for, for the drawer's People rows.
// A person can be in several companies, so the pick is: for the closer a
// closer-type company, for the fronter the company the sale is filed under
// (sales are filed under the FRONTER company); active memberships first.
// Never throws: a failed read leaves the names null.
async function peopleCompanies(sale) {
  const out = { closer_company_name: null, fronter_company_name: null };
  try {
    const uids = [...new Set([sale.closer_id, sale.fronter_id].filter(Boolean))];
    if (!uids.length) return out;
    const { data } = await supabaseAdmin
      .from('user_company_roles')
      .select('user_id, company_id, is_active, companies(name, company_type)')
      .in('user_id', uids);
    const rows = (data || []).filter(r => r.companies?.name);
    const pick = (uid, prefer) => {
      const mine = rows.filter(r => r.user_id === uid)
        .sort((a, b) => (b.is_active !== false) - (a.is_active !== false));
      return (mine.find(prefer) || mine[0])?.companies?.name || null;
    };
    out.closer_company_name = sale.closer_id
      ? pick(sale.closer_id, r => r.companies.company_type === 'closer') : null;
    out.fronter_company_name = sale.fronter_id
      ? pick(sale.fronter_id, r => r.company_id === sale.company_id) : null;
  } catch { /* names stay null */ }
  return out;
}

// ============================================================================
// GET /sales/:id - Get a single sale
// ============================================================================
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;
    const userRole = req.user.role;

    const { data: sale, error } = await supabaseAdmin
      .from('sales')
      .select('*, transfers(id, form_data, created_by)')
      .eq('id', id)
      .single();

    if (error || !sale) return res.status(404).json({ error: 'Sale not found' });

    // Permission: owner, cross-company role, or a manager IN THE SALE'S COMPANY.
    // The old check was role-only, so any manager-tier user could read any sale
    // in any company by id (this route backs the drawer + notification
    // deep-links, so ids circulate widely). See canAccessSale. A closer
    // company's manager also reads their own team's sales (canReadSale).
    if (!(await canReadSale(req, sale))) return res.status(403).json({ error: 'Access denied' });

    // Enrich with the display names the LIST route already attaches. Without
    // this, the single-record response is the only place in the app where a
    // sale arrives with no closer, no fronter and no company name — and this
    // endpoint is what BOTH the drawer's multi-sale tab strip and the
    // notification deep-link fetch from, so both showed those rows blank.
    // Three small lookups on one row; a failure in any leaves the field null
    // rather than failing the read.
    const uids = [sale.closer_id, sale.fronter_id].filter(Boolean);
    const [profilesRes, companyRes] = await Promise.all([
      uids.length
        ? supabaseAdmin.from('user_profiles').select('user_id,first_name,last_name').in('user_id', uids)
        : Promise.resolve({ data: [] }),
      sale.company_id
        ? supabaseAdmin.from('companies').select('id,name').eq('id', sale.company_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const byUid = {};
    (profilesRes.data || []).forEach(p => { byUid[p.user_id] = p; });
    const nameOf = (uid) => {
      const p = uid ? byUid[uid] : null;
      return p ? (`${p.first_name || ''} ${p.last_name || ''}`.trim() || null) : null;
    };

    res.json({
      sale: {
        ...sale,
        closer_name:  nameOf(sale.closer_id),
        fronter_name: nameOf(sale.fronter_id),
        team_lead_name: await teamLeadName(sale),
        ...(await peopleCompanies(sale)),
        // Both shapes on purpose: `companies` is what the list route emits and
        // what some grids read; `company_name` is the flat one the drawer wants.
        companies:    companyRes.data || null,
        company_name: companyRes.data?.name || null,
      },
    });
  })
);

// ============================================================================
// PUT /sales/:id - Update sale
// ============================================================================
// ============================================================================
// POST /sales/eligibility-check — closer-side preview of a sale before submit.
// Returns the same eligibility verdict the real POST/PUT would run, but
// never writes anything. Lets the SaleForm warn the closer about an
// ineligible vehicle while they're filling the form, instead of bouncing
// off a 400 after they hit Submit.
// ============================================================================
router.post('/eligibility-check', asyncHandler(async (req, res) => {
  const { plan, car_year, car_make, car_miles, company_id } = req.body || {};
  const { checkEligibility } = require('../utils/vehicleEligibility');
  const resolvedCompany = company_id || req.user.company_id || null;
  const result = await checkEligibility({ plan, car_year, car_make, car_miles }, resolvedCompany);
  res.json({
    ok:       !!(result.ok || result.skipped),
    skipped:  !!result.skipped,
    reason:   result.reason || null,
    field:    result.field  || null,
    value:    result.value  ?? null,
    rule:     result.rule   || null,
    match:    result.match  || null,
  });
}));

// ============================================================================
// GET /sales/customer-history/by-phone/:phone — light summary of prior
// sales tied to this customer (cross-co aware via customer_uuid). Used by
// closers in PhoneSearch + the closer drawer to spot a returning customer
// before they create a duplicate or miss a renewal opportunity. Returns a
// trimmed shape (no PII beyond first name) and is role-scoped exactly like
// the lifetime endpoint.
// ============================================================================
router.get('/customer-history/by-phone/:phone', asyncHandler(async (req, res) => {
  const role = req.user.role;
  const userId = req.user.id;
  const companyId = req.user.company_id;
  const raw = String(req.params.phone || '').replace(/\D/g, '');
  const norm = raw.length === 11 && raw.startsWith('1') ? raw.slice(1) : raw;
  if (!norm || norm.length < 7) return res.status(400).json({ error: 'phone must be at least 7 digits' });

  const { data: anchor } = await supabaseAdmin
    .from('sales').select('customer_uuid').not('customer_uuid', 'is', null)
    .or(`customer_phone.eq.${norm},customer_phone.eq.+1${norm}`)
    .limit(1).maybeSingle();
  if (!anchor?.customer_uuid) return res.json({ customer_uuid: null, history: [], summary: { total: 0, active: 0, cancelled: 0 } });

  let query = supabaseAdmin
    .from('sales')
    .select('id, reference_no, status, sale_date, plan, client_name, company_id, is_resell, cancellation_date, chargeback_amount')
    .eq('customer_uuid', anchor.customer_uuid)
    .order('sale_date', { ascending: false });

  // Same scope rules as /lifetime.
  if (role === 'fronter')         query = query.eq('fronter_id', userId).eq('is_resell', false);
  else if (role === 'fronter_manager') query = (companyId ? query.eq('company_id', companyId).eq('is_resell', false) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (role === 'closer')     query = query.eq('closer_id', userId);
  else if (role === 'closer_manager') query = (companyId ? query.eq('company_id', companyId) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (COMPANY_SCOPED_ROLES.includes(role)) query = scopeToOwnCompany(query, companyId);
  else if (!SALE_TRUE_GLOBAL.includes(role)) {
    return res.status(403).json({ error: 'Not permitted' });
  }

  const { data: history } = await query;
  const rows = history || [];
  const TERMINAL_CANCEL = new Set(['cancelled', 'compliance_cancelled', 'closed_lost', 'chargeback']);
  const summary = {
    total: rows.length,
    active: rows.filter(r => !TERMINAL_CANCEL.has(r.status)).length,
    cancelled: rows.filter(r => TERMINAL_CANCEL.has(r.status)).length,
    chargebacks: rows.filter(r => r.status === 'chargeback').length,
    chargeback_total: rows.reduce((sum, r) => sum + (parseFloat(r.chargeback_amount) || 0), 0),
  };

  // Item 4 (UX audit) — scope-safe aggregate across the FULL customer history,
  // regardless of viewer scope. COUNTS ONLY: no names, refs, amounts, dates or
  // companies. Lets the banner say "an active policy exists through another
  // agent — details restricted" in the cross-closer blind-spot case without
  // widening what the viewer can actually read.
  const ACTIVE_POLICY = new Set(['closed_won', 'sold']);
  const { data: allRows } = await supabaseAdmin
    .from('sales').select('id, status').eq('customer_uuid', anchor.customer_uuid);
  const unscoped_total_count  = (allRows || []).length;
  const unscoped_active_count = (allRows || []).filter(r => ACTIVE_POLICY.has(r.status)).length;

  res.json({ customer_uuid: anchor.customer_uuid, history: rows, summary, unscoped_total_count, unscoped_active_count });
}));

// ============================================================================
// GET /sales/lifetime/by-phone/:phone — every sale tied to this customer
// across every company (G17 / G27). Resolved by customer_uuid (mig 079) so
// cross-co reports finally have a stable identity to roll up by.
// Permission-scoped identically to the chain endpoint: fronter sees own
// non-resells; closer sees own closer-side; compliance + superadmin see
// everything. Returned rows include company_id so the UI can group by co.
// ============================================================================
router.get('/lifetime/by-phone/:phone', asyncHandler(async (req, res) => {
  const role = req.user.role;
  const userId = req.user.id;
  const companyId = req.user.company_id;
  const raw = String(req.params.phone || '').replace(/\D/g, '');
  // Match the SQL fn app_norm_phone — strip a leading 1 from 11-digit US numbers.
  const norm = raw.length === 11 && raw.startsWith('1') ? raw.slice(1) : raw;
  if (!norm || norm.length < 7) return res.status(400).json({ error: 'phone must be at least 7 digits' });

  // Look up customer_uuid via any existing sale row carrying this phone
  // (cheaper than recomputing the uuidv5 in JS).
  const { data: anchor } = await supabaseAdmin
    .from('sales').select('customer_uuid').not('customer_uuid', 'is', null)
    .or(`customer_phone.eq.${norm},customer_phone.eq.+1${norm}`)
    .limit(1).maybeSingle();
  if (!anchor?.customer_uuid) return res.json({ customer_uuid: null, sales: [], companies: [] });

  let query = supabaseAdmin
    .from('sales')
    .select('id, reference_no, status, sale_date, plan, client_name, monthly_payment, is_resell, cancellation_date, fronter_id, closer_id, customer_name, company_id, transfer_id, original_sale_id, original_fronter_id')
    .eq('customer_uuid', anchor.customer_uuid)
    .order('sale_date', { ascending: true });

  if (role === 'fronter')         query = query.eq('fronter_id', userId).eq('is_resell', false);
  else if (role === 'fronter_manager') query = (companyId ? query.eq('company_id', companyId).eq('is_resell', false) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (role === 'closer')     query = query.eq('closer_id', userId);
  else if (role === 'closer_manager') query = (companyId ? query.eq('company_id', companyId) : query.eq('id', '00000000-0000-0000-0000-000000000000'));
  else if (COMPANY_SCOPED_ROLES.includes(role)) query = scopeToOwnCompany(query, companyId);
  else if (!SALE_TRUE_GLOBAL.includes(role)) {
    return res.status(403).json({ error: 'Not permitted' });
  }

  const { data: rows } = await query;
  const companies = [...new Set((rows || []).map(s => s.company_id).filter(Boolean))];
  res.json({ customer_uuid: anchor.customer_uuid, sales: rows || [], companies });
}));

// ============================================================================
// GET /sales/timeline/by-phone/:phone — UNIFIED customer lifetime timeline.
// Merges five sources into one chronologically-sorted feed, all keyed on the
// deterministic customer_uuid (mig 079 on sales, mig 085 on transfers):
//   • transfers            → lead_created
//   • transfer_assignments → lead_assigned / lead_transferred  (mig 086)
//   • policy_events        → sold/approved/cancelled/superseded/… (mig 087/088)
//   • disposition_actions  → disposition (every dispo ever punched — the
//     transfer row only shows the LATEST one; this proves nothing earlier
//     was silently lost when a later dispo changed it)
// Role-scoped identically to /lifetime (sales side) and to the transfers list
// route (lead side), so the response never leaks a row the caller couldn't
// already reach. Additive endpoint — nothing else depends on it.
// ============================================================================
const TIMELINE_EVENT_TITLE = {
  sold: 'Policy sold', submitted: 'Submitted for review', approved: 'Approved by compliance',
  returned: 'Returned for revision', cancelled: 'Policy cancelled', reinstated: 'Policy reinstated',
  renewed: 'Renewed', replaced: 'Replaced', resold: 'Resold', superseded: 'Superseded (retired)',
  expired: 'Expired', lost: 'Lost', chargeback: 'Chargeback', charged: 'Post-date charged',
  post_dated: 'Post-dated', dispute: 'Dispute', refunded: 'Refunded', note: 'Note',
};

router.get('/timeline/by-phone/:phone', asyncHandler(async (req, res) => {
  const role = req.user.role;
  const userId = req.user.id;
  const companyId = req.user.company_id;
  const raw = String(req.params.phone || '').replace(/\D/g, '');
  const norm = raw.length === 11 && raw.startsWith('1') ? raw.slice(1) : raw;
  if (!norm || norm.length < 7) return res.status(400).json({ error: 'phone must be at least 7 digits' });

  const FRONT_VIEW = ['fronter', 'fronter_manager'];
  const ALL_VIEW   = SALE_TRUE_GLOBAL;
  if (!FRONT_VIEW.includes(role) && !ALL_VIEW.includes(role)
      && !COMPANY_SCOPED_ROLES.includes(role) && !['closer', 'closer_manager'].includes(role)) {
    return res.status(403).json({ error: 'Not permitted' });
  }

  // Resolve customer_uuid from sales first, then transfers (both carry it now).
  let customerUuid = null;
  const { data: sAnchor } = await supabaseAdmin
    .from('sales').select('customer_uuid').not('customer_uuid', 'is', null)
    .or(`customer_phone.eq.${norm},customer_phone.eq.+1${norm}`).limit(1).maybeSingle();
  customerUuid = sAnchor?.customer_uuid || null;
  if (!customerUuid) {
    const { data: tAnchor } = await supabaseAdmin
      .from('transfers').select('customer_uuid').not('customer_uuid', 'is', null)
      .eq('normalized_phone', norm).limit(1).maybeSingle();
    customerUuid = tAnchor?.customer_uuid || null;
  }
  if (!customerUuid) {
    return res.json({ customer_uuid: null, timeline: [], summary: { leads: 0, sales: 0, active: 0, cancelled: 0, superseded: 0, companies: 0 } });
  }

  // ── Sales (policy side) — same scope as /lifetime ──
  let salesQ = supabaseAdmin.from('sales')
    .select('id, reference_no, status, sale_date, created_at, plan, client_name, company_id, is_resell, cancellation_date, superseded_by, transfer_id, car_year, car_make, car_model, car_vin')
    .eq('customer_uuid', customerUuid);
  if (role === 'fronter')              salesQ = salesQ.eq('fronter_id', userId).eq('is_resell', false);
  else if (role === 'fronter_manager') salesQ = companyId ? salesQ.eq('company_id', companyId).eq('is_resell', false) : salesQ.eq('id', '00000000-0000-0000-0000-000000000000');
  else if (role === 'closer')          salesQ = salesQ.eq('closer_id', userId);
  else if (role === 'closer_manager')  salesQ = companyId ? salesQ.eq('company_id', companyId) : salesQ.eq('id', '00000000-0000-0000-0000-000000000000');
  else if (COMPANY_SCOPED_ROLES.includes(role)) salesQ = scopeToOwnCompany(salesQ, companyId);
  const { data: salesData } = await salesQ;
  const saleRows = salesData || [];
  const saleById = Object.fromEntries(saleRows.map(s => [s.id, s]));
  const saleIds  = saleRows.map(s => s.id);

  // ── Transfers (lead side) — same scope as the transfers list route ──
  let transfers = [];
  {
    let tQ = supabaseAdmin.from('transfers')
      .select('id, status, created_at, company_id, created_by, assigned_closer_id, form_data')
      .eq('customer_uuid', customerUuid);
    if (role === 'fronter')                tQ = tQ.eq('created_by', userId);
    else if (role === 'fronter_manager')   tQ = companyId ? tQ.eq('company_id', companyId) : tQ.eq('id', '00000000-0000-0000-0000-000000000000');
    else if (role === 'closer')            tQ = tQ.eq('assigned_closer_id', userId);
    else if (role === 'closer_manager') {
      const { data: coUsers } = await supabaseAdmin
        .from('user_company_roles').select('user_id').eq('company_id', companyId).eq('is_active', true);
      const ids = (coUsers || []).map(u => u.user_id);
      tQ = ids.length ? tQ.in('assigned_closer_id', ids) : tQ.eq('id', '00000000-0000-0000-0000-000000000000');
    }
    else if (COMPANY_SCOPED_ROLES.includes(role)) tQ = scopeToOwnCompany(tQ, companyId);
    // ALL_VIEW roles: no extra filter — every lead for this customer.
    const { data } = await tQ;
    transfers = data || [];
  }
  const transferIds = transfers.map(t => t.id);

  // ── transfer_assignments (chain hops) ──
  let assignments = [];
  if (transferIds.length) {
    const { data } = await supabaseAdmin.from('transfer_assignments')
      .select('transfer_id, from_closer_id, to_closer_id, assigned_by, assigned_at, source')
      .in('transfer_id', transferIds);
    assignments = data || [];
  }

  // ── policy_events (lifecycle) ──
  let events = [];
  if (saleIds.length) {
    const { data } = await supabaseAdmin.from('policy_events')
      .select('sale_id, event_type, at, actor_id, note, meta')
      .in('sale_id', saleIds);
    events = data || [];
  }

  // ── disposition_actions (every dispo ever punched on this lead) ──
  // The transfer row itself only carries the LATEST disposition — this is
  // the full history behind that pointer, including dialer-webhook-authored
  // rows (note starts with 'From dialer'). Nothing here ever gets edited or
  // deleted once written, so a later dispo changing the transfer's "current"
  // value never erases what an earlier call actually recorded.
  let dispositions = [];
  if (transferIds.length) {
    const { data } = await supabaseAdmin.from('disposition_actions')
      .select('transfer_id, user_id, disposition_name, note, created_at, setter_role')
      .in('transfer_id', transferIds);
    dispositions = data || [];
  }

  // ── Resolve actor display names (best-effort) ──
  const actorIds = [...new Set([
    ...transfers.map(t => t.created_by),
    ...assignments.flatMap(a => [a.from_closer_id, a.to_closer_id, a.assigned_by]),
    ...events.map(e => e.actor_id),
    ...dispositions.map(d => d.user_id),
  ].filter(Boolean))];
  const nameMap = {};
  if (actorIds.length) {
    const { data: profs } = await supabaseAdmin
      .from('user_profiles').select('user_id, first_name, last_name').in('user_id', actorIds);
    (profs || []).forEach(p => { nameMap[p.user_id] = [p.first_name, p.last_name].filter(Boolean).join(' ') || null; });
  }
  const nm = (id) => (id ? nameMap[id] || null : null);

  // ── Merge ──
  const items = [];
  transfers.forEach(t => {
    const who = t.form_data && (t.form_data.client_name || t.form_data.FirstName || t.form_data.customer_name);
    items.push({ at: t.created_at, kind: 'lead_created', company_id: t.company_id,
      title: 'Lead created', detail: who ? `for ${who}` : null, actor: nm(t.created_by), ref: t.id.slice(0, 8) });
  });
  assignments.forEach(a => {
    if (a.source === 'backfill' && !a.from_closer_id) {
      items.push({ at: a.assigned_at, kind: 'lead_assigned', title: 'Assigned to closer',
        detail: nm(a.to_closer_id) ? `→ ${nm(a.to_closer_id)}` : null, actor: nm(a.assigned_by), ref: a.transfer_id.slice(0, 8) });
    } else {
      items.push({ at: a.assigned_at, kind: 'lead_transferred', title: 'Lead transferred',
        detail: `${nm(a.from_closer_id) || 'unassigned'} → ${nm(a.to_closer_id) || 'unassigned'}`,
        actor: nm(a.assigned_by), ref: a.transfer_id.slice(0, 8) });
    }
  });
  events.forEach(e => {
    const s = saleById[e.sale_id] || {};
    const car = [s.car_year, s.car_make, s.car_model].filter(Boolean).join(' ');
    items.push({ at: e.at, kind: e.event_type, company_id: s.company_id,
      title: TIMELINE_EVENT_TITLE[e.event_type] || e.event_type,
      detail: [s.plan, car].filter(Boolean).join(' · ') || e.note || null,
      actor: nm(e.actor_id), ref: s.reference_no || e.sale_id.slice(0, 8), meta: e.meta || null });
  });
  dispositions.forEach(d => {
    // A dialer-webhook row is attributed to whoever the dialer said worked the
    // call, but it is machine-written — the note ('From dialer (CODE)') is
    // what makes that provenance visible instead of reading as a person typing.
    const byDialer = !!(d.note && d.note.startsWith('From dialer'));
    items.push({ at: d.created_at, kind: 'disposition',
      title: `Disposition: ${d.disposition_name || 'unknown'}`,
      detail: d.note || null,
      actor: byDialer ? `${nm(d.user_id) || d.setter_role || 'system'} (dialer)` : nm(d.user_id),
      ref: d.transfer_id.slice(0, 8) });
  });

  // Sort by calendar day first, then by lifecycle order within a day. This
  // keeps same-day lead→sold→approved reading logically even though backfilled
  // 'sold' events carry a date-only sale_date (00:00) while leads carry a
  // precise created_at timestamp.
  const KIND_ORDER = {
    lead_created: 0, disposition: 1, lead_assigned: 1, lead_transferred: 1,
    sold: 2, renewed: 2, replaced: 2, resold: 2,
    submitted: 3, returned: 4, approved: 5,
    post_dated: 6, charged: 7, reinstated: 7,
    cancelled: 8, superseded: 8, expired: 8, lost: 8, dispute: 8, chargeback: 9, refunded: 9,
  };
  const dayOf = (x) => String(x.at || '').slice(0, 10);
  items.sort((a, b) =>
    dayOf(a).localeCompare(dayOf(b))
    || (KIND_ORDER[a.kind] ?? 50) - (KIND_ORDER[b.kind] ?? 50)
    || (new Date(a.at || 0) - new Date(b.at || 0))
  );

  const TERMINAL = new Set(['cancelled', 'compliance_cancelled', 'closed_lost', 'chargeback']);
  const summary = {
    leads: transfers.length,
    dispositions: dispositions.length,
    sales: saleRows.length,
    active: saleRows.filter(s => s.status === 'closed_won' && !s.superseded_by).length,
    cancelled: saleRows.filter(s => TERMINAL.has(s.status) || s.cancellation_date).length,
    superseded: saleRows.filter(s => s.superseded_by).length,
    companies: [...new Set(saleRows.map(s => s.company_id).filter(Boolean))].length,
  };
  res.json({ customer_uuid: customerUuid, timeline: items, summary });
}));

// ============================================================================
// GET /sales/:id/chain — resell chain timeline for a sale
// Returns every sale in the lineage: walk original_sale_id back to the root,
// then forward from the root to every descendant. Ordered by sale_date asc
// so the auditor reads it as a customer-lifetime timeline.
//
// G18 — Permission-scoped. Fronter / fronter_manager see only rows in
// their own company AND only non-resell rows (resells are privacy-hidden
// from the fronter view). Closer / closer_manager see closer-side rows
// they own. Compliance + superadmin see everything. The endpoint never
// leaks a sale a caller couldn't already access through the list views.
// ============================================================================
router.get('/:id/chain', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const role = req.user.role;
  const userId = req.user.id;
  const companyId = req.user.company_id;

  const { data: anchor, error: anchorErr } = await supabaseAdmin
    .from('sales').select('id, original_sale_id').eq('id', id).single();
  if (anchorErr || !anchor) return res.status(404).json({ error: 'Sale not found' });
  const rootId = anchor.original_sale_id || anchor.id;

  let query = supabaseAdmin
    .from('sales')
    .select('id, reference_no, status, sale_date, plan, client_name, monthly_payment, is_resell, original_sale_id, cancellation_date, fronter_id, closer_id, customer_name, company_id')
    .or(`id.eq.${rootId},original_sale_id.eq.${rootId}`)
    .order('sale_date', { ascending: true });

  // Role-scope the result so the chain doesn't reveal sales the caller
  // couldn't see through the normal list views.
  if (role === 'fronter') {
    query = query.eq('fronter_id', userId).eq('is_resell', false);
  } else if (role === 'fronter_manager') {
    if (companyId) query = query.eq('company_id', companyId).eq('is_resell', false);
    else query = query.eq('id', '00000000-0000-0000-0000-000000000000');
  } else if (role === 'closer') {
    query = query.eq('closer_id', userId);
  } else if (role === 'closer_manager') {
    if (companyId) query = query.eq('company_id', companyId);
    else query = query.eq('id', '00000000-0000-0000-0000-000000000000');
  } else if (COMPANY_SCOPED_ROLES.includes(role)) {
    query = scopeToOwnCompany(query, companyId);
  } else if (!SALE_TRUE_GLOBAL.includes(role)) {
    // Unknown role → safest is to return only the anchor itself.
    query = query.eq('id', id);
  }

  const { data: chain } = await query;
  res.json({ root_id: rootId, chain: chain || [] });
}));

router.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;
    const userRole = req.user.role;

    logger.info('UPDATE_SALE', `id=${id}, user=${userId}`);

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from('sales').select('*').eq('id', id).single();
    if (fetchError || !existing) return res.status(404).json({ error: 'Sale not found' });

    const isCreator  = existing.created_by === userId || existing.closer_id === userId;
    const superadmin = userRole === 'superadmin';
    const isCompliance = userRole === 'compliance_manager' || userRole === 'superadmin';
    // Toggleable per user: update_sale (role grant honored; per-user override
    // wins). Creators always edit their own; compliance/superadmin always pass.
    // Migration 131 grants update_sale to the roles that had role access, so this
    // changes nothing for them.
    const canEdit = superadmin || isCreator || isCompliance || await hasPermission(userId, req.user.company_id, 'update_sale');
    if (!canEdit) return res.status(403).json({ error: 'Permission denied' });

    // Company scope: a non-creator, non-compliance editor can only edit sales in
    // their own company (compliance/superadmin see all).
    if (!isCreator && !isCompliance && existing.company_id !== req.user.company_id) {
      return res.status(403).json({ error: 'Sale not within your company scope' });
    }

    // Block edits to sales under compliance review (except by compliance/superadmin).
    // Exception: post-dated sales (post-date disposition) stay closer-editable —
    // the closer owns the charge date and the "Charge → Sale" action until they
    // charge it, at which point it enters review like a normal sale.
    const isPostDateSale = /post[\s_-]?date|postdate/i.test(String(existing.closer_disposition || ''));
    if (existing.status === 'pending_review' && !isCompliance && !isPostDateSale) {
      return res.status(403).json({ error: 'This sale is under compliance review and cannot be edited' });
    }

    // Block edits to finalized sales (except by compliance/superadmin)
    if (['closed_won', 'closed_lost'].includes(existing.status) && !isCompliance) {
      return res.status(403).json({ error: 'This sale has been finalized and cannot be edited' });
    }

    // Compliance lock window — sales older than the configured threshold
    // become read-only for non-compliance roles. Audit-safe immutability.
    if (!isCompliance) {
      const lockDays = parseInt(await getConfig(existing.company_id, 'compliance.lock_window_days', 90), 10) || 0;
      if (lockDays > 0) {
        // G12 — anchor the lock on sale_date (the business day the sale
        // happened), falling back to created_at only when the row predates
        // the sale_date column being populated. Anchoring on created_at
        // means a bulk import resets the lock clock on every old row.
        const anchor = existing.sale_date || existing.created_at;
        const ageDays = (Date.now() - new Date(anchor).getTime()) / 86400000;
        if (ageDays > lockDays) {
          return res.status(403).json({
            error: `This sale is older than ${lockDays} days and is locked. Contact compliance for changes.`,
            sale_age_days: Math.floor(ageDays),
            lock_window_days: lockDays,
          });
        }
      }
    }

    const {
      status, customer_name, customer_phone, customer_phone_2, customer_email, customer_address,
      car_year, car_make, car_model, car_miles, car_vin,
      plan, down_payment, monthly_payment, payment_due_note,
      reference_no, client_name, fronter_id, sale_date, form_data, closer_disposition, charge_at,
      cancellation_date, cancellation_reason_key, chargeback_date, chargeback_amount,
    } = req.body;

    // Allowed statuses sourced from business_config — superadmin can enable
    // 'resold', 'expired', 'refunded', or restrict the legacy set per company.
    const fallbackStatuses = ['open', 'sold', 'cancelled', 'follow_up', 'closed_won', 'closed_lost'];
    const validStatuses = (await getConfig(existing.company_id, 'compliance.allowed_statuses', fallbackStatuses)) || fallbackStatuses;
    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status', allowed: validStatuses });
    }
    if (status && ['closed_won', 'closed_lost'].includes(status) && !isCompliance) {
      return res.status(400).json({ error: 'This status can only be set through the compliance workflow' });
    }

    // G16 manual parity — reference_no collision check on edit. Before the
    // mig 077 unique index would have caught this at write time with a
    // useless 23505 error message; checking up-front lets us tell the
    // operator exactly which row owns the ref.
    if (reference_no !== undefined && String(reference_no).trim()
        && String(reference_no).trim().toUpperCase() !== String(existing.reference_no || '').trim().toUpperCase()) {
      const { data: collision } = await supabaseAdmin
        .from('sales').select('id, reference_no, customer_name, sale_date, company_id')
        .eq('reference_no', String(reference_no).trim()).neq('id', id).maybeSingle();
      if (collision) {
        return res.status(409).json({
          error: `Reference No "${reference_no}" is already used by another sale (${collision.customer_name || '—'} · ${collision.sale_date || '—'}). Every policy must be globally unique — pick a different one.`,
          collision_sale_id: collision.id,
          code: 'REF_COLLISION',
        });
      }
    }

    // Scenario 2 (manual parity) — client_name change on an active won
    // sale almost always means a NEW deal with a different underwriter.
    // Block the silent overwrite the same way G20 blocks plan changes;
    // the closer should use the Resell flow w/ resell_intent='resell' so
    // the original client is preserved as a historical row.
    if (!isCompliance
        && client_name !== undefined
        && existing.client_name
        && String(client_name).trim()
        && String(client_name).trim().toLowerCase() !== String(existing.client_name).trim().toLowerCase()
        && ['closed_won', 'sold'].includes(existing.status)) {
      return res.status(403).json({
        error: 'Changing the client on an active sale isn\'t allowed — that\'s a different deal with a different underwriter. Open the Resell flow on this sale; the prior client + sale price stay intact as a historical record.',
        existing_client: existing.client_name,
        attempted_client: client_name,
      });
    }

    // G20 — plan-switch guard. Changing the plan on an already-won sale
    // is almost always a closer mistake; the right operation is to RESELL
    // the existing sale w/ resell_intent='renewal' or 'resell'. Block here
    // for closer/manager edits; compliance keeps the override path for
    // post-hoc corrections.
    if (!isCompliance
        && plan !== undefined
        && existing.plan
        && String(plan).trim()
        && String(plan).trim().toLowerCase() !== String(existing.plan).trim().toLowerCase()
        && ['closed_won', 'sold'].includes(existing.status)) {
      return res.status(403).json({
        error: 'Changing the plan on an active sale isn\'t allowed. Open the Resell flow on this sale to record the new plan as a fresh deal — the prior plan + price history stays intact.',
        existing_plan: existing.plan,
        attempted_plan: plan,
      });
    }

    // G24 — compliance lock. Once compliance terminally adjudicates the
    // row, only compliance / superadmin can mutate. Stops a closer from
    // reverting a chargeback or compliance_cancelled mid-window.
    if (existing.compliance_locked_at && !isCompliance) {
      return res.status(403).json({
        error: 'This sale is compliance-locked. Contact compliance for changes.',
        locked_at: existing.compliance_locked_at,
      });
    }

    // G22 — vehicle eligibility. Run when the edit touches any vehicle
    // field OR the plan name. Effective values = incoming OR existing
    // (so a row that was already ineligible isn't suddenly unblockable
    // by a no-op edit). Enforcement mode comes from business_config.
    // Compliance/superadmin are the override authority — they correct records
    // post-hoc and must never be hard-blocked by selling-eligibility (the edit
    // payload always carries car/plan fields, so this would otherwise 400 every
    // compliance edit of a sale whose vehicle/plan the catalog flags).
    const touchesEligibility = (plan !== undefined || car_year !== undefined || car_make !== undefined || car_miles !== undefined);
    if (touchesEligibility && !isCompliance) {
      const { enforceOrAttach } = require('../utils/vehicleEligibility');
      const candidate = {
        plan:      plan      !== undefined ? plan      : existing.plan,
        car_year:  car_year  !== undefined ? car_year  : existing.car_year,
        car_make:  car_make  !== undefined ? car_make  : existing.car_make,
        car_miles: car_miles !== undefined ? car_miles : existing.car_miles,
      };
      const enforcement = await enforceOrAttach(candidate, existing.company_id);
      if (!enforcement.ok) return res.status(enforcement.status).json(enforcement.payload);
      if (enforcement.eligibility_warning) req._eligibility_warning = enforcement.eligibility_warning;
    }

    const updates = await stampActor('sales', { updated_at: new Date().toISOString() }, userId);
    if (status !== undefined)          updates.status           = status;

    // FIX 3 (sale-lifecycle audit) — closer self-cancel accountability.
    // Any transition INTO a cancel-like status through this route:
    //   * always stamps cancellation_date (default today) no matter who cancels,
    //   * requires the SAME canonical cancellation_reason_key vocabulary the
    //     compliance route enforces (non-compliance callers get a clear 400),
    //   * appends who/when/reason to edit_history.
    // PUT's status validator allows 'cancelled' + 'closed_lost' of the
    // cancel-like set; the reason is REQUIRED for 'cancelled' (a true
    // cancellation) and optional for 'closed_lost' (a lost deal, not a
    // cancellation) — flagged interpretation.
    const CANCEL_LIKE_PUT = new Set(['cancelled', 'closed_lost']);
    const becomingCancelLike = status !== undefined && CANCEL_LIKE_PUT.has(status) && status !== existing.status;
    if (becomingCancelLike) {
      const reasonKey = String(req.body.cancellation_reason_key || '').trim();
      if (status === 'cancelled' && !isCompliance && !reasonKey) {
        return res.status(400).json({
          error: 'A cancellation reason is required. Pick one from the cancellation reasons list and try again.',
          code: 'CANCEL_REASON_REQUIRED',
        });
      }
      if (reasonKey) updates.cancellation_reason_key = reasonKey;
      if (!existing.cancellation_date) updates.cancellation_date = new Date().toISOString().slice(0, 10);
      const hist = Array.isArray(existing.edit_history) ? existing.edit_history : [];
      const nowIso = new Date().toISOString();
      updates.edit_history = [...hist, {
        // edited_at is the canonical timestamp key (the drawer's Audit Trail
        // renders it); `at` kept for older readers of the same vocabulary.
        edited_at: nowIso, at: nowIso, by: userId, editor_id: userId, role: userRole,
        action: `status:${existing.status}→${status}`,
        previous_status: existing.status, new_status: status,
        cancellation_reason_key: reasonKey || null,
        note: String(req.body.cancellation_reason_note || '').trim().slice(0, 500) || null,
      }];
    }
    // A compliance DECISION reached through this route must leave the same
    // trace the dedicated /approve and /return routes leave.
    //
    // PUT already refuses closed_won to anyone but compliance/superadmin, but
    // when compliance set it here it wrote the status and nothing else — no
    // compliance_reviewed_by, no compliance_reviewed_at, no audit entry. The
    // sale then read as approved with no record of anyone approving it, which
    // is what gated the payout cells until c47851d, and it is the difference
    // between "reviewed and passed" and "someone edited a dropdown".
    //
    // 3 of 3,110 closed_won rows in production are in that state (none carries
    // an `approved` policy_event, confirming the path). They are NOT
    // backfilled: there is no evidence a review happened, and inventing a
    // timestamp would assert one that nobody performed. This stops it
    // recurring; those three are a question for a human.
    const REVIEW_TERMINAL = new Set(['closed_won', 'needs_revision']);
    const becomingReviewed = status !== undefined && status !== existing.status
      && REVIEW_TERMINAL.has(status) && isCompliance;
    if (becomingReviewed) {
      const reviewIso = new Date().toISOString();
      updates.compliance_reviewed_by = userId;
      updates.compliance_reviewed_at = reviewIso;
      // Build on whatever a preceding block already staged, so two status
      // rules in one request cannot drop each other's audit entry.
      const histBase = Array.isArray(updates.edit_history)
        ? updates.edit_history
        : (Array.isArray(existing.edit_history) ? existing.edit_history : []);
      updates.edit_history = [...histBase, {
        edited_at: reviewIso, at: reviewIso, by: userId, editor_id: userId, role: userRole,
        // Same action vocabulary the /approve and /return routes write, so the
        // drawer's Audit Trail reads identically however the decision was made.
        action: status === 'closed_won' ? 'approved' : 'returned',
        previous_status: existing.status, new_status: status,
        via: 'sale_edit',
      }];
    }

    if (customer_name !== undefined)   updates.customer_name    = titleCase(customer_name);
    if (customer_phone !== undefined)  updates.customer_phone   = customer_phone;
    if (customer_phone_2 !== undefined) updates.customer_phone_2 = customer_phone_2;
    if (customer_email !== undefined)  updates.customer_email   = customer_email;
    if (customer_address !== undefined) updates.customer_address = customer_address;
    if (car_year !== undefined)        updates.car_year         = car_year;
    if (car_make !== undefined)        updates.car_make         = car_make;
    if (car_model !== undefined)       updates.car_model        = car_model;
    if (car_miles !== undefined)       updates.car_miles        = car_miles;
    if (car_vin !== undefined)         updates.car_vin          = car_vin?.toUpperCase();
    if (plan !== undefined)            updates.plan             = plan;
    if (down_payment !== undefined)    updates.down_payment     = down_payment;
    if (monthly_payment !== undefined) updates.monthly_payment  = monthly_payment;
    if (payment_due_note !== undefined) updates.payment_due_note = payment_due_note;
    if (reference_no !== undefined)    updates.reference_no     = reference_no;
    if (client_name !== undefined)     updates.client_name      = titleCase(client_name);
    // Fronter credit is NEVER dropped by an edit that simply did not carry it.
    // The sale form builds this from the `sale_fronter` dynamic field, and no
    // company has that field configured, so every edit was sending null and
    // wiping the fronter the transfer had credited — 443 sales lost their
    // fronter this way, which is why a fronter's own month came up short.
    // Clearing a fronter on purpose is what Reassign Ownership is for.
    if (fronter_id !== undefined && (fronter_id || !existing.fronter_id)) {
      updates.fronter_id = fronter_id || null;
    }
    if (sale_date !== undefined)           updates.sale_date           = sale_date;
    if (form_data !== undefined)           updates.form_data           = titleCaseFormData(expandStateInFormData(form_data));
    if (closer_disposition !== undefined)  updates.closer_disposition  = closer_disposition;
    // Charge date for a post-dated sale. Re-arm the scheduler reminder whenever
    // it changes (clear charge_notified_at) so a moved charge date notifies
    // again; clearing it (null) silences the reminder.
    if (charge_at !== undefined) {
      updates.charge_at = charge_at || null;
      updates.charge_notified_at = null;
    }
    // Cancellation date — only compliance/superadmin can set it directly,
    // and only meaningful when the row transitions into a cancellation-like
    // status. Stored as YYYY-MM-DD (or null to clear).
    if (cancellation_date !== undefined && isCompliance) {
      if (cancellation_date === null || cancellation_date === '') {
        updates.cancellation_date = null;
      } else {
        const m = String(cancellation_date).match(/^(\d{4})-(\d{2})-(\d{2})/);
        const us = String(cancellation_date).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) updates.cancellation_date = m.slice(1).join('-');
        else if (us) updates.cancellation_date = `${us[3]}-${us[1].padStart(2,'0')}-${us[2].padStart(2,'0')}`;
        else return res.status(400).json({ error: 'cancellation_date must be YYYY-MM-DD or MM/DD/YYYY' });
      }
    }
    // Cancellation reason key — canonical key from the cancellation_reasons
    // catalog. Free text still goes into compliance_note. Compliance-only.
    if (cancellation_reason_key !== undefined && isCompliance) {
      updates.cancellation_reason_key = cancellation_reason_key || null;
    }
    // Chargeback fields — distinct from cancellation_date because the
    // money has already moved by the time a chargeback hits.
    if (chargeback_date !== undefined && isCompliance) {
      if (!chargeback_date) {
        updates.chargeback_date = null;
      } else {
        const m = String(chargeback_date).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) updates.chargeback_date = m.slice(1).join('-');
        else return res.status(400).json({ error: 'chargeback_date must be YYYY-MM-DD' });
      }
    }
    if (chargeback_amount !== undefined && isCompliance) {
      const n = parseFloat(chargeback_amount);
      updates.chargeback_amount = (chargeback_amount === null || chargeback_amount === '') ? null
        : (Number.isFinite(n) ? n : null);
    }

    let { data: updated, error: updateError } = await supabaseAdmin
      .from('sales').update(updates).eq('id', id).select().single();

    // If sales.cancellation_date doesn't exist yet (mig 075 not applied),
    // drop it from the patch and retry once so the rest of the edit still
    // persists. The 42703 code or "cancellation_date does not exist"
    // message both indicate the missing column.
    if (updateError && 'cancellation_date' in updates && (
      updateError.code === '42703' ||
      /cancellation_date/i.test(String(updateError.message || ''))
    )) {
      const { cancellation_date, ...withoutCancel } = updates;
      const r2 = await supabaseAdmin.from('sales').update(withoutCancel).eq('id', id).select().single();
      updated = r2.data; updateError = r2.error;
    }

    if (updateError) {
      logger.error('UPDATE_SALE', 'Update failed', updateError);
      return res.status(500).json({ error: updateError.message });
    }

    // Item 2 (UX audit) — a closer self-cancel is no longer silent: the sale's
    // fronter + the company's managers get a bell/push with the reason LABEL.
    // Only fires on non-compliance transitions INTO 'cancelled' (compliance has
    // its own onComplianceUpdate path; closed_lost is a lost deal, not a
    // cancellation). Config-gated like the other notification events; deduped
    // per sale so retries can't double-notify. Fire-and-forget.
    if (becomingCancelLike && status === 'cancelled' && !isCompliance) {
      (async () => {
        try {
          if (!(await getConfig(existing.company_id, 'notifications.sale_cancelled', true))) return;
          const reasonKey = String(req.body.cancellation_reason_key || '').trim();
          const catalog = await getConfig(null, 'cancellation_reasons', []);
          const reasonLabel = (Array.isArray(catalog) ? catalog : []).find(r => r?.key === reasonKey)?.label
            || (reasonKey ? reasonKey.replace(/_/g, ' ') : 'no reason recorded');
          const { data: prof } = await supabaseAdmin
            .from('user_profiles').select('first_name, last_name').eq('user_id', userId).maybeSingle();
          const closerName = `${prof?.first_name || ''} ${prof?.last_name || ''}`.trim() || 'A closer';
          const refNo = updated.reference_no || updated.id.slice(0, 8).toUpperCase();
          const payload = {
            type: 'sale_cancelled',
            title: `Sale cancelled — ${updated.customer_name || 'Customer'}`,
            message: `${closerName} cancelled ${updated.customer_name || 'the sale'} (Ref: ${refNo}). Reason: ${reasonLabel}.`,
            data: { sale_id: updated.id, reference_no: refNo, cancellation_reason_key: reasonKey || null },
            dedupBase: `sale_cancelled_${updated.id}`,
          };
          const targets = new Set();
          if (updated.fronter_id && updated.fronter_id !== userId) targets.add(updated.fronter_id);
          if (targets.size) await notifications.notifyUsers([...targets], { ...payload, companyId: updated.company_id });
          await notifications.notifyManagers(updated.company_id, payload);
        } catch (e) { logger.warn('SALE_CANCEL_NOTIF', e.message); }
      })();
    }

    logger.success('UPDATE_SALE', `Sale updated: ${id}`);
    res.json({ sale: updated });
  })
);

// ============================================================================
// PATCH /sales/:id/reassign — SUPERADMIN: change ownership
// Change a sale's fronter (fronter_id), closer (closer_id), creator
// (created_by) and/or company. Independent of VIN / status / superseded logic
// (those key on VIN + status, untouched here), so the active-policy reconcile is
// never disturbed. Optionally cascades onto the sale's linked transfer.
// ============================================================================
router.patch('/:id/reassign', asyncHandler(async (req, res) => {
  if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'Superadmin access required' });
  const { id } = req.params;
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  const { data: existing } = await supabaseAdmin.from('sales').select('*').eq('id', id).maybeSingle();
  if (!existing) return res.status(404).json({ error: 'Sale not found' });

  const userExists = async (uid) => {
    if (!uid) return false;
    const { data } = await supabaseAdmin.from('user_profiles').select('user_id').eq('user_id', uid).maybeSingle();
    return !!data;
  };

  const updates = {}, changes = {};
  for (const f of ['created_by', 'fronter_id', 'closer_id']) {
    if (has(f) && (body[f] || null) !== (existing[f] || null)) {
      if (body[f] && !(await userExists(body[f]))) return res.status(400).json({ error: `New ${f.replace('_id', '')} user not found` });
      updates[f] = body[f] || null;
      changes[f] = { from: existing[f], to: body[f] || null };
    }
  }
  if (has('company_id') && body.company_id && body.company_id !== existing.company_id) {
    const { data: co } = await supabaseAdmin.from('companies').select('id').eq('id', body.company_id).maybeSingle();
    if (!co) return res.status(400).json({ error: 'Target company not found' });
    updates.company_id = body.company_id;
    changes.company_id = { from: existing.company_id, to: body.company_id };
  }
  if (!Object.keys(changes).length) return res.status(400).json({ error: 'No ownership changes provided' });

  const history = Array.isArray(existing.edit_history) ? existing.edit_history : [];
  const reassignAt = new Date().toISOString();
  updates.edit_history = [...history, { edited_at: reassignAt, at: reassignAt, by: req.user.id, action: 'reassign', changes }];
  updates.updated_at = new Date().toISOString();

  const { data: updated, error } = await supabaseAdmin
    .from('sales').update(await stampActor('sales', updates, req.user.id)).eq('id', id).select('*').single();
  if (error) return res.status(500).json({ error: error.message });

  // Optional cascade to the linked transfer.
  let transferUpdated = false;
  if (body.cascade_transfer && existing.transfer_id) {
    const tUpd = {};
    if (changes.fronter_id) tUpd.created_by = updates.fronter_id;
    if (changes.closer_id) { tUpd.assigned_closer_id = updates.closer_id; tUpd.assigned_to = updates.closer_id; }
    if (changes.company_id) tUpd.company_id = updates.company_id;
    if (Object.keys(tUpd).length) {
      const { data: tr } = await supabaseAdmin.from('transfers').select('edit_history').eq('id', existing.transfer_id).maybeSingle();
      const th = Array.isArray(tr?.edit_history) ? tr.edit_history : [];
      await supabaseAdmin.from('transfers').update(await stampActor('transfers', {
        ...tUpd, updated_at: new Date().toISOString(),
        edit_history: [...th, { at: new Date().toISOString(), by: req.user.id, action: 'reassign-cascade', changes }],
      }, req.user.id)).eq('id', existing.transfer_id);
      transferUpdated = true;
    }
  }

  logger.info('SALE_REASSIGN', `Sale ${id} reassigned by ${req.user.id}`, { changes, transferUpdated });
  res.json({ ok: true, sale: updated, transfer_updated: transferUpdated });
}));

// ============================================================================
// POST /sales/:id/charge-failed — the branch that never existed
//
// The charge day arrives, the closer calls, and the card does NOT go through.
// Until now there was nothing to do with that: no reason, no retry, no record.
// The record just sat in the Post Date tab with a date in the past.
//
// Body: { reason_key, note?, next_charge_at }
//   next_charge_at is REQUIRED — a failed charge always gets another date. That
//   is the product decision: the record stays in the Post Date tab and the
//   reminder re-arms, rather than disappearing into a dead status. Clearing
//   charge_notified_at is what re-arms it (processDueCharges only picks up rows
//   where it IS NULL), exactly as editing the charge date already does.
//
// The attempt row is append-only, so "declined twice, then paid" stays readable
// a month later. sales.last_charge_fail_* is the denormalized newest attempt so
// the tab and the compliance list can show the reason without a per-row join.
// ============================================================================
router.post('/:id/charge-failed', asyncHandler(async (req, res) => {
  const userId   = req.user.id;
  const userRole = req.user.role;
  const { id }   = req.params;
  const { reason_key, note, next_charge_at } = req.body || {};

  if (!reason_key || typeof reason_key !== 'string') {
    return res.status(400).json({ error: 'A reason is required to record a failed charge' });
  }
  if (!next_charge_at) {
    return res.status(400).json({ error: 'Pick the next date to try the card' });
  }
  const nextAt = new Date(next_charge_at);
  if (Number.isNaN(nextAt.getTime())) {
    return res.status(400).json({ error: 'next_charge_at is not a valid date' });
  }

  const { data: sale, error } = await supabaseAdmin
    .from('sales').select('id,company_id,closer_id,created_by,fronter_id,closer_disposition,charge_at').eq('id', id).single();
  if (error || !sale) return res.status(404).json({ error: 'Sale not found' });

  // Owner-or-privileged, same shape as submit-review. A manager or compliance
  // may record the failure on the closer's behalf; another closer may not.
  // The manager tier is additionally scoped to the sale's OWN company — the old
  // role-only list let a manager at any company reschedule the charge date on
  // another company's post-date. See canAccessSale.
  if (!(await canAccessSale(req, sale))) {
    return res.status(403).json({ error: 'Only the sale owner can record a failed charge' });
  }

  // Guard the state, not just the permission: a sale that is no longer a
  // post-date has already been charged, and logging a failure against it would
  // put a contradictory reason on a live sale.
  if (!isPostDateDispo(sale.closer_disposition)) {
    return res.status(400).json({ error: 'This sale is not post-dated — there is no scheduled charge to fail' });
  }

  const nextIso = nextAt.toISOString();
  const now     = new Date().toISOString();

  // Append-only log first. If the sale update below fails we would rather hold
  // an attempt with no reschedule than reschedule with no reason on record.
  const { error: attemptErr } = await supabaseAdmin.from('post_date_attempts').insert({
    sale_id: id,
    reason_key,
    note: note || null,
    previous_charge_at: sale.charge_at || null,
    next_charge_at: nextIso,
    actor_id: userId,
  });
  if (attemptErr) return res.status(500).json({ error: attemptErr.message });

  const { data: updated, error: updErr } = await supabaseAdmin
    .from('sales')
    .update({
      charge_at: nextIso,
      charge_notified_at: null,        // re-arms processDueCharges for the new date
      last_charge_fail_reason_key: reason_key,
      last_charge_fail_at: now,
      last_modified_by: userId,
      updated_at: now,
    })
    .eq('id', id)
    .select()
    .single();
  if (updErr) return res.status(500).json({ error: updErr.message });

  logger.info('POST_DATE_FAIL', `Sale ${id} charge failed (${reason_key}), retry ${nextIso}`);
  res.json({ sale: updated });
}));

// ============================================================================
// GET /sales/:id/charge-attempts — the failed-charge history for one sale.
// Read-only. Compliance opens this on the sale record to see why a post-date
// has been sitting for three weeks; the closer sees their own history.
// ============================================================================
router.get('/:id/charge-attempts', asyncHandler(async (req, res) => {
  const { id } = req.params;
  // This route previously had NO access control of any kind — any authenticated
  // user could read any sale's failed-charge reasons/notes by id. Authorise the
  // parent sale first (returns null once it has already answered 404/403).
  if (!(await loadSaleForAccess(req, res, id))) return;
  const { data, error } = await supabaseAdmin
    .from('post_date_attempts')
    .select('id,reason_key,note,previous_charge_at,next_charge_at,actor_id,created_at')
    .eq('sale_id', id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });

  // Resolve actor display names in one round-trip rather than N.
  const actorIds = [...new Set((data || []).map(a => a.actor_id).filter(Boolean))];
  let names = {};
  if (actorIds.length) {
    const { data: profs } = await supabaseAdmin
      .from('user_profiles').select('user_id,first_name,last_name').in('user_id', actorIds);
    names = Object.fromEntries((profs || []).map(p => [
      p.user_id, [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
    ]));
  }
  res.json({ attempts: (data || []).map(a => ({ ...a, actor_name: names[a.actor_id] || null })) });
}));

// ============================================================================
// POST /sales/:id/submit-review — Closer submits sale for compliance review
// ============================================================================
router.post('/:id/submit-review', asyncHandler(async (req, res) => {
  const userId   = req.user.id;
  const userRole = req.user.role;
  const { id }   = req.params;

  const { data: sale, error } = await supabaseAdmin
    .from('sales').select('*').eq('id', id).single();
  if (error || !sale) return res.status(404).json({ error: 'Sale not found' });

  const isOwner = sale.created_by === userId || sale.closer_id === userId;
  // Superadmin can submit any sale for review on the owner's behalf.
  if (!isOwner && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only the sale owner can submit for review' });
  }

  if (!['open', 'needs_revision'].includes(sale.status)) {
    return res.status(400).json({ error: `Cannot submit a sale with status "${sale.status}" for review` });
  }

  // An un-charged post-date is not reviewable — the card has not been charged,
  // so there is nothing for compliance to approve yet. It enters review only
  // via Charge → Sale, which flips closer_disposition OFF post-date first and
  // therefore passes this guard.
  //
  // This lives here, not at the call sites, because there are five of them and
  // only ONE carried the check: StaffShell.handleSaleEdit. That one read the
  // disposition off the submitted form (`formData.closer_disposition`), which
  // is null whenever the edit payload has no resolvable disposition field — so
  // it resubmitted the very post-dates it meant to protect. handleSubmitForReview
  // and compliance's SalesTab had no check at all. Measured 2026-07-31: 5 post-
  // dated sales sat in pending_review, one submitted 0.5s after creation and
  // four between 32 minutes and 2 days later (the edit path). Repaired by
  // mig 222; this guard is what stops it happening again.
  if (isPostDateDispo(sale.closer_disposition)) {
    return res.status(400).json({
      error: 'This sale is post-dated — charge the card first ("Charge → Sale"). An un-charged post-date cannot go to compliance review.',
    });
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('sales')
    .update({
      status: 'pending_review',
      submitted_for_review_at: now,
      submitted_by: userId,
      compliance_note: null,
      updated_at: now,
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr) return res.status(500).json({ error: updateErr.message });

  const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(userId);
  const submitterName = authUser?.user?.user_metadata?.first_name || authUser?.user?.email || 'A closer';
  notifications.onSaleSubmittedForReview({ sale: updated, submitterName }).catch(() => {});

  logger.success('SUBMIT_REVIEW', `Sale ${id} submitted for review by ${userId}`);
  res.json({ sale: updated });
}));

// ============================================================================
// POST /sales/:id/compliance-approve — Compliance approves sale → closed_won
// ============================================================================
router.post('/:id/compliance-approve', asyncHandler(async (req, res) => {
  const userId   = req.user.id;
  const userRole = req.user.role;
  const { id }   = req.params;

  if (userRole !== 'compliance_manager' && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only compliance managers can approve sales' });
  }

  const { data: sale, error } = await supabaseAdmin
    .from('sales').select('*').eq('id', id).single();
  if (error || !sale) return res.status(404).json({ error: 'Sale not found' });

  if (sale.status !== 'pending_review') {
    return res.status(400).json({ error: `Sale must be in "pending_review" status to approve (current: ${sale.status})` });
  }

  const now = new Date().toISOString();
  const currentHistory = Array.isArray(sale.edit_history) ? sale.edit_history : [];
  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('sales')
    .update({
      status: 'closed_won',
      compliance_reviewed_by: userId,
      compliance_reviewed_at: now,
      compliance_note: null,
      updated_at: now,
      edit_history: [...currentHistory, {
        editor_id: userId,
        role: 'compliance_manager',
        action: 'approved',
        previous_status: 'pending_review',
        new_status: 'closed_won',
        edited_at: now,
      }],
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr) return res.status(500).json({ error: updateErr.message });

  const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(userId);
  const reviewerName = authUser?.user?.user_metadata?.first_name || authUser?.user?.email || 'Compliance';
  notifications.onSaleApproved({ sale: updated, reviewerName }).catch(() => {});

  // Auto-log "Approved" disposition on the linked transfer. The Supabase query
  // builder is a thenable with no .catch — await in try/catch so a logging
  // failure never throws and 500s an approval that already succeeded.
  if (sale.transfer_id) {
    try {
      await supabaseAdmin.from('disposition_actions').insert({
        transfer_id:      sale.transfer_id,
        company_id:       sale.company_id,
        user_id:          userId,
        disposition_name: sale.closer_disposition || 'Approved',
        color:            '#22c55e',
        note:             `Approved by compliance (${reviewerName})`,
        setter_role:      userRole,
      });
    } catch (err) { logger.error('DISPO_AUTO', 'approve dispo log failed', err); }
  }

  logger.success('COMPLIANCE_APPROVE', `Sale ${id} approved by ${userId}`);
  res.json({ sale: updated });
}));

// ============================================================================
// POST /sales/:id/compliance-return — Compliance returns sale to closer with note
// ============================================================================
router.post('/:id/compliance-return', [
  body('note').isString().trim().notEmpty().withMessage('A note explaining what needs to change is required').isLength({ max: 2000 }).withMessage('Note must be 2000 characters or fewer'),
], asyncHandler(async (req, res) => {
  const errs = validationResult(req);
  if (!errs.isEmpty()) return res.status(400).json({ errors: errs.array() });

  const userId   = req.user.id;
  const userRole = req.user.role;
  const { id }   = req.params;
  const { note } = req.body;

  if (userRole !== 'compliance_manager' && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only compliance managers can return sales' });
  }

  const { data: sale, error } = await supabaseAdmin
    .from('sales').select('*').eq('id', id).single();
  if (error || !sale) return res.status(404).json({ error: 'Sale not found' });

  if (sale.status !== 'pending_review') {
    return res.status(400).json({ error: `Sale must be in "pending_review" status to return (current: ${sale.status})` });
  }

  const now = new Date().toISOString();
  const currentHistory = Array.isArray(sale.edit_history) ? sale.edit_history : [];
  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('sales')
    .update({
      status: 'needs_revision',
      compliance_note: note,
      compliance_reviewed_by: userId,
      compliance_reviewed_at: now,
      updated_at: now,
      edit_history: [...currentHistory, {
        editor_id: userId,
        role: 'compliance_manager',
        action: 'returned',
        previous_status: 'pending_review',
        new_status: 'needs_revision',
        note,
        edited_at: now,
      }],
    })
    .eq('id', id)
    .select()
    .single();

  if (updateErr) return res.status(500).json({ error: updateErr.message });

  const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(userId);
  const reviewerName = authUser?.user?.user_metadata?.first_name || authUser?.user?.email || 'Compliance';
  notifications.onSaleReturned({ sale: updated, reviewerName, note }).catch(() => {});

  // Auto-log "Needs Revision" disposition on the linked transfer (await — the
  // query builder has no .catch; swallow logging errors without 500ing the return).
  if (sale.transfer_id) {
    try {
      await supabaseAdmin.from('disposition_actions').insert({
        transfer_id:      sale.transfer_id,
        company_id:       sale.company_id,
        user_id:          userId,
        disposition_name: 'Needs Revision',
        color:            '#ef4444',
        note:             note,
        setter_role:      userRole,
      });
    } catch (err) { logger.error('DISPO_AUTO', 'return dispo log failed', err); }
  }

  logger.success('COMPLIANCE_RETURN', `Sale ${id} returned by ${userId} with note`);
  res.json({ sale: updated });
}));

// ============================================================================
// POST /sales/:id/compliance — Compliance manager edits sale with mandatory reason
// Only compliance_manager role (in biztrixventure) can call this.
// ============================================================================
router.post('/:id/compliance', [
  body('status').optional().isString(),
  body('reason').optional({ checkFalsy: true }).isString(),
], asyncHandler(async (req, res) => {
  const errs = validationResult(req);
  if (!errs.isEmpty()) return res.status(400).json({ errors: errs.array() });

  const userId   = req.user.id;
  const userRole = req.user.role;

  if (userRole !== 'compliance_manager' && userRole !== 'superadmin') {
    return res.status(403).json({ error: 'Only compliance managers can use this endpoint' });
  }

  const out = await complianceUpdateSale({ id: req.params.id, body: req.body, userId });
  return res.status(out.code).json(out.json);
}));

// The compliance update itself, apart from WHO may ask for it. The route above
// is compliance's door; the support desk's "cancel this policy" (routes/
// support.js) is a second, narrower door onto the SAME write, so a policy
// cancelled by a support agent is stamped, audited and notified exactly like
// one cancelled by compliance. Returns { code, json }; never throws for a
// refused request. `historyRole` is the role written to edit_history.
async function complianceUpdateSale({ id, body: reqBody = {}, userId, historyRole = 'compliance_manager', editorLabel = 'Compliance' }) {
  const res = { status: (code) => ({ json: (json) => ({ code, json }) }), json: (json) => ({ code: 200, json }) };
  const req = { body: reqBody };
  const { reason, status, cancellation_date } = reqBody;

  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('sales').select('*').eq('id', id).single();
  if (fetchErr || !existing) return res.status(404).json({ error: 'Sale not found' });

  const COMPLIANCE_STATUSES = ['cancelled', 'compliance_cancelled', 'dispute', 'chargeback', 'open', 'sold', 'follow_up', 'closed_won', 'closed_lost'];
  const CANCEL_LIKE = new Set(['cancelled', 'compliance_cancelled', 'closed_lost', 'chargeback', 'dispute']);
  // G24 — statuses where compliance is terminally adjudicating the row.
  // We stamp compliance_locked_at on transition so closers can't revert.
  const TERMINAL_LOCK = new Set(['compliance_cancelled', 'chargeback', 'dispute']);

  if (status && !COMPLIANCE_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid status', allowed: COMPLIANCE_STATUSES });
  }

  // G28 — when applying a cancel-like status, require a canonical reason key
  // alongside the free-text reason so top-reason reports work. Aligns the
  // single-sale path with the bulk path (which already enforces this).
  const reasonKeyIn = req.body?.cancellation_reason_key;
  if (status && CANCEL_LIKE.has(status) && !String(reasonKeyIn || '').trim()) {
    return res.status(400).json({ error: 'A canonical cancellation_reason_key is required when applying a cancellation status. Pick from the cancellation_reasons catalog.' });
  }

  // Normalize cancellation_date to YYYY-MM-DD (or null). Accepts ISO,
  // M/D/YYYY, MM/DD/YYYY. Bad input → 400 so the operator sees the rule.
  let normCancelDate;
  if (cancellation_date !== undefined && cancellation_date !== null && cancellation_date !== '') {
    const s = String(cancellation_date).trim();
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const us  = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (iso) normCancelDate = iso.slice(1).join('-');
    else if (us) normCancelDate = `${us[3]}-${us[1].padStart(2,'0')}-${us[2].padStart(2,'0')}`;
    else return res.status(400).json({ error: 'cancellation_date must be YYYY-MM-DD or MM/DD/YYYY' });
  } else if (cancellation_date === null || cancellation_date === '') {
    normCancelDate = null;
  }

  // Build update — only allow specific fields for compliance
  const updates = await stampActor('sales', { updated_at: new Date().toISOString() }, userId);
  if (status) updates.status = status;

  // The same omission PUT /:id had, in the route actually named /compliance:
  // closed_won is in COMPLIANCE_STATUSES, so this endpoint could approve a sale
  // while recording nobody as having reviewed it. It stamps compliance_locked_at
  // for the TERMINAL_LOCK set but never compliance_reviewed_by/at.
  //
  // Kept to the same two statuses PUT stamps — the ones /approve and /return
  // stamp. NOT widened to CANCEL_LIKE, even though the compliance BULK route
  // (routes/compliance.js) stamps all seven: migration 309 defines approved as
  // `compliance_reviewed_at IS NOT NULL OR status = 'closed_won'` for the payout
  // KPIs, so stamping a cancellation here would newly pull cancelled rows into
  // that definition and move money figures. Reconciling those two routes is a
  // decision about what the column MEANS, not a bug fix, so it stays flagged
  // rather than being made silently.
  if ((status === 'closed_won' || status === 'needs_revision') && status !== existing.status) {
    updates.compliance_reviewed_by = userId;
    updates.compliance_reviewed_at = updates.updated_at;
  }
  // Write cancellation_date when caller sent one OR when status is
  // cancel-like (then default to today if not provided).
  const isCancelLike = status && CANCEL_LIKE.has(status);
  if (normCancelDate !== undefined) {
    updates.cancellation_date = normCancelDate;
  } else if (isCancelLike && !existing.cancellation_date) {
    updates.cancellation_date = new Date().toISOString().slice(0, 10);
  }
  // G28 — canonical reason key (validator above already enforced it for
  // cancel-like statuses; this just persists what was sent).
  if (reasonKeyIn !== undefined) {
    updates.cancellation_reason_key = String(reasonKeyIn || '').trim() || null;
  }
  // G24 — stamp compliance_locked_at on terminal-lock transition; clear
  // it when compliance restores the row to a non-terminal state so a
  // mistaken cancel can be undone without manual SQL.
  if (status && TERMINAL_LOCK.has(status)) {
    updates.compliance_locked_at = new Date().toISOString();
  } else if (status && existing.compliance_locked_at && !TERMINAL_LOCK.has(status)) {
    updates.compliance_locked_at = null;
  }

  // Append audit entry
  const currentHistory = Array.isArray(existing.edit_history) ? existing.edit_history : [];
  updates.edit_history = [...currentHistory, {
    editor_id: userId,
    role:      historyRole,
    reason,
    previous_status:   existing.status,
    new_status:        status || existing.status,
    cancellation_date: updates.cancellation_date ?? null,
    edited_at:         new Date().toISOString(),
  }];

  let { data: updated, error: updateErr } = await supabaseAdmin
    .from('sales').update(updates).eq('id', id).select().single();

  // Survive deployments where mig 075 hasn't landed yet — strip
  // cancellation_date and retry once.
  if (updateErr && 'cancellation_date' in updates && (
    updateErr.code === '42703' ||
    /cancellation_date/i.test(String(updateErr.message || ''))
  )) {
    const { cancellation_date: _, ...withoutCancel } = updates;
    const r2 = await supabaseAdmin.from('sales').update(withoutCancel).eq('id', id).select().single();
    updated = r2.data; updateErr = r2.error;
  }

  if (updateErr) return res.status(500).json({ error: updateErr.message });

  // Status changed → bust SPIFF auto-metric cache + ping live counters.
  if (status && status !== existing.status) { try { await spiffOnSalesChanged(); } catch { /* non-critical */ } }

  // Notify managers
  const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(userId);
  const editorName = authUser?.user?.user_metadata?.first_name || authUser?.user?.email || editorLabel;
  notifications.onComplianceUpdate({
    sale: updated, editorName, reason,
    // Who did it and what the status was: a status change is also told to
    // compliance, superadmins, the support desk and the sale's own people.
    actorId: userId, actorDept: editorLabel, fromStatus: existing.status,
  }).catch(() => {});

  return res.json({ sale: updated });
}
router.complianceUpdateSale = complianceUpdateSale;

// The first monthly payment date of a sale, changed on its own. The date lives
// in ONE place -- sales.form_data.Monthly_Date, the field the sale form edits --
// so writing it here is the same change compliance makes by editing the sale:
// every screen that reads the sale shows the new date, the field audit log
// records it, and the mig 360 trigger carries it to the transfer when the
// transfer holds that field. Only this key is written; the rest of form_data is
// left exactly as it was. Returns { code, json }, like complianceUpdateSale.
async function setSaleMonthlyDate({ id, monthlyDate, userId, historyRole = 'compliance_manager', note = '' }) {
  const out = (code, json) => ({ code, json });
  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('sales').select('id, form_data, edit_history').eq('id', id).single();
  if (fetchErr || !existing) return out(404, { error: 'Sale not found' });

  const fd = (existing.form_data && typeof existing.form_data === 'object' && !Array.isArray(existing.form_data)) ? existing.form_data : {};
  const previous = fd.Monthly_Date === undefined || fd.Monthly_Date === '' ? null : fd.Monthly_Date;
  const nowIso = new Date().toISOString();
  const updates = await stampActor('sales', { updated_at: nowIso }, userId);
  updates.form_data = { ...fd, Monthly_Date: monthlyDate };
  const hist = Array.isArray(existing.edit_history) ? existing.edit_history : [];
  updates.edit_history = [...hist, {
    edited_at: nowIso, at: nowIso, by: userId, editor_id: userId, role: historyRole,
    action: 'monthly_date',
    changes: { Monthly_Date: { from: previous, to: monthlyDate } },
    note: String(note || '').trim().slice(0, 500) || null,
  }];

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('sales').update(updates).eq('id', id).select('id, form_data').single();
  if (updateErr) return out(500, { error: updateErr.message });
  return out(200, { sale: updated, previous });
}
router.setSaleMonthlyDate = setSaleMonthlyDate;

// ============================================================================
// DELETE /sales/:id
// ============================================================================
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;
    const userRole = req.user.role;

    logger.info('DELETE_SALE', `id=${id}, user=${userId}`);

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from('sales').select('*').eq('id', id).single();
    if (fetchError || !existing) return res.status(404).json({ error: 'Sale not found' });

    const isCompliance = userRole === 'compliance_manager' || userRole === 'superadmin';
    // delete_sale only (role grant, or a per-user override); compliance and
    // superadmin always pass. There is NO "your own sale" bypass any more:
    // until 2026-11-12 a closer could delete any sale they had keyed, which is
    // the end-user delete access the operator revoked. A deleted sale is still
    // restorable from its field_audit_log DELETE snapshot.
    const canDelete = isCompliance || await hasPermission(userId, req.user.company_id, 'delete_sale');
    if (!canDelete) return res.status(403).json({ error: 'Permission denied' });

    // Company scope guard: a non-compliance deleter can only delete sales in
    // their own company (compliance + superadmin see all).
    if (!isCompliance && existing.company_id !== req.user.company_id) {
      return res.status(403).json({ error: 'Sale not within your company scope' });
    }

    const { error: deleteError } = await supabaseAdmin.from('sales').delete().eq('id', id);
    if (deleteError) return res.status(500).json({ error: deleteError.message });

    logger.success('DELETE_SALE', `Sale deleted: ${id}`);
    res.json({ message: 'Sale deleted successfully' });
  })
);

// ============================================================================
// POST /sales/:id/resell — resell an existing sale on the same transfer.
// Body: { intent: string, reason?: string }
// Behavior:
//   resell        → old sale.status = compliance_cancelled, new sale = open
//   additional_car→ old sale untouched, new sale = open (different car)
//   renewal       → old sale.status = expired (if not terminal), new sale = open
//   other / *     → treated as 'resell'
// Config gates:
//   resell.enabled_statuses  → old sale's current status must be in this list
//   resell.warning_statuses  → if old status is in this list, reason is required
//   resell.cooldown_days     → minimum gap since the last resell on this sale
//   resell.require_reason_text → reason mandatory regardless of status
//   resell.auto_block_after_chargebacks → block if this customer has been
//                              chargebacked at least N times
// ============================================================================
router.post('/:id/resell', [
  body('intent').isString().trim().notEmpty().withMessage('intent is required'),
  body('reason').optional().isString().trim(),
], asyncHandler(async (req, res) => {
  const errs = validationResult(req);
  if (!errs.isEmpty()) return res.status(400).json({ errors: errs.array() });

  const { id } = req.params;
  const userId   = req.user.id;
  const userRole = req.user.role;
  const intent   = req.body.intent;
  const reason   = (req.body.reason || '').trim();

  // ── Permission: closer (on their own sale), closer manager, superadmin ───
  if (!['closer', 'closer_manager', 'company_admin', 'operations_manager', 'compliance_manager', 'superadmin', 'readonly_admin'].includes(userRole)) {
    return res.status(403).json({ error: 'Resell is restricted to closer-side roles.' });
  }

  // ── Load the source sale ─────────────────────────────────────────────────
  const { data: old, error: fetchErr } = await supabaseAdmin
    .from('sales').select('*').eq('id', id).single();
  if (fetchErr || !old) return res.status(404).json({ error: 'Sale not found' });

  if (userRole === 'closer' && old.closer_id !== userId) {
    return res.status(403).json({ error: 'You can only resell your own sales.' });
  }
  // Only the `closer` branch above was ownership-checked — every other allowed
  // role could resell ANY sale by id. That is a write-side cross-tenant bug: it
  // cancels the target company's sale AND forks a new row into their company
  // stamped with the caller as closer. Scope the manager tier to the sale's own
  // company (cross-company roles are unaffected). See canAccessSale.
  if (!(await canAccessSale(req, old))) {
    return res.status(403).json({ error: 'You can only resell sales in your own company.' });
  }

  const companyId = old.company_id;

  // ── Config-driven eligibility checks ─────────────────────────────────────
  const enabled = (await getConfig(companyId, 'resell.enabled_statuses', [])) || [];
  const warning = (await getConfig(companyId, 'resell.warning_statuses', [])) || [];
  const cooldownDays = parseInt(await getConfig(companyId, 'resell.cooldown_days', 7), 10) || 0;
  const requireReasonGlobal = !!(await getConfig(companyId, 'resell.require_reason_text', false));
  const autoBlockN  = parseInt(await getConfig(companyId, 'resell.auto_block_after_chargebacks', 2), 10) || 0;

  if (!enabled.includes(old.status)) {
    return res.status(400).json({ error: `Resell not allowed from status "${old.status}". Adjust Business Rules → Resell to enable.` });
  }
  if (requireReasonGlobal && !reason) {
    return res.status(400).json({ error: 'Reason text is required (configured in Business Rules).' });
  }
  if (warning.includes(old.status) && !reason) {
    return res.status(400).json({ error: `Status "${old.status}" requires a written reason for resell.` });
  }

  // Cooldown — block if another resell of this sale happened within N days
  if (cooldownDays > 0) {
    const cutoff = new Date(Date.now() - cooldownDays * 86400000).toISOString();
    const { data: recent } = await supabaseAdmin
      .from('sales').select('id, created_at')
      .eq('original_sale_id', old.id)
      .gte('created_at', cutoff)
      .limit(1);
    if (recent && recent.length) {
      return res.status(429).json({ error: `Cooldown active — last resell of this sale was within ${cooldownDays} day(s). Try again later.` });
    }
  }

  // Auto-block on repeat chargebacks (same customer phone)
  if (autoBlockN > 0 && old.customer_phone) {
    const { count: cbCount } = await supabaseAdmin
      .from('sales').select('id', { count: 'exact', head: true })
      .eq('customer_phone', old.customer_phone)
      .eq('status', 'chargeback');
    if ((cbCount || 0) >= autoBlockN && userRole !== 'superadmin') {
      return res.status(403).json({ error: `Customer is auto-blocked after ${cbCount} chargeback(s). Manager override required.` });
    }
  }

  // ── Build new sale row ──────────────────────────────────────────────────
  // Copy customer + (for resell/renewal) vehicle. additional_car clears
  // vehicle so closer fills fresh. Status starts open so closer can finish
  // entering policy before submitting to compliance.
  const isAdditional = intent === 'additional_car';
  // Initial status — config-driven via compliance.resell_initial_status.
  // Default 'pending_review' shoves the new sale straight to compliance; 'open'
  // lets the closer keep editing before submitting.
  const initialStatus = await getConfig(companyId, 'compliance.resell_initial_status', 'pending_review');

  // Prefill the new sale's FORM with the old customer's identity. The SaleForm
  // renders dynamic fields from form_data, so without this the resold form opened
  // blank even though the typed customer columns were copied. We carry every
  // customer-identity key but DROP the vehicle + policy keys so the closer enters
  // those fresh (matches the typed columns cleared below).
  const oldFd = (old.form_data && typeof old.form_data === 'object') ? old.form_data : {};
  const VEHICLE_RE = /car|vehicle|\bmake\b|model|\bvin\b|mile|odomet|year|variant|trim/i;
  const POLICY_RE  = /plan|reference|refno|down.?pay|monthly|payment|sale.?date|disposition|coverage|policy|\bterm\b|duration|call.?review/i;
  const prefillFd = {};
  for (const [k, v] of Object.entries(oldFd)) {
    if (VEHICLE_RE.test(k) || POLICY_RE.test(k)) continue;   // closer re-enters vehicle + policy
    prefillFd[k] = v;
  }

  const newRow = {
    transfer_id:      old.transfer_id,
    company_id:       old.company_id,
    fronter_id:       old.fronter_id,         // audit only; attribution gated by config
    closer_id:        userId,
    created_by:       userId,
    customer_name:    old.customer_name,
    customer_phone:   old.customer_phone,
    customer_phone_2: old.customer_phone_2,
    customer_email:   old.customer_email,
    customer_address: old.customer_address,
    form_data:        prefillFd,                // prefill customer identity into the form
    reference_no:     generateReferenceNo(),
    sale_date:        new Date().toISOString().slice(0, 10),
    status:           initialStatus,
    is_resell:        true,
    original_sale_id: old.id,
    resell_intent:    intent,
    resell_reason:    reason || null,
    // G19 — preserve lifetime-customer fronter credit across resells.
    // If the old row was itself a resell, walk its chain; else use its
    // fronter_id as the original. New resell rows always know who first
    // brought this customer, even after re-fronts.
    original_fronter_id: old.original_fronter_id || old.fronter_id || null,
    // vehicle: carry over for resell/renewal, blank for additional_car
    car_year:  isAdditional ? null : old.car_year,
    car_make:  isAdditional ? null : old.car_make,
    car_model: isAdditional ? null : old.car_model,
    car_vin:   isAdditional ? null : old.car_vin,
    car_miles: isAdditional ? null : old.car_miles,
    // policy fields stay blank — closer fills before submit
  };

  const stampedNew = await stampActor('sales', newRow, userId);
  const { data: created, error: insertErr } = await supabaseAdmin
    .from('sales').insert(stampedNew).select().single();
  if (insertErr) {
    logger.error('RESELL', `insert failed: ${insertErr.message}`);
    return res.status(500).json({ error: insertErr.message });
  }

  // ── Flip old sale's status (only when intent semantically replaces) ─────
  let oldStatusNext = null;
  if (intent === 'resell' || intent === 'other') oldStatusNext = 'compliance_cancelled';
  else if (intent === 'renewal' && !['expired', 'compliance_cancelled', 'cancelled'].includes(old.status)) {
    oldStatusNext = 'expired';
  }

  if (oldStatusNext) {
    const history = Array.isArray(old.edit_history) ? old.edit_history : [];
    const patch = {
      status:     oldStatusNext,
      updated_at: new Date().toISOString(),
      edit_history: [...history, {
        editor_id: userId,
        role:      'resell',
        action:    `status:${old.status}→${oldStatusNext}`,
        intent,
        new_sale_id: created.id,
        reason:    reason || null,
        edited_at: new Date().toISOString(),
      }],
    };
    const stampedOld = await stampActor('sales', patch, userId);
    await supabaseAdmin.from('sales').update(stampedOld).eq('id', old.id);
  }

  // ── Disposition log entry (visible in lead intelligence + audit) ────────
  try {
    await supabaseAdmin.from('disposition_actions').insert({
      transfer_id: old.transfer_id,
      company_id:  old.company_id,
      user_id:     userId,
      disposition_name: `Resell: ${intent}`,
      color:       '#6366f1',
      note:        reason ? `Resell intent=${intent}, ref=${created.reference_no}: ${reason}` : `Resell intent=${intent}, new ref=${created.reference_no}`,
      setter_role: 'closer',
    });
  } catch (e) { logger.warn('RESELL', `disposition log failed: ${e.message}`); }

  // Notifications — config-gated fanout (see notificationService.onResellCreated)
  try {
    const { data: closerProfile } = await supabaseAdmin
      .from('user_profiles').select('first_name, last_name').eq('user_id', userId).maybeSingle();
    const closerName = [closerProfile?.first_name, closerProfile?.last_name].filter(Boolean).join(' ') || 'A closer';
    notifications.onResellCreated({ newSale: created, oldSale: old, closerName, intent }).catch(() => {});
  } catch { /* non-critical */ }

  logger.success('RESELL', `sale ${old.id} → new sale ${created.id} (intent=${intent})`);
  res.json({
    ok: true,
    sale: created,
    old_sale: { id: old.id, status: oldStatusNext || old.status },
  });
}));

// ============================================================================
// Card confirmation (mig 367) -- READ side, compliance + superadmin.
// The closer who typed it has no way back to it: there is no branch here for
// any other role. The support desk has its own door (/support/policies/:id/card).
//   GET  /sales/:id/card-confirmation          everything except the number
//   POST /sales/:id/card-confirmation/reveal   the full number; every call is logged
// ============================================================================
const CARD_READERS = ['superadmin', 'compliance_manager'];
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

router.get('/:id/card-confirmation', asyncHandler(async (req, res) => {
  if (!CARD_READERS.includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Sale not found' });
  res.json({ confirmation: await cardConfirm.summary(req.params.id) });
}));

router.post('/:id/card-confirmation/reveal', asyncHandler(async (req, res) => {
  if (!CARD_READERS.includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Sale not found' });
  const out = await cardConfirm.reveal(req.params.id, req.user);
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  res.set('Cache-Control', 'no-store');
  res.json({ number: out.number });
}));

module.exports = router;
