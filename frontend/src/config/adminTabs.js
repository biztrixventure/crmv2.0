// ============================================================================
// adminTabs.js — SINGLE SOURCE OF TRUTH for the AdminPanel sidebar tab catalog.
//
// Both pages/AdminPanel.jsx (what a user actually sees) and the SuperAdmin
// ReadonlyAdminManager (the governance matrix) import this so they can never
// drift. Historically the manager kept a hand-copied TAB_CATALOG that fell out
// of sync (18 of 33 tabs) — this file kills that.
//
// Each entry:
//   id            — the activeTab id used across AdminPanel
//   label         — sidebar label
//   group         — UI grouping for the governance matrix
//   roEligible    — can a readonly_admin EVER see this tab? (false = superadmin
//                   only; never offered in the RO governance matrix)
//   defaultForRo  — preselected when creating/parity-resetting a readonly_admin
//   gate          — extra runtime gate beyond role (permission key or feature
//                   flag) that AdminPanel already applies; informational here
// ============================================================================

export const ADMIN_TAB_GROUPS = {
  overview:      'Overview',
  cross_company: 'Cross-Company',
  admin:         'Admin',
  tools:         'Tools',
  content:       'Content',
  engagement:    'Engagement',
  superadmin:    'SuperAdmin only',
};

// Full catalog — mirrors the navItems array in pages/AdminPanel.jsx. Keep the
// ids identical. roEligible:false entries are the superadmin-exclusive tabs
// (never shown to a readonly_admin regardless of governance config).
export const ADMIN_TAB_CATALOG = [
  // Overview — always visible
  { id: 'dashboard',        label: 'Dashboard',            group: 'overview',      roEligible: true,  defaultForRo: true,  gate: null },
  { id: 'calendar',         label: 'Calendar',             group: 'overview',      roEligible: true,  defaultForRo: true,  gate: null },

  // Cross-company (→ ComplianceShell lists)
  { id: 'cc-sales',         label: 'All Sales',            group: 'cross_company', roEligible: true,  defaultForRo: true,  gate: null },
  { id: 'cc-transfers',     label: 'All Transfers',        group: 'cross_company', roEligible: true,  defaultForRo: true,  gate: null },
  { id: 'cc-callbacks',     label: 'All Callbacks',        group: 'cross_company', roEligible: true,  defaultForRo: true,  gate: null },
  // Both were in the sidebar but missing HERE, so a readonly admin with a
  // chosen tab list could never be given them: the tick box did not exist.
  { id: 'cc-qa',            label: 'QA Department',        group: 'cross_company', roEligible: true,  defaultForRo: false, gate: null },

  // Admin surfaces
  { id: 'companies',        label: 'Companies',            group: 'admin',         roEligible: true,  defaultForRo: true,  gate: null },
  { id: 'teams',            label: 'Teams',                group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  // The sidebar calls this row "Team Performance". The id is the stored one.
  { id: 'quota_report',     label: 'Team Performance',     group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  // Company Reports (mig 332). NEW id -- never rename: readonly governance stores it.
  { id: 'company-reports',  label: 'Company Reports',      group: 'admin',         roEligible: true,  defaultForRo: true,  gate: null },
  // Support / retention reports (mig 356). Read-only eligible: approvals and
  // client assignment are refused server-side for a readonly admin.
  { id: 'support-reports',  label: 'Support Reports',      group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  { id: 'forms',            label: 'Form Builder',         group: 'admin',         roEligible: true,  defaultForRo: false, gate: 'manage_forms' },
  { id: 'bulk-upload',      label: 'Bulk Upload',          group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  { id: 'chat',             label: 'Chat Control',         group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  { id: 'features',         label: 'Features',             group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  { id: 'business-rules',   label: 'Business Rules',       group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },
  { id: 'clients-plans',    label: 'Clients & Plans',      group: 'admin',         roEligible: true,  defaultForRo: false, gate: null },

  // Tools / intelligence
  { id: 'sale-search',      label: 'Lead Search',          group: 'tools',         roEligible: true,  defaultForRo: true,  gate: 'search_sales' },
  { id: 'customer-profiles',label: 'Customer Profiles',    group: 'tools',         roEligible: true,  defaultForRo: true,  gate: null },
  { id: 'data-analyzer',    label: 'Data Analyzer',        group: 'tools',         roEligible: true,  defaultForRo: true,  gate: null },

  // Content
  { id: 'faqs',             label: 'FAQs',                 group: 'content',       roEligible: true,  defaultForRo: false, gate: 'manage_faqs' },
  { id: 'scripts',          label: 'Scripts',              group: 'content',       roEligible: true,  defaultForRo: false, gate: 'manage_faqs' },
  // Superadmin-only here (never a readonly_admin) — quiz creation/assignment is
  // a management action, not a read surface.
  { id: 'quizzes',          label: 'Quizzes',              group: 'content',       roEligible: false, defaultForRo: false, gate: null },
  // Training portal (mig 311). Read-only eligible: a readonly_admin looking at
  // what a company teaches its new hires is reading, and every write inside the
  // portal is refused by readonlyGuard on /api/training anyway.
  { id: 'training',         label: 'Training',             group: 'content',       roEligible: true,  defaultForRo: false, gate: null },

  // Engagement
  { id: 'announcements',    label: 'Announcements',        group: 'engagement',    roEligible: true,  defaultForRo: false, gate: null },
  { id: 'marquee',          label: 'Marquee',              group: 'engagement',    roEligible: true,  defaultForRo: false, gate: null },
  { id: 'spiff',            label: 'SPIFF',                group: 'engagement',    roEligible: true,  defaultForRo: false, gate: null },
  { id: 'payments',         label: 'Payment Reminders',    group: 'engagement',    roEligible: true,  defaultForRo: false, gate: null },

  // SuperAdmin-only — NEVER a readonly_admin (roEligible:false)
  { id: 'batches',          label: 'Batches',              group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'note-shortcodes',  label: 'Note Shortcuts',       group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'data-cleanup',     label: 'Data Cleanup',         group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'vicidial',         label: 'VICIdial',             group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  // Connected dialers (mig 320) — CallTools and anything else with a webhook.
  // Superadmin-only for the same reason VICIdial is: the page holds API tokens
  // and the live webhook URLs, and rotating one silently breaks a dialer.
  { id: 'dialers',          label: 'Dialers',              group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'task-boards',      label: 'Task Boards',          group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'blacklist',        label: 'Blacklist / DNC',      group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'egress',           label: 'Data Egress',          group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  // IP access control (mig 319) -- who may reach the CRM from where. Never a
  // readonly_admin surface.
  { id: 'ip-access',        label: 'IP Access',            group: 'superadmin',    roEligible: false, defaultForRo: false, gate: 'ip_access.manage' },
  { id: 'branding',         label: 'Branding & SEO',       group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'appearance',       label: 'Appearance',           group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  // PWA install + the push event matrix. Superadmin only: it decides who gets
  // notified about sales, transfers and compliance across every tenant, which
  // is not a read-only surface even for a readonly_admin.
  { id: 'pwa',              label: 'Progressive Web App',  group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'readonly-admins',  label: 'Readonly Admins',      group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
  { id: 'user-control',     label: 'User Control Center',  group: 'superadmin',    roEligible: false, defaultForRo: false, gate: null },
];

// The tabs a readonly_admin can ever be granted (the governance matrix domain).
export const RO_ELIGIBLE_TABS = ADMIN_TAB_CATALOG.filter(t => t.roEligible);

// Parity default: every RO-eligible tab (the "full SuperAdmin parity" baseline).
export const RO_PARITY_TAB_IDS = RO_ELIGIBLE_TABS.map(t => t.id);

// The lighter "defaults" preset used when creating a new RO.
export const RO_DEFAULT_TAB_IDS = RO_ELIGIBLE_TABS.filter(t => t.defaultForRo).map(t => t.id);

// Dashboard is never stripped — a RO must always land somewhere.
export const RO_MIN_TAB_IDS = ['dashboard'];

// Grouped view for rendering the governance matrix.
export function groupedRoTabs() {
  const m = new Map();
  for (const t of RO_ELIGIBLE_TABS) {
    if (!m.has(t.group)) m.set(t.group, []);
    m.get(t.group).push(t);
  }
  return [...m.entries()];
}
