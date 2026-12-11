// ============================================================================
// readonlyWrites -- what a readonly admin may CHANGE, when a superadmin says so.
//
// A readonly admin is refused every write by readonlyGuard. A superadmin can
// now tick, per AREA of the admin panel, two things: "may change" (create +
// edit) and "may delete". A ticked write runs AS A SUPERADMIN for that one
// request -- the routes know nothing about this; readonlyGuard decides, here.
//
// The catalog is an ALLOW list. A path that belongs to no area can never be
// granted, which is how the dangerous surfaces stay closed without a tick box
// to forget: the readonly-admin settings themselves, IP access, data egress,
// connections, dialers, branding, data cleanup, payouts, module designations.
// NEVER (below) closes the few dangerous paths that sit INSIDE a grantable
// area, and a grant never applies to them.
//
// Pure (no database), so the matcher is tested on its own.
// ============================================================================

const AREAS = [
  { key: 'sales',      group: 'Records',    label: 'Sales',
    prefixes: ['/api/sales', '/api/compliance/sales', '/api/compliance/bulk-status', '/api/compliance/recordings'] },
  { key: 'transfers',  group: 'Records',    label: 'Transfers',
    prefixes: ['/api/transfers', '/api/compliance/transfers'] },
  { key: 'callbacks',  group: 'Records',    label: 'Callbacks',
    prefixes: ['/api/callbacks', '/api/compliance/callbacks', '/api/callback-numbers'] },
  { key: 'reviews',    group: 'Records',    label: 'QA / call reviews',
    prefixes: ['/api/reviews', '/api/qa', '/api/qa2'] },
  { key: 'support',    group: 'Records',    label: 'Support desk',
    prefixes: ['/api/support'] },

  { key: 'companies',  group: 'Companies & people', label: 'Companies',
    prefixes: ['/api/companies'] },
  { key: 'users',      group: 'Companies & people', label: 'Users (members)',
    prefixes: ['/api/users'] },
  { key: 'roles',      group: 'Companies & people', label: 'Roles & permissions',
    prefixes: ['/api/roles'] },
  { key: 'teams',      group: 'Companies & people', label: 'Teams & Team Performance',
    prefixes: ['/api/teams', '/api/quotas', '/api/daily-performance'] },

  { key: 'forms',      group: 'Setup',      label: 'Forms, clients & plans, dispositions',
    prefixes: ['/api/forms', '/api/sale-configs', '/api/disposition-configs', '/api/vehicles'] },
  { key: 'uploads',    group: 'Setup',      label: 'Bulk upload',
    prefixes: ['/api/uploads', '/api/sale-uploads'] },
  { key: 'rules',      group: 'Setup',      label: 'Business rules',
    prefixes: ['/api/business-config'] },
  { key: 'features',   group: 'Setup',      label: 'Feature flags',
    prefixes: ['/api/feature-flags'] },

  { key: 'knowledge',  group: 'Content',    label: 'FAQs & scripts',
    prefixes: ['/api/faqs', '/api/scripts'] },
  { key: 'training',   group: 'Content',    label: 'Training & quizzes',
    prefixes: ['/api/training', '/api/quiz'] },
  { key: 'engagement', group: 'Content',    label: 'Announcements, marquee, SPIFF, calendar',
    prefixes: ['/api/announcements', '/api/marquee', '/api/spiff', '/api/events'] },
  { key: 'payments',   group: 'Content',    label: 'Payment reminders',
    prefixes: ['/api/payment-reminders'] },
  { key: 'chat',       group: 'Content',    label: 'Chat control',
    prefixes: ['/api/chat/admin'] },
];

const KINDS = ['change', 'delete'];
const ALL_KEYS = AREAS.flatMap(a => KINDS.map(k => `${a.key}.${k}`));
const KEY_SET = new Set(ALL_KEYS);

// Inside a grantable area, and still never granted.
const NEVER = [
  /\/impersonate(\/|$)/i,            // signing in AS somebody is a superadmin act
  /\/card-confirmation(\/|$)/i,      // card data
  /^\/api\/support\/policies\/[^/]+\/card(\/|$)/i,
  /^\/api\/users\/tool-access(\/|$)/i,
  /^\/api\/users\/apply-overrides(\/|$)/i,
  /^\/api\/users\/[^/]+\/(overrides|feature-overrides)(\/|$)/i,   // handing out permissions
];

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// A delete is not always the DELETE method (bulk-delete, /remove ...).
const DELETE_WORD = /(^|[/_-])(delete|remove|purge|destroy)([/_-]|$)/i;

const underPrefix = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

// Which grant does this request need?  null = none exists (cannot be granted).
function matchWrite(method, path) {
  const m = String(method || '').toUpperCase();
  const p = String(path || '').split('?')[0].replace(/\/+$/, '') || '/';
  if (!WRITE_METHODS.has(m)) return null;
  if (NEVER.some(rx => rx.test(p))) return null;
  // longest prefix wins, so /api/chat/admin is not swallowed by a shorter one
  let best = null;
  for (const a of AREAS) {
    for (const pre of a.prefixes) {
      if (underPrefix(p, pre) && (!best || pre.length > best.pre.length)) best = { area: a.key, pre };
    }
  }
  if (!best) return null;
  const kind = (m === 'DELETE' || DELETE_WORD.test(p)) ? 'delete' : 'change';
  return { area: best.area, kind, key: `${best.area}.${kind}` };
}

// Keep only keys this build knows, deduped. Anything else in = nothing out.
function sanitizeWrites(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter(k => typeof k === 'string' && KEY_SET.has(k)))];
}

// The catalog the screen draws its tick boxes from.
const catalog = () => AREAS.map(a => ({ key: a.key, group: a.group, label: a.label }));

module.exports = { AREAS, KINDS, ALL_KEYS, matchWrite, sanitizeWrites, catalog };
