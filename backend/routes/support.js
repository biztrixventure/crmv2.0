// ============================================================================
// /api/support -- customer retention (migs 355-357).
//
// A SUPPORT AGENT works for named clients. They call that client's customers
// (the cancelled ones and the still-active ones), log every call, schedule
// follow-ups, and mark the customer Saved or Not Saved. They can also TAG a
// closer on a policy, which puts it in that closer's Support Requests.
//
// THE SUPPORT DESK NEVER CHANGES A SALE. There was a compliance approval step
// that reinstated the sale (mig 356); the operator removed it (mig 357). Saved
// is a fact about the retention case and shows in the support reports only --
// the sale's own status is changed the normal way, by whoever does that.
//
// Who may do what, decided here and nowhere else:
//   support_agent      -> policies of THEIR clients (support_agent_clients),
//                         their own cases, calls, tags and stats. No row in
//                         support_agent_clients = they see nothing.
//   compliance_manager -> reads every client and the reports; may set which
//                         clients an agent works.
//   superadmin         -> everything above, and may also work a case.
//   readonly_admin     -> reads the reports (writes are refused by
//                         readonlyGuard at the mount).
//   a tagged closer    -> ONLY /support/tags/mine and /support/tags/:id/done,
//                         and only the tags that name them.
// The role LEVEL is the grant. There is no permission key to forget to seed.
// ============================================================================
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { escapeOrValue, safeUuid } = require('../utils/searchSanitize');
const { excludePostDate } = require('../utils/postDate');
const { etDateToUtcStart, etDateToUtcEnd, todayEt } = require('../utils/etUtils');
const workLog = require('../utils/supportWorkLog');
const notifications = require('../utils/notificationService');
const logger = require('../utils/logger');
const { getConfig, setConfig } = require('../utils/businessConfig');
const { isDesignated } = require('../utils/moduleAccess');
const fm = require('../utils/firstMonthly');
const sr = require('../utils/supportReports');
const cardConfirm = require('../utils/cardConfirm');

const router = express.Router();

// What a call can end as. The key is stored; the label is what people read;
// `tone` is the row colour in the support lists (support.css .sx-tone-*).
const OUTCOMES = [
  { key: 'agreed',        label: 'Agreed to Stay',      tone: 'green' },
  { key: 'callback',      label: 'Callback Requested',  tone: 'blue' },
  { key: 'spoke',         label: 'Spoke - Undecided',   tone: 'yellow' },
  { key: 'payment_issue', label: 'Payment Issue',       tone: 'orange' },
  { key: 'no_answer',     label: 'No Answer',           tone: 'grey' },
  { key: 'voicemail',     label: 'Left Voicemail',      tone: 'purple' },
  { key: 'refused',       label: 'Refused / Wants Out', tone: 'red' },
  { key: 'wrong_number',  label: 'Wrong Number',        tone: 'brown' },
  { key: 'other',         label: 'Other',               tone: 'none' },
];
// What the agent DID about the inquiry (the "Action Taken" column of the
// Support and Retention sheet, mig 359). Optional on a call.
const ACTIONS = [
  { key: 'saved',     label: 'Saved' },
  { key: 'escalated', label: 'Escalated' },
  { key: 'guided',    label: 'Guided' },
];
const ACTION_LABEL = Object.fromEntries(ACTIONS.map(a => [a.key, a.label]));
const OUTCOME_KEYS = new Set(OUTCOMES.map(o => o.key));
const OUTCOME_LABEL = Object.fromEntries(OUTCOMES.map(o => [o.key, o.label]));

// ── colours ─────────────────────────────────────────────────────────────────
// The support lists are colour-coded and a superadmin picks the colours
// (Support Reports -> Colours). Stored whole in business_config
// 'support.colors' (global); anything missing or malformed falls back to the
// default below, so a half-saved or hand-edited value can never blank a list.
// An outcome may be '' (no colour); a status always has one.
const DEFAULT_COLORS = {
  status: { saved: '#22c55e', open: '#38bdf8', lost: '#e23636' },
  outcomes: {
    agreed: '#8fe6d3', callback: '#b9c2ff', spoke: '#ffe75e', payment_issue: '#ffb561',
    no_answer: '#cdd3da', voicemail: '#deb0f7', refused: '#ff9c9c', wrong_number: '#d8ae88', other: '',
  },
  // Work Log rows, one per KIND of action (utils/supportWorkLog.js KINDS).
  // Every kind has a key here -- '' = no colour -- so a new kind is settable
  // from the Colours screen the day it is added.
  worklog: {
    ...Object.fromEntries(Object.keys(require('../utils/supportWorkLog').KINDS).map(k => [k, ''])),
    fm_followup: '#ffe75e', follow_up_call: '#ffe75e',      // yellow
    policy_cancel: '#ff8a8a',                               // red
    tag: '#9cc9ff', tag_done: '#9cc9ff',                    // blue
    case_opened: '#ffb561',                                 // orange
    comment: '#ffb3d9', policy_update: '#ffb3d9',           // pink
    case_saved: '#8ee6a8',                                  // green
    case_lost: '#d4a8f7',                                   // purple
    call: '#cdd3da',                                        // grey
  },
};
const HEX = /^#[0-9a-f]{6}$/;
const cleanColors = (raw) => {
  const out = { status: { ...DEFAULT_COLORS.status }, outcomes: { ...DEFAULT_COLORS.outcomes }, worklog: { ...DEFAULT_COLORS.worklog } };
  const pick = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : null);
  for (const k of Object.keys(out.status)) {
    const v = pick(raw?.status?.[k]);
    if (v && HEX.test(v)) out.status[k] = v;
  }
  for (const k of Object.keys(out.outcomes)) {
    const v = pick(raw?.outcomes?.[k]);
    if (v === '' || (v && HEX.test(v))) out.outcomes[k] = v;
  }
  for (const k of Object.keys(out.worklog)) {
    const v = pick(raw?.worklog?.[k]);
    if (v === '' || (v && HEX.test(v))) out.worklog[k] = v;
  }
  return out;
};
const loadColors = async () => cleanColors(await getConfig(null, 'support.colors', null));

// What the tagged closer answers with. A request cannot be closed without one:
// "done" alone told the support agent nothing about what happened.
const TAG_RESULTS = [
  { key: 'sorted',     label: 'Spoke to customer - sorted' },
  { key: 'still_out',  label: 'Spoke to customer - still wants out' },
  { key: 'no_answer',  label: 'Could not reach the customer' },
  { key: 'other',      label: 'Other' },
];
const TAG_RESULT_LABEL = Object.fromEntries(TAG_RESULTS.map(r => [r.key, r.label]));

const CANCELLED = ['cancelled', 'compliance_cancelled'];
// A case that still holds its customer. `saved` stays held so the agent who
// saved them can log a later check-in call without opening a second case.
const LIVE_CASE = ['open', 'saved'];

// Columns the policy screen shows. Named, never '*': a new sales column must be
// a decision to show it to a support agent, not an accident.
const SALE_BASE_COLS = 'id, customer_name, customer_phone, client_name, plan, status, sale_date, cancellation_date, cancellation_reason_key, reference_no, policy_number, car_year, car_make, car_model, monthly_payment, down_payment, company_id';
// monthly_date = the day the monthly payment is taken. It lives in form_data.
const SALE_LIST_COLS = SALE_BASE_COLS + ', monthly_date:form_data->>Monthly_Date';
const SALE_DETAIL_COLS = SALE_BASE_COLS + ', customer_phone_2, customer_email, customer_address, car_miles, car_vin, payment_due_note, closer_id, fronter_id, created_at, updated_at, form_data, compliance_note, closer_disposition, is_resell, customer_uuid, chargeback_date, chargeback_amount, transfer_id';
// The only form_data keys that leave the server.
const FORM_KEYS = ['FirstName', 'LastName', 'Middle', 'Address', 'City', 'State', 'Zip', 'Email', 'PlanDuration', 'Payment_Duration', 'Monthly_Date', 'Condition', 'Age', 'Variant', 'Other_Contact', '2nd_user', 'Miles'];

// Click-to-sort: the screen sends a column KEY, never a column name. Anything
// not listed here falls back to the list's default order.
const POLICY_SORT = {
  customer: ['customer_name'], phone: ['customer_phone'], client: ['client_name'],
  vehicle: ['car_make', 'car_model', 'car_year'], coverage: ['plan'],
  effective: ['sale_date'], cancelled: ['cancellation_date'], monthly: ['monthly_payment'],
  monthly_date: ['form_data->>Monthly_Date'], policy: ['reference_no'], status: ['status'],
};
const CASE_SORT = {
  customer: ['customer_name'], client: ['client_name'], policy: ['reference_no'],
  status: ['status'], outcome: ['last_outcome'], calls: ['call_count'],
  last_call: ['last_call_at'], follow_up: ['next_follow_up_at'], updated: ['updated_at'],
};
const applySort = (q, map, key, dir, fallback) => {
  const cols = map[key];
  if (!cols) return fallback(q);
  const ascending = dir !== 'desc';
  cols.forEach(c => { q = q.order(c, { ascending, nullsFirst: false }); });
  return q.order('id', { ascending: true });      // stable paging on ties
};

// ── who is asking ───────────────────────────────────────────────────────────
async function resolveAccess(req) {
  const role = req.user.role;
  const isAgent    = role === 'support_agent';
  // A support MANAGER (mig 358) is a person, not a role: a superadmin switches
  // it on in User Control Center -> Modules and they get the admin view of the
  // desk while keeping the role and shell they already have.
  const isManager  = await isDesignated(req.user.id, 'support');
  const isReviewer = role === 'superadmin' || role === 'compliance_manager' || isManager;
  const isViewer   = isReviewer || role === 'readonly_admin';
  let clients = null;
  if (isAgent && !isManager) {
    clients = await agentClients(req.user.id);
  } else if (isViewer) {
    // THE ADMIN SEES WHAT THE DESK WORKS, nothing else (2026-12-03): the
    // clients ticked for some active support agent in Agents & Clients. Before,
    // an admin saw every client on every list, so the desk's reports were
    // buried under clients nobody in support touches. No client ticked = the
    // lists are empty, the same rule an agent has.
    clients = await activeClientNames();
  }
  return {
    role, isAgent, isManager, isReviewer, isViewer, clients,
    // A delinquent-report row whose policy number is not in the CRM has no
    // client to scope by; it is shown to the people who upload the reports.
    seesUnmatched: isViewer,
    canColors: role === 'superadmin' || isManager,
    canWork: isAgent || role === 'superadmin',
    allowed: isAgent || isViewer,
  };
}

// One agent's ticked clients. Asked on EVERY request an agent makes, so it is
// held for 30 s; saving an agent's clients clears it (same rule as the admin's
// list below). A failed read is never held: no answer must not become "none".
const _agentClients = new Map();
async function agentClients(userId) {
  const hit = _agentClients.get(userId);
  if (hit && Date.now() - hit.at < 30000) return hit.clients;
  const { data, error } = await supabaseAdmin
    .from('support_agent_clients').select('client_name').eq('user_id', userId);
  const clients = (data || []).map(r => r.client_name);
  if (!error) _agentClients.set(userId, { at: Date.now(), clients });
  return clients;
}

// The clients some active support agent is set to work. Read on every request
// by an admin, so it is held for 30 s; saving an agent's clients clears it.
let _activeClients = { at: 0, names: [] };
async function activeClientNames() {
  if (Date.now() - _activeClients.at < 30000) return _activeClients.names;
  const names = Object.keys(clientAgents(await agentRoster())).sort();
  _activeClients = { at: Date.now(), names };
  return names;
}

const gate = (fn) => asyncHandler(async (req, res) => {
  const access = await resolveAccess(req);
  if (!access.allowed) return res.status(403).json({ error: 'Support desk is not open for your role' });
  return fn(req, res, access);
});

// Narrow a sales query to what this caller may see. An agent with no clients
// gets an impossible filter rather than an unfiltered query.
const scopeSales = (q, access) => {
  if (access.clients === null) return q;
  if (!access.clients.length) return q.eq('id', '00000000-0000-0000-0000-000000000000');
  return q.in('client_name', access.clients);
};
const mayTouchSale = (sale, access) =>
  !!sale && (access.clients === null || access.clients.includes(sale.client_name));

// A person's name barely ever changes and every screen of the desk asks for
// the same few, so a name found is held for 5 minutes. Only names FOUND are
// held: an id with no profile is asked again next time.
const NAME_TTL_MS = 5 * 60 * 1000;
const _names = new Map();
async function namesOf(ids) {
  const uniq = [...new Set((ids || []).filter(Boolean))];
  if (!uniq.length) return {};
  const out = {};
  const now = Date.now();
  const ask = [];
  uniq.forEach(id => {
    const hit = _names.get(id);
    if (hit && now - hit.at < NAME_TTL_MS) out[id] = hit.name; else ask.push(id);
  });
  for (let i = 0; i < ask.length; i += 100) {
    const { data } = await supabaseAdmin
      .from('user_profiles').select('user_id, first_name, last_name').in('user_id', ask.slice(i, i + 100));
    (data || []).forEach(p => {
      const name = [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Unknown';
      out[p.user_id] = name;
      _names.set(p.user_id, { at: now, name });
    });
  }
  if (_names.size > 5000) _names.clear();
  return out;
}

// Latest case per sale id (a live one wins over a closed one).
async function casesForSales(saleIds) {
  const by = {};
  for (let i = 0; i < saleIds.length; i += 100) {
    const { data } = await supabaseAdmin
      .from('retention_cases')
      .select('id, sale_id, agent_id, status, last_outcome, call_count, last_call_at, next_follow_up_at, updated_at')
      .in('sale_id', saleIds.slice(i, i + 100))
      .order('created_at', { ascending: true });
    (data || []).forEach(c => {
      const cur = by[c.sale_id];
      if (!cur || LIVE_CASE.includes(c.status) || !LIVE_CASE.includes(cur.status)) by[c.sale_id] = c;
    });
  }
  return by;
}

// Every ACTIVE support agent and the clients ticked for them (Agents & Clients).
async function agentRoster() {
  const { data: ucr, error } = await supabaseAdmin
    .from('user_company_roles')
    .select('user_id, company_id, is_active, custom_roles!inner(level), companies(name)')
    .eq('custom_roles.level', 'support_agent');
  if (error) throw new Error(error.message);
  const rows = (ucr || []).filter(r => r.is_active);
  const ids = [...new Set(rows.map(r => r.user_id))];
  const [names, clientRows] = await Promise.all([
    namesOf(ids),
    ids.length
      ? supabaseAdmin.from('support_agent_clients').select('user_id, client_name').in('user_id', ids)
      : Promise.resolve({ data: [] }),
  ]);
  const clientsBy = {};
  (clientRows.data || []).forEach(r => { (clientsBy[r.user_id] = clientsBy[r.user_id] || []).push(r.client_name); });
  return ids.map(id => ({
    user_id: id, name: names[id] || 'Unknown',
    company: rows.find(r => r.user_id === id)?.companies?.name || null,
    clients: (clientsBy[id] || []).sort(),
  })).sort((a, b) => a.name.localeCompare(b.name));
}
// { client name: [{ user_id, name }] } -- a client with no agent is not in it.
const clientAgents = (roster) => {
  const by = {};
  roster.forEach(a => a.clients.forEach(c => { (by[c] = by[c] || []).push({ user_id: a.user_id, name: a.name }); }));
  return by;
};

// Everyone who can be tagged: active closers of the closer companies.
async function taggableClosers() {
  const { data, error } = await supabaseAdmin
    .from('user_company_roles')
    .select('user_id, company_id, is_active, custom_roles!inner(level), companies!inner(name, company_type)')
    .eq('custom_roles.level', 'closer').eq('companies.company_type', 'closer').eq('is_active', true);
  if (error) throw new Error(error.message);
  const rows = data || [];
  const names = await namesOf(rows.map(r => r.user_id));
  const seen = new Set();
  return rows
    .filter(r => (seen.has(r.user_id) ? false : (seen.add(r.user_id), true)))
    .map(r => ({ user_id: r.user_id, name: names[r.user_id] || 'Unknown', company_id: r.company_id, company: r.companies?.name || null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// The reasons a policy can be cancelled for: the same catalog compliance picks
// from (business_config 'cancellation_reasons'), enabled entries only.
async function cancelReasons() {
  const raw = await getConfig(null, 'cancellation_reasons', []);
  return (Array.isArray(raw) ? raw : []).filter(r => r && r.key && r.enabled !== false)
    .map(r => ({ key: r.key, label: r.label || r.key }));
}
// A line written on a policy without logging a retention call (mig 365).
const NOTE_KINDS = [
  { key: 'comment',       label: 'Comment' },
  { key: 'policy_update', label: 'Policy update call' },
  // A call the AGENT made to the customer to follow up (mig 366). Counted per
  // policy on the First Monthly list.
  { key: 'follow_up_call', label: 'Follow-up call' },
];
const NOTE_LABEL = Object.fromEntries(NOTE_KINDS.map(k => [k.key, k.label]));

// ── GET /support/my-access -- may I open the admin view? ────────────────────
// NOT behind gate(): every shell asks this to decide whether to show Support
// Reports, and for most people the answer is simply no. The token cannot
// carry it -- it is a per-person switch (mig 358).
router.get('/my-access', asyncHandler(async (req, res) => {
  res.json({ manager: await isDesignated(req.user.id, 'support') });
}));

// ── GET /support/me ─────────────────────────────────────────────────────────
router.get('/me', gate(async (req, res, access) => {
  res.json({
    role: access.role,
    clients: access.clients,                // null = all clients
    can_work: access.canWork,
    can_assign: access.isReviewer,
    can_report: access.isViewer,
    can_colors: access.canColors,
    can_upload: access.isReviewer,          // the client's payment reports (mig 361)
    manager: access.isManager,
    outcomes: OUTCOMES,
    actions: ACTIONS,
    can_cancel: access.canWork,             // active -> cancelled, like compliance
    can_setup: access.canColors,            // how many first-monthly follow-ups
    cancel_reasons: await cancelReasons(),
    note_kinds: NOTE_KINDS,
    first_monthly: {
      follow_ups: await fm.loadFollowUps(), results: fm.FU_RESULTS, statuses: fm.FINAL_STATUSES,
      default_days: fm.DEFAULT_DAYS, max_follow_ups: fm.MAX_FOLLOW_UPS,
    },
    colors: await loadColors(),
    default_colors: DEFAULT_COLORS,
    // The Work Log's kinds of action, for the Colours screen.
    work_log_kinds: Object.entries(workLog.KINDS).map(([key, k]) => ({ key, label: k.label, area: k.area })),
  });
}));

// ── PUT /support/colors -- superadmin sets the list colours ─────────────────
// { reset: true } goes back to the defaults.
router.put('/colors', gate(async (req, res, access) => {
  if (!access.canColors) return res.status(403).json({ error: 'Only a superadmin or a support manager can change the colours' });
  if (req.body?.reset) {
    // businessConfig refuses to DELETE a global key, so a reset writes the
    // defaults back as the value.
    const defaults = cleanColors(null);
    await setConfig('global', 'support.colors', defaults, req.user.id);
    return res.json({ colors: defaults });
  }
  const bad = [];
  const check = (group, allowEmpty) => Object.entries(req.body?.[group] || {}).forEach(([k, v]) => {
    if (!(k in DEFAULT_COLORS[group])) return;
    const x = String(v ?? '').trim().toLowerCase();
    if (!(HEX.test(x) || (allowEmpty && x === ''))) bad.push(k);
  });
  check('status', false); check('outcomes', true); check('worklog', true);
  if (bad.length) return res.status(400).json({ error: `Not a colour: ${bad.join(', ')}` });
  const colors = cleanColors(req.body);
  await setConfig('global', 'support.colors', colors, req.user.id);
  res.json({ colors });
}));

// ── GET /support/clients -- every client name on a sale ─────────────────────
router.get('/clients', gate(async (req, res, access) => {
  if (!access.isViewer) return res.json({ clients: access.clients || [] });
  const { data, error } = await supabaseAdmin.from('app_sale_client_names').select('client_name');
  if (error) return res.status(500).json({ error: error.message });
  res.json({ clients: [...new Set((data || []).map(r => r.client_name).filter(Boolean))].sort() });
}));

// ── GET /support/closers -- who can be tagged ───────────────────────────────
router.get('/closers', gate(async (req, res) => {
  res.json({ closers: (await taggableClosers()).map(({ user_id, name, company }) => ({ user_id, name, company })) });
}));

// ── header filters on the policy lists ──────────────────────────────────────
// The Cancelled / Active lists are PAGED, so a header filter cannot be done in
// the browser (it would filter the 50 rows on screen). The screen sends
// f = {"<column key>": "<value>" | ["<value>", ...] | {from, to}} and asks /policies/facets for the values a
// column holds. One builder (policyQuery) feeds both, so the list offered and
// the rows returned can never disagree. A key is a column KEY, never a column
// name; an unknown key is ignored.
const NONE = '__none';                                  // "this column is blank"
const orQuote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const likeExact = (v) => String(v).replace(/[\\%_]/g, (m) => `\\${m}`);
// col = the one column the filter reads. text: a blank is NULL or ''.
// fold: compared without case (car makes are typed "Ford" and "FORD").
const POLICY_FILTER = {
  customer: { col: 'customer_name', text: true },
  phone: { col: 'customer_phone', text: true },
  client: { col: 'client_name', text: true },
  vehicle: { col: 'car_make', text: true, fold: true },   // by make
  coverage: { col: 'plan', text: true },
  effective: { col: 'sale_date', date: true },
  cancelled: { col: 'cancellation_date', date: true },
  monthly: { col: 'monthly_payment' },
  monthly_date: { col: 'form_data->>Monthly_Date', alias: 'fv', text: true, date: true },
  // The three below are not one column.
  policy: { select: 'policy_number, reference_no', value: (r) => r.policy_number || r.reference_no },
  status: { select: 'status', value: (r) => (r.status === 'closed_won' ? 'active' : 'cancelled') },
  retention: { select: 'id' },                          // from the customer's retention case
};
const FACET_MAX = 400;                                  // values listed for one column
const RETENTION_MAX = 300;                              // sale ids one retention filter may carry
const FILTER_VALUES_MAX = 100;                          // values ticked in one column
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const readFilters = (raw) => {
  let obj = raw;
  if (typeof raw === 'string') { try { obj = JSON.parse(raw); } catch (_) { obj = null; } }
  const out = {};
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    Object.keys(obj).forEach(k => {
      const v = obj[k];
      const def = POLICY_FILTER[k];
      if (!def) return;
      const one = (x) => ((typeof x === 'string' || typeof x === 'number') && String(x) !== '' ? String(x).slice(0, 300) : null);
      // Three shapes: one value, a list of values (any of them), or -- on a
      // date column -- a range { from, to } of YYYY-MM-DD days, either end open.
      if (Array.isArray(v)) {
        const vals = [...new Set(v.map(one).filter(Boolean))].slice(0, FILTER_VALUES_MAX);
        if (vals.length) out[k] = { in: vals };
      } else if (v && typeof v === 'object') {
        if (!def.date) return;
        const from = ISO_DAY.test(v.from || '') ? v.from : null;
        const to = ISO_DAY.test(v.to || '') ? v.to : null;
        if (from || to) out[k] = { from, to };
      } else if (one(v)) out[k] = { in: [one(v)] };
    });
  }
  return out;
};

// sale id -> the status of its retention case (a live one wins), for the
// clients this caller may see.
async function retentionMap(access) {
  const by = {};
  for (let p = 0; p < 20; p++) {
    const { data, error } = await scopeSales(
      supabaseAdmin.from('retention_cases').select('sale_id, status, created_at'), access)
      .not('sale_id', 'is', null).order('created_at', { ascending: true }).order('id', { ascending: true })
      .range(p * 1000, p * 1000 + 999);
    if (error) throw new Error(error.message);
    (data || []).forEach(c => {
      const cur = by[c.sale_id];
      if (!cur || LIVE_CASE.includes(c.status) || !LIVE_CASE.includes(cur)) by[c.sale_id] = c.status;
    });
    if (!data || data.length < 1000) break;
  }
  return by;
}

// NOT async, and it must stay that way: a supabase query is a thenable, so
// returning one from an async function (or awaiting it) RUNS it and hands back
// the rows instead of the query. caseBy = retentionMap(), read by the caller.
function applyPolicyFilter(q, key, f, caseBy) {
  const def = POLICY_FILTER[key];
  // A date range. The end days are included.
  if (f.from || f.to) {
    let x = q;
    if (f.from) x = x.gte(def.col, f.from);
    if (f.to) x = x.lte(def.col, f.to);
    return x;
  }
  const vals = f.in || [];
  const none = vals.includes(NONE);
  const real = vals.filter(v => v !== NONE);
  if (key === 'status') {
    const a = vals.includes('active'), c = vals.includes('cancelled');
    if (a && c) return q;
    return a ? q.eq('status', 'closed_won') : q.in('status', CANCELLED);
  }
  if (key === 'policy') {
    const blankPol = 'or(policy_number.is.null,policy_number.eq."")';
    const parts = real.map(v => { const x = orQuote(v); return `policy_number.eq.${x},and(${blankPol},reference_no.eq.${x})`; });
    if (none) parts.push(`and(${blankPol},or(reference_no.is.null,reference_no.eq.""))`);
    return q.or(parts.join(','));
  }
  if (key === 'retention') {
    const by = caseBy || {};
    // "Not worked yet" ticked: every sale EXCEPT those whose case is in a
    // status that was not ticked. Otherwise: the sales whose case is ticked.
    const ids = Object.keys(by).filter(id => (none ? !real.includes(by[id]) : real.includes(by[id])));
    if (ids.length > RETENTION_MAX) {
      const e = new Error('Too many customers to filter by retention here. Open the In Progress, Saved or Not Saved tab instead.');
      e.status = 400; throw e;
    }
    if (none) return ids.length ? q.not('id', 'in', `(${ids.join(',')})`) : q;
    return ids.length ? q.in('id', ids) : q.eq('id', '00000000-0000-0000-0000-000000000000');
  }
  if (vals.length === 1) {
    if (none) return def.text ? q.or(`${def.col}.is.null,${def.col}.eq.`) : q.is(def.col, null);
    return def.fold ? q.ilike(def.col, likeExact(real[0])) : q.eq(def.col, real[0]);
  }
  // Several values ticked: any of them.
  const parts = [];
  if (none) { parts.push(`${def.col}.is.null`); if (def.text) parts.push(`${def.col}.eq.`); }
  if (def.fold) real.forEach(v => parts.push(`${def.col}.ilike.${orQuote(likeExact(v))}`));
  else if (real.length) parts.push(`${def.col}.in.(${real.map(orQuote).join(',')})`);
  return q.or(parts.join(','));
}

// The policy list's query, without its order and its page. skip = a filter key
// to leave out (the column whose values are being listed).
async function policyQuery(req, access, select, { count = false, skip = null } = {}) {
  const view   = ['cancelled', 'active', 'all'].includes(req.query.view) ? req.query.view : 'cancelled';
  const search = String(req.query.search || '').trim();
  const client = String(req.query.client || '').trim();

  // Un-charged post-dates are reminders, not policies -- never on this desk.
  let q = excludePostDate(scopeSales(
    supabaseAdmin.from('sales').select(select, count ? { count: 'exact' } : undefined), access));
  if (client) q = q.eq('client_name', client);
  // clients_active=true: only the clients a support agent is set to work. It
  // is ANDed with the caller's own scope, so it can narrow a list, never widen.
  if (req.query.clients_active === 'true') {
    const names = Object.keys(clientAgents(await agentRoster()));
    q = names.length ? q.in('client_name', names) : q.eq('id', '00000000-0000-0000-0000-000000000000');
  }
  if (view === 'cancelled')   q = q.in('status', CANCELLED);
  else if (view === 'active') q = q.eq('status', 'closed_won');
  else                        q = q.in('status', [...CANCELLED, 'closed_won']);

  if (search) {
    const digits = search.replace(/\D/g, '');
    const s = escapeOrValue(search);
    q = (digits.length >= 4 && digits.length === search.replace(/[\s()+.-]/g, '').length)
      ? q.or(`customer_phone.ilike.%${digits}%,customer_phone_2.ilike.%${digits}%`)
      : q.or(`customer_name.ilike.%${s}%,reference_no.ilike.%${s}%,policy_number.ilike.%${s}%,car_vin.ilike.%${s}%`);
  }
  const filters = readFilters(req.query.f);
  const keys = Object.keys(filters).filter(k => k !== skip);
  const caseBy = keys.includes('retention') ? await retentionMap(access) : null;
  keys.forEach(k => { q = applyPolicyFilter(q, k, filters[k], caseBy); });
  return { q, view };
}

// ── GET /support/policies -- the work list ──────────────────────────────────
// view = cancelled | active | all.  search = phone digits, or name / reference
// / policy number / VIN.  sort = a POLICY_SORT key, dir = asc | desc.
// f = header filters (see POLICY_FILTER).
router.get('/policies', gate(async (req, res, access) => {
  const page   = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  let built;
  try { built = await policyQuery(req, access, SALE_LIST_COLS, { count: true }); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const { view } = built;

  const q = applySort(built.q, POLICY_SORT, String(req.query.sort || ''), String(req.query.dir || ''), (x) => (view === 'active'
    ? x.order('sale_date', { ascending: false, nullsFirst: false }).order('id', { ascending: true })
    : x.order('cancellation_date', { ascending: false, nullsFirst: false }).order('sale_date', { ascending: false }).order('id', { ascending: true })));
  const { data, error, count } = await q.range((page - 1) * limit, page * limit - 1);
  if (error) return res.status(500).json({ error: error.message });

  const rows = data || [];
  const caseBy = await casesForSales(rows.map(r => r.id));
  const names = await namesOf(Object.values(caseBy).map(c => c.agent_id));
  res.json({
    total: count || 0, page, limit,
    policies: rows.map(r => {
      const c = caseBy[r.id];
      return { ...r, case: c ? { ...c, agent_name: names[c.agent_id] || null, mine: c.agent_id === req.user.id } : null };
    }),
  });
}));

// ── GET /support/policies/facets?column=<key> -- the values in one column ───
// Same parameters as the list. Counted from the rows the OTHER filters leave,
// so picking in one column never offers a value the rest has already removed.
// Answers { options: [{ key, count }], more } -- the screen words the labels.
router.get('/policies/facets', gate(async (req, res, access) => {
  const column = String(req.query.column || '');
  const def = POLICY_FILTER[column];
  if (!def) return res.status(400).json({ error: 'Unknown column' });
  const select = def.select || (def.alias ? `${def.alias}:${def.col}` : def.col);
  const field = def.alias || def.col;
  let caseBy = null;
  const counts = new Map();
  try {
    if (column === 'retention') caseBy = await retentionMap(access);
    for (let p = 0; p < 30; p++) {
      const { q } = await policyQuery(req, access, select, { skip: column });
      const { data, error } = await q.order('id', { ascending: true }).range(p * 1000, p * 1000 + 999);
      if (error) throw new Error(error.message);
      (data || []).forEach(r => {
        let v = column === 'retention' ? caseBy[r.id] : def.value ? def.value(r) : r[field];
        v = v === null || v === undefined || v === '' ? NONE : String(v);
        if (def.fold && v !== NONE) v = v.toUpperCase();
        counts.set(v, (counts.get(v) || 0) + 1);
      });
      if (!data || data.length < 1000) break;
    }
  } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const all = [...counts.entries()].map(([key, count]) => ({ key, count }))
    .sort((a, b) => (a.key === NONE ? 1 : b.key === NONE ? -1 : a.key.localeCompare(b.key, undefined, { numeric: true, sensitivity: 'base' })));
  // date: the screen offers a from / to range instead of listing every day.
  res.json({ column, date: !!def.date, options: all.slice(0, FACET_MAX), more: all.length > FACET_MAX, total_values: all.length });
}));

// ── GET /support/cases -- retention cases (mine, or everyone's for a viewer) ─
// view = mine (in progress) | followups | saved | lost.  sort = a CASE_SORT key.
router.get('/cases', gate(async (req, res, access) => {
  const view  = String(req.query.view || 'mine');
  const page  = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);

  let q = supabaseAdmin.from('retention_cases')
    .select('id, sale_id, agent_id, client_name, customer_name, reference_no, status, last_outcome, save_reason, lost_reason, saved_at, call_count, last_call_at, next_follow_up_at, created_at, updated_at', { count: 'exact' });
  // An agent's desk is their own cases. The admin view (all=1, viewers only --
  // an agent who is also the support manager asks for it from Support Reports)
  // is every agent's, on the clients the desk works.
  const everyone = access.isViewer && (!access.isAgent || req.query.all === '1');
  if (!everyone) q = q.eq('agent_id', req.user.id);
  else {
    q = scopeSales(q, access);
    if (req.query.agent_id && safeUuid(req.query.agent_id)) q = q.eq('agent_id', req.query.agent_id);
  }

  let fallback;
  if (view === 'followups') {
    q = q.in('status', LIVE_CASE).not('next_follow_up_at', 'is', null);
    fallback = (x) => x.order('next_follow_up_at', { ascending: true }).order('id', { ascending: true });
  } else if (view === 'saved' || view === 'lost') {
    q = q.eq('status', view);
    fallback = (x) => x.order('updated_at', { ascending: false }).order('id', { ascending: true });
  } else {
    q = q.eq('status', 'open');
    fallback = (x) => x.order('updated_at', { ascending: false }).order('id', { ascending: true });
  }
  q = applySort(q, CASE_SORT, String(req.query.sort || ''), String(req.query.dir || ''), fallback);
  const { data, error, count } = await q.range((page - 1) * limit, page * limit - 1);
  if (error) return res.status(500).json({ error: error.message });

  const cases = data || [];
  const saleIds = cases.map(c => c.sale_id).filter(Boolean);
  const saleBy = {};
  for (let i = 0; i < saleIds.length; i += 100) {
    const { data: s } = await supabaseAdmin.from('sales').select(SALE_LIST_COLS).in('id', saleIds.slice(i, i + 100));
    (s || []).forEach(x => { saleBy[x.id] = x; });
  }
  const names = await namesOf(cases.map(c => c.agent_id));
  const chargedBy = await chargedMap(saleIds);       // "payment charged by support" (mig 373)
  res.json({
    total: count || 0, page, limit,
    cases: cases.map(c => ({ ...c, agent_name: names[c.agent_id] || null, sale: saleBy[c.sale_id] || null, payment_charged: chargedOut(chargedBy[c.sale_id]) })),
  });
}));

// ── GET /support/policies/:saleId -- everything on one policy ───────────────
router.get('/policies/:saleId', gate(async (req, res, access) => {
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  // THREE TRIPS TO THE DATABASE, NOT SEVEN (2026-12-22). Everything that is
  // keyed on the sale id is asked for TOGETHER WITH the sale itself; it used to
  // wait for the sale, and then five more reads each waited for the one before.
  // Reading before the scope check is safe: nothing below is sent unless
  // mayTouchSale passes, and a refused policy answers the same 404 as before.
  const saleId = req.params.saleId;
  const [saleRes, casesRes, callsRes, eventsRes, tagsRes, fmRes, delRes, txnRes, fmLogRes, notesRes, crRes, chargedBy] = await Promise.all([
    supabaseAdmin.from('sales').select(SALE_DETAIL_COLS).eq('id', saleId).maybeSingle(),
    supabaseAdmin.from('retention_cases').select('*').eq('sale_id', saleId).order('created_at', { ascending: false }),
    supabaseAdmin.from('retention_calls').select('*').eq('sale_id', saleId).order('called_at', { ascending: false }),
    supabaseAdmin.from('policy_events').select('id, event_type, at, actor_id, note').eq('sale_id', saleId).order('at', { ascending: false }).limit(100),
    supabaseAdmin.from('retention_tags').select('*').eq('sale_id', saleId).order('created_at', { ascending: false }),
    supabaseAdmin.from('first_monthly_steps').select('*').eq('sale_id', saleId),
    supabaseAdmin.from('support_delinquency').select('*').eq('sale_id', saleId).eq('is_current', true).limit(1),
    supabaseAdmin.from('support_payment_txns').select('id, txn_date, amount, approval_status, decline_code, decline_reason, payments_made, payment_type, card_last4, created_at').eq('sale_id', saleId).order('txn_date', { ascending: false }).limit(50),
    // Every write to a step, oldest first (mig 364). Missing table reads as none.
    supabaseAdmin.from('first_monthly_step_log').select('*').eq('sale_id', saleId).order('changed_at', { ascending: true }).limit(200),
    // Comments and policy-update calls (mig 365). Missing table reads as none.
    supabaseAdmin.from('support_notes').select('id, kind, note, agent_id, created_at').eq('sale_id', saleId).order('created_at', { ascending: false }).limit(200),
    supabaseAdmin.from('support_cancel_requests').select(CANCEL_REQ_COLS).eq('sale_id', saleId).order('requested_at', { ascending: false }).limit(1),
    chargedMap([saleId]),
  ]);
  const sale = saleRes.data;
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });

  const cases = casesRes.data || [];
  const calls = callsRes.data || [];
  const events = eventsRes.data || [];
  const tags = tagsRes.data || [];
  const fmSteps = fmRes.data || [];       // missing table (backend ahead of 359) reads as none
  const fmLog = fmLogRes.data || [];
  const fmStepLabel = fm.stepLabel;
  const notes = notesRes.data || [];
  const crs = crRes.data || [];

  // Second trip: what needed the sale row (the customer's other policies, the
  // company) and the names of everyone met above.
  const [othersRes, companyRes, names, cancelReqs] = await Promise.all([
    sale.customer_uuid
      ? scopeSales(supabaseAdmin.from('sales').select(SALE_LIST_COLS).eq('customer_uuid', sale.customer_uuid), access)
          .order('sale_date', { ascending: false }).limit(25)
      : supabaseAdmin.from('sales').select(SALE_LIST_COLS).eq('id', sale.id),
    sale.company_id
      ? supabaseAdmin.from('companies').select('name').eq('id', sale.company_id).maybeSingle()
      : Promise.resolve({ data: null }),
    namesOf([
      ...fmLog.map(x => x.changed_by),
      ...notes.map(x => x.agent_id),
      ...fmSteps.map(x => x.agent_id),
      sale.closer_id, sale.fronter_id,
      ...cases.map(c => c.agent_id), ...calls.map(c => c.agent_id), ...events.map(e => e.actor_id),
      ...tags.flatMap(t => [t.tagged_user_id, t.tagged_by]),
    ]),
    crs[0] ? decorateCancelRequests(crs) : Promise.resolve([]),
  ]);
  const cancelReq = cancelReqs[0] || null;

  const fd = sale.form_data || {};
  const form = {};
  FORM_KEYS.forEach(k => { if (fd[k] !== undefined && fd[k] !== null && fd[k] !== '') form[k] = fd[k]; });
  const { form_data: _drop, ...saleOut } = sale;

  const live = cases.find(c => LIVE_CASE.includes(c.status)) || null;
  const decorate = (c) => ({ ...c, agent_name: names[c.agent_id] || null });
  res.json({
    policy: {
      ...saleOut,
      form,
      closer_name: names[sale.closer_id] || null,
      fronter_name: names[sale.fronter_id] || null,
      company_name: companyRes.data?.name || null,
    },
    case: live ? decorate(live) : null,
    cases: cases.map(decorate),
    calls: calls.map(c => ({ ...c, agent_name: names[c.agent_id] || null })),
    tags: tags.map(t => ({ ...t, tagged_name: names[t.tagged_user_id] || null, tagged_by_name: names[t.tagged_by] || null })),
    history: events.map(e => ({ ...e, actor_name: names[e.actor_id] || null })),
    first_monthly: fmSteps.map(x => ({
      ...x, agent_name: names[x.agent_id] || null, result_label: fm.labelOf(x.step, x.result),
      step_label: fmStepLabel(x.step),
    })),
    notes: notes.map(n => ({ ...n, kind_label: NOTE_LABEL[n.kind] || n.kind, agent_name: names[n.agent_id] || null })),
    first_monthly_log: fmLog.map(x => ({
      id: x.id, step: x.step, step_label: fmStepLabel(x.step), changed_at: x.changed_at, note: x.note,
      old_result: x.old_result, old_label: x.old_result ? fm.labelOf(x.step, x.old_result) : null,
      new_result: x.new_result, new_label: fm.labelOf(x.step, x.new_result),
      new_source: x.new_source, changed_by_name: names[x.changed_by] || null,
    })),
    other_policies: (othersRes.data || []),
    // From the client's uploaded reports (mig 361). Missing tables read as none.
    delinquent: (delRes.data || [])[0] || null,
    payments: txnRes.data || [],
    // mig 373: the cancellation request waiting for (or decided by) compliance,
    // and the "payment charged by support" mark.
    cancel_request: cancelReq,
    payment_charged: chargedOut(chargedBy[sale.id]),
    // Can THIS caller log a call right now, and if not, why.
    work: {
      can: access.canWork && (!live || live.agent_id === req.user.id),
      // A comment, a policy-update call and a cancellation are not retention
      // work, so they do not need the customer to be this agent's.
      can_note: access.canWork,
      // Asks compliance (mig 373); not while a request is already waiting.
      can_cancel: access.canWork && sale.status === 'closed_won' && cancelReq?.status !== 'pending',
      can_charged: access.canWork,
      can_monthly_date: access.canWork && !CANCELLED.includes(sale.status),
      // The 1st Monthly Status may be set on ANY policy, active or cancelled.
      can_fm_status: access.canWork,
      // "Saved by closer" / "Not saved by closer" on a closer tag (mig 372).
      can_tag_outcome: access.canWork,
      // The closer's card confirmation (mig 367): agents, the support manager,
      // compliance and superadmin. Not readonly_admin.
      can_card: cardConfirm.canView(access.role, { supportManager: access.isManager }),
      // Superadmin only: wipe the retention work on this policy (test entries).
      can_reset: access.role === 'superadmin' && (cases.length > 0 || (tagsRes.data || []).length > 0),
      reason: !access.canWork ? 'view_only' : live && live.agent_id !== req.user.id ? 'other_agent' : null,
      held_by: live && live.agent_id !== req.user.id ? (names[live.agent_id] || 'another agent') : null,
    },
  });
}));

// The closer's card confirmation for this policy (mig 367). Same scope as the
// policy itself; the full number is a separate call and every one is logged.
const cardGate = (fn) => gate(async (req, res, access) => {
  if (!cardConfirm.canView(access.role, { supportManager: access.isManager })) return res.status(403).json({ error: 'Not allowed' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const { data: sale } = await supabaseAdmin.from('sales').select('id, client_name').eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });
  return fn(req, res, sale);
});

router.get('/policies/:saleId/card', cardGate(async (req, res, sale) => {
  res.json({ confirmation: await cardConfirm.summary(sale.id) });
}));

router.post('/policies/:saleId/card/reveal', cardGate(async (req, res, sale) => {
  const out = await cardConfirm.reveal(sale.id, req.user);
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  res.set('Cache-Control', 'no-store');
  res.json({ number: out.number });
}));

// ── POST /support/policies/:saleId/calls -- log one call ────────────────────
// Opens the case on the first call (that is what claims the customer).
router.post('/policies/:saleId/calls', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can log a call' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });

  const outcome = String(req.body?.outcome || '');
  const notes   = String(req.body?.notes || '').trim();
  if (!OUTCOME_KEYS.has(outcome)) return res.status(400).json({ error: 'Pick how the call ended' });
  if (notes.length < 3) return res.status(400).json({ error: 'Write what happened on the call' });
  const action = req.body?.action ? String(req.body.action) : null;
  if (action && !ACTION_LABEL[action]) return res.status(400).json({ error: 'Unknown action' });
  const extra = { cancel_request: req.body?.cancel_request === true, refund_processed: req.body?.refund_processed === true, action };
  let followUp = null;
  if (req.body?.follow_up_at) {
    const d = new Date(req.body.follow_up_at);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Follow-up time is not a valid date' });
    followUp = d.toISOString();
  }

  const { data: sale } = await supabaseAdmin
    .from('sales').select('id, client_name, company_id, customer_name, reference_no, policy_number, status, cancellation_date, cancellation_reason_key')
    .eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });

  let { data: live } = await supabaseAdmin
    .from('retention_cases').select('*').eq('sale_id', sale.id).in('status', LIVE_CASE).maybeSingle();

  if (live && live.agent_id !== req.user.id) {
    return res.status(409).json({ error: 'Another support agent is already working this customer', code: 'OTHER_AGENT' });
  }

  if (!live) {
    const { data: created, error: cErr } = await supabaseAdmin.from('retention_cases').insert({
      sale_id: sale.id, agent_id: req.user.id, client_name: sale.client_name, company_id: sale.company_id,
      customer_name: sale.customer_name, reference_no: sale.policy_number || sale.reference_no,
      status: 'open',
      sale_status_at_open: sale.status,
      cancellation_date_at_open: sale.cancellation_date,
      cancellation_reason_at_open: sale.cancellation_reason_key,
    }).select('*').single();
    // 23505 = the partial unique index: someone opened it between our read and write.
    if (cErr?.code === '23505') return res.status(409).json({ error: 'Another support agent just opened this customer', code: 'OTHER_AGENT' });
    if (cErr) return res.status(500).json({ error: cErr.message });
    live = created;
  }

  const now = new Date().toISOString();
  const { data: call, error: callErr } = await supabaseAdmin.from('retention_calls').insert({
    case_id: live.id, sale_id: sale.id, agent_id: req.user.id,
    outcome, notes, follow_up_at: followUp, called_at: now, ...extra,
  }).select('*').single();
  if (callErr) return res.status(500).json({ error: callErr.message });

  // follow_up_notified_at is cleared with every call: a new follow-up time is a
  // new reminder, and no follow-up means there is nothing left to ring for.
  const { data: updated } = await supabaseAdmin.from('retention_cases').update({
    call_count: (live.call_count || 0) + 1, last_call_at: now, last_outcome: outcome,
    next_follow_up_at: followUp, follow_up_notified_at: null, updated_at: now,
  }).eq('id', live.id).select('*').single();

  res.json({ call, case: updated || live });
}));

// ── POST /support/policies/:saleId/notes -- a comment or a policy-update call ─
// { kind: comment | policy_update | follow_up_call, note }. NOT a retention call: it opens no
// case and claims no customer, so an agent can record "rang to update the
// miles" without that customer landing in In Progress. Never touches the sale.
router.post('/policies/:saleId/notes', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can add a note' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const kind = String(req.body?.kind || 'comment');
  const note = String(req.body?.note || '').trim().slice(0, 4000);
  if (!NOTE_LABEL[kind]) return res.status(400).json({ error: 'Unknown note type' });
  if (note.length < 3) return res.status(400).json({ error: 'Write the note' });
  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number').eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });
  const { data, error } = await supabaseAdmin.from('support_notes').insert({
    sale_id: sale.id, kind, note, agent_id: req.user.id,
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
  }).select('*').single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ note: { ...data, kind_label: NOTE_LABEL[kind] } });
}));

// ── POST /support/policies/:saleId/cancel -- an ACTIVE policy is cancelled ──
// { cancellation_date: YYYY-MM-DD, cancellation_reason_key, note }.
// This is the ONE place the support desk changes a sale. It does not write the
// sale itself: it calls compliance's own update (complianceUpdateSale in
// routes/sales.js), so the status, the cancellation date and reason, the audit
// entry, the policy timeline and the managers' notification are exactly what a
// compliance cancellation produces. Narrower than compliance's door on
// purpose: only closed_won -> cancelled, only the agent's own clients, and no
// payout fields. Putting a policy back to active stays with compliance.
// ── POST /support/policies/:saleId/reset-work { reason } ────────────────────
// SUPERADMIN ONLY. Puts a policy back to "not worked yet": its retention cases
// (their calls go with them, ON DELETE CASCADE) and its closer tags are
// DELETED, so any agent can pick the customer up again. Built for test entries
// made while the desk was being set up. Never touches the sale, the
// first-monthly steps or the notes; one comment line records who did it and why.
router.post('/policies/:saleId/reset-work', gate(async (req, res, access) => {
  if (access.role !== 'superadmin') return res.status(403).json({ error: 'Only a superadmin can reset the support work on a policy' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (reason.length < 3) return res.status(400).json({ error: 'Say why this work is being removed' });
  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number').eq('id', req.params.saleId).maybeSingle();
  if (!sale) return res.status(404).json({ error: 'Policy not found' });
  const [{ data: cases }, { data: calls }, { data: tags }] = await Promise.all([
    supabaseAdmin.from('retention_cases').select('id').eq('sale_id', sale.id),
    supabaseAdmin.from('retention_calls').select('id').eq('sale_id', sale.id),
    supabaseAdmin.from('retention_tags').select('id').eq('sale_id', sale.id),
  ]);
  const n = { cases: (cases || []).length, calls: (calls || []).length, tags: (tags || []).length };
  if (!n.cases && !n.tags && !n.calls) return res.status(409).json({ error: 'There is no support work on this policy to remove' });
  // Children first, the case last: a failure part-way leaves the case (and the
  // button) in place to run again.
  for (const t of ['retention_tags', 'retention_calls', 'retention_cases']) {
    const { error } = await supabaseAdmin.from(t).delete().eq('sale_id', sale.id);
    if (error) return res.status(500).json({ error: error.message });
  }
  const { error: noteErr } = await supabaseAdmin.from('support_notes').insert({
    sale_id: sale.id, kind: 'comment', agent_id: req.user.id,
    note: `Support work removed by admin (${n.cases} case, ${n.calls} call, ${n.tags} closer tag). Reason: ${reason}`,
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
  });
  if (noteErr) logger.warn('SUPPORT', `reset-work: history line not written for ${sale.id}: ${noteErr.message}`);
  logger.info('SUPPORT', `policy ${sale.id} support work reset by ${req.user.id}: ${n.cases} cases, ${n.calls} calls, ${n.tags} tags. ${reason}`);
  res.json({ removed: n });
}));

// SINCE mig 373 THIS NO LONGER CANCELS ANYTHING. It files a request in
// support_cancel_requests; compliance approves or rejects it
// (POST /support/cancel-requests/:id/decide). On approval compliance's own
// update runs IN THE REVIEWER'S NAME, so the sale's history and timeline name
// the compliance person, not the agent. The path is unchanged so a browser tab
// on the previous build files a request too instead of cancelling.
const CANCEL_REQ_COLS = 'id, sale_id, client_name, customer_name, reference_no, cancellation_date, cancellation_reason_key, note, status, requested_by, requested_at, decided_by, decided_at, decision_note';
const mayDecideCancel = (access) => access.role === 'superadmin' || access.role === 'compliance_manager';
async function decorateCancelRequests(rows) {
  const [names, reasons] = await Promise.all([
    namesOf(rows.flatMap(r => [r.requested_by, r.decided_by])), cancelReasons(),
  ]);
  const label = Object.fromEntries(reasons.map(r => [r.key, r.label]));
  return rows.map(r => ({
    ...r,
    reason_label: label[r.cancellation_reason_key] || r.cancellation_reason_key,
    requested_by_name: names[r.requested_by] || null,
    decided_by_name: names[r.decided_by] || null,
  }));
}
// A line in the policy History. Never fails the request it describes.
async function cancelRequestNote(sale, userId, note) {
  const { error } = await supabaseAdmin.from('support_notes').insert({
    sale_id: sale.id, kind: 'comment', agent_id: userId, note: note.slice(0, 2000),
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
  });
  if (error) logger.warn('SUPPORT', `cancel-request history line not written for ${sale.id}: ${error.message}`);
}

router.post('/policies/:saleId/cancel', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can ask for a policy to be cancelled here' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const date = String(req.body?.cancellation_date || '').trim();
  const reasonKey = String(req.body?.cancellation_reason_key || '').trim();
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick the cancellation date' });
  if (date > todayEt()) return res.status(400).json({ error: 'The cancellation date cannot be in the future' });
  const reason = (await cancelReasons()).find(r => r.key === reasonKey);
  if (!reason) return res.status(400).json({ error: 'Pick the cancellation reason' });

  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number, status, sale_date').eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });
  if (sale.status !== 'closed_won') return res.status(409).json({ error: 'Only an active policy can be cancelled here', code: 'NOT_ACTIVE' });
  if (sale.sale_date && date < String(sale.sale_date).slice(0, 10)) {
    return res.status(400).json({ error: 'The cancellation date cannot be before the policy date' });
  }

  const { data: row, error } = await supabaseAdmin.from('support_cancel_requests').insert({
    sale_id: sale.id, client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
    cancellation_date: date, cancellation_reason_key: reasonKey, note: note || null,
    requested_by: req.user.id,
  }).select(CANCEL_REQ_COLS).single();
  if (error) {
    // uq_support_cancel_pending: one request waiting per policy.
    if (error.code === '23505') return res.status(409).json({ error: 'A cancellation request for this policy is already waiting for compliance', code: 'ALREADY_REQUESTED' });
    return res.status(500).json({ error: error.message });
  }
  await cancelRequestNote(sale, req.user.id,
    `Cancellation requested (${date}, ${reason.label}). Waiting for compliance.${note ? ` ${note}` : ''}`);
  try {
    const me = (await namesOf([req.user.id]))[req.user.id] || 'A support agent';
    const ids = (await notifications.complianceIds()).filter(id => id !== req.user.id);
    if (ids.length) {
      await notifications.notifyUsers(ids, {
        companyId: req.user.company_id, type: 'support_cancel_request',
        title: 'Support asks to cancel a policy',
        message: `${me} asks to cancel ${sale.customer_name || 'a customer'} (${reason.label}). Approve or reject it in the Review Queue.`.slice(0, 400),
        data: { request_id: row.id, sale_id: sale.id },
      });
    }
  } catch (e) { logger.warn('SUPPORT', `cancel-request notify failed: ${e.message}`); }
  logger.info('SUPPORT', `cancel request ${row.id} for policy ${sale.id} (${date}, ${reasonKey}) by ${req.user.id}`);
  // `policy` keeps the old shape (status unchanged) for a tab on the previous build.
  res.json({ requested: true, request: row, policy: { id: sale.id, status: sale.status } });
}));

// ── GET /support/cancel-requests -- what support asked compliance to cancel ──
// status = pending (default) | approved | rejected | all. Client-scoped like
// every other list. `counts` feeds the compliance KPI tiles.
router.get('/cancel-requests', gate(async (req, res, access) => {
  const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const scoped = (q) => {
    if (access.clients === null) return q;
    if (!access.clients.length) return q.eq('id', '00000000-0000-0000-0000-000000000000');
    return q.in('client_name', access.clients);
  };
  let q = scoped(supabaseAdmin.from('support_cancel_requests').select(CANCEL_REQ_COLS))
    .order('requested_at', { ascending: false }).limit(300);
  if (status !== 'all') q = q.eq('status', status);
  const head = (st) => scoped(supabaseAdmin.from('support_cancel_requests').select('id', { count: 'exact', head: true })).eq('status', st);
  const [{ data, error }, p, a, r] = await Promise.all([q, head('pending'), head('approved'), head('rejected')]);
  if (error) return res.status(500).json({ error: error.message });
  const rows = data || [];
  const saleBy = {};
  const saleIds = [...new Set(rows.map(x => x.sale_id).filter(Boolean))];
  for (let i = 0; i < saleIds.length; i += 100) {
    const { data: ss } = await supabaseAdmin.from('sales')
      .select('id, status, sale_date, customer_phone, plan, monthly_payment').in('id', saleIds.slice(i, i + 100));
    (ss || []).forEach(x => { saleBy[x.id] = x; });
  }
  res.json({
    status, can_decide: mayDecideCancel(access),
    counts: { pending: p.count || 0, approved: a.count || 0, rejected: r.count || 0 },
    requests: (await decorateCancelRequests(rows)).map(x => ({ ...x, sale: saleBy[x.sale_id] || null })),
  });
}));

// ── POST /support/cancel-requests/:id/decide { decision, note } ─────────────
// decision = approve | reject. Compliance and superadmin only. Approve runs
// compliance's own update AS THE REVIEWER; reject needs a note for the agent.
router.post('/cancel-requests/:id/decide', gate(async (req, res, access) => {
  if (!mayDecideCancel(access)) return res.status(403).json({ error: 'Only compliance can decide a cancellation request' });
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Request not found' });
  const decision = String(req.body?.decision || '');
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Pick approve or reject' });
  if (decision === 'reject' && note.length < 3) return res.status(400).json({ error: 'Write why the request is rejected' });

  const { data: reqRow } = await supabaseAdmin.from('support_cancel_requests').select(CANCEL_REQ_COLS).eq('id', req.params.id).maybeSingle();
  if (!reqRow) return res.status(404).json({ error: 'Request not found' });
  if (reqRow.status !== 'pending') return res.status(409).json({ error: 'This request has already been decided', code: 'ALREADY_DECIDED' });
  const { data: sale } = reqRow.sale_id
    ? await supabaseAdmin.from('sales').select('id, client_name, customer_name, reference_no, policy_number, status').eq('id', reqRow.sale_id).maybeSingle()
    : { data: null };
  if (decision === 'approve') {
    if (!sale) return res.status(409).json({ error: 'The policy no longer exists. Reject the request.', code: 'NO_SALE' });
    if (sale.status !== 'closed_won') return res.status(409).json({ error: 'The policy is no longer active. Reject the request.', code: 'NOT_ACTIVE' });
  }

  // Claim first, so two reviewers cannot both act on one request.
  const now = new Date().toISOString();
  const next = decision === 'approve' ? 'approved' : 'rejected';
  const { data: claimed, error: claimErr } = await supabaseAdmin.from('support_cancel_requests')
    .update({ status: next, decided_by: req.user.id, decided_at: now, decision_note: note || null })
    .eq('id', reqRow.id).eq('status', 'pending').select(CANCEL_REQ_COLS);
  if (claimErr) return res.status(500).json({ error: claimErr.message });
  if (!claimed || !claimed.length) return res.status(409).json({ error: 'This request has already been decided', code: 'ALREADY_DECIDED' });

  const agentName = (await namesOf([reqRow.requested_by]))[reqRow.requested_by] || 'support';
  if (decision === 'approve') {
    const out = await require('./sales').complianceUpdateSale({
      id: sale.id, userId: req.user.id, historyRole: access.role, editorLabel: 'Compliance',
      body: {
        status: 'cancelled', cancellation_date: reqRow.cancellation_date, cancellation_reason_key: reqRow.cancellation_reason_key,
        reason: `Requested by support (${agentName})${reqRow.note ? `: ${reqRow.note}` : ''}${note ? ` | Compliance: ${note}` : ''}`,
      },
    });
    if (out.code !== 200) {
      // The sale was not changed: the request goes back to waiting.
      await supabaseAdmin.from('support_cancel_requests')
        .update({ status: 'pending', decided_by: null, decided_at: null, decision_note: null }).eq('id', reqRow.id);
      return res.status(out.code).json(out.json);
    }
  }
  if (sale) {
    await cancelRequestNote(sale, req.user.id,
      `Cancellation request ${next} by compliance.${note ? ` ${note}` : ''}`);
  }
  try {
    if (reqRow.requested_by !== req.user.id) {
      const me = (await namesOf([req.user.id]))[req.user.id] || 'Compliance';
      await notifications.notifyUsers([reqRow.requested_by], {
        companyId: req.user.company_id, type: 'support_cancel_decided',
        title: decision === 'approve' ? 'Cancellation approved' : 'Cancellation rejected',
        message: `${me} ${next} your request to cancel ${reqRow.customer_name || 'a customer'}${note ? `: ${note}` : '.'}`.slice(0, 400),
        data: { request_id: reqRow.id, sale_id: reqRow.sale_id },
      });
    }
  } catch (e) { logger.warn('SUPPORT', `cancel-decision notify failed: ${e.message}`); }
  logger.info('SUPPORT', `cancel request ${reqRow.id} ${next} by ${req.user.id}`);
  res.json({ request: (await decorateCancelRequests(claimed))[0] });
}));

// ── "Payment charged by support" (mig 373) ──────────────────────────────────
// One mark per policy, ticked by the agent who charged the customer's payment.
// POST /support/first-monthly/:saleId/charged { charged: true|false }.
// Unticking keeps the row (charged=false). Never touches the sale.
async function chargedMap(saleIds) {
  const out = {};
  const ids = [...new Set((saleIds || []).filter(Boolean))];
  // The chunks are read side by side: one after another, a long list waited
  // on a round trip per 200 policies.
  const chunks = [];
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
  const got = await Promise.all(chunks.map(c => supabaseAdmin.from('support_payment_charged')
    .select('sale_id, updated_by, updated_at').eq('charged', true).in('sale_id', c)));
  if (got.some(g => g.error)) return {};      // backend ahead of 373: nobody is marked
  got.forEach(g => (g.data || []).forEach(x => { out[x.sale_id] = x; }));
  const names = await namesOf(Object.values(out).map(x => x.updated_by));
  Object.values(out).forEach(x => { x.by_name = names[x.updated_by] || null; });
  return out;
}
const chargedOut = (c) => (c ? { by: c.updated_by, by_name: c.by_name || null, at: c.updated_at } : null);

router.post('/first-monthly/:saleId/charged', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can mark a payment as charged' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  if (typeof req.body?.charged !== 'boolean') return res.status(400).json({ error: 'Say whether the payment was charged' });
  const charged = req.body.charged;
  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number').eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });
  const { data: before } = await supabaseAdmin.from('support_payment_charged').select('charged').eq('sale_id', sale.id).maybeSingle();
  if (!!before?.charged === charged) return res.json({ charged, unchanged: true });
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from('support_payment_charged').upsert({
    sale_id: sale.id, charged, client_name: sale.client_name, updated_by: req.user.id, updated_at: now,
  }, { onConflict: 'sale_id' });
  if (error) return res.status(500).json({ error: error.message });
  await cancelRequestNote(sale, req.user.id,
    charged ? 'Payment charged by support.' : 'Payment charged by support: mark removed.');
  const me = (await namesOf([req.user.id]))[req.user.id] || null;
  res.json({ charged, payment_charged: charged ? { by: req.user.id, by_name: me, at: now } : null });
}));

// ── POST /support/policies/:saleId/monthly-date -- move the first monthly ───
// { monthly_date: YYYY-MM-DD, note }. The second place the desk changes a sale,
// and like the cancel it does not write the sale itself: it calls
// setSaleMonthlyDate in routes/sales.js, which writes the one field the sale
// form edits (form_data.Monthly_Date). So the new date is what compliance, the
// closer and every report read from then on. Three things follow it here:
//   - the snapshot each logged first-monthly step carries (monthly_date);
//   - a "policy update" line in the policy History saying what it was before;
//   - nothing else: what is due is recomputed from the sale's date on every
//     read (utils/firstMonthly.js stepStates), so the follow-up windows move
//     by themselves, and what was already logged stays logged.
const realDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
router.post('/policies/:saleId/monthly-date', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can change the first monthly date' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const date = String(req.body?.monthly_date || '').trim();
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  if (!realDay(date)) return res.status(400).json({ error: 'Pick the new first monthly date' });

  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number, status, sale_date, monthly_date:form_data->>Monthly_Date')
    .eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });
  if (CANCELLED.includes(sale.status)) return res.status(409).json({ error: 'This policy is cancelled, so its first monthly date cannot be changed', code: 'CANCELLED' });
  const saleDay = sale.sale_date ? String(sale.sale_date).slice(0, 10) : '';
  if (saleDay && date < saleDay) return res.status(400).json({ error: 'The first monthly date cannot be before the policy date' });
  if (saleDay && date > fm.addDays(saleDay, 366)) return res.status(400).json({ error: 'The first monthly date cannot be more than a year after the policy date' });
  if (date === sale.monthly_date) return res.status(400).json({ error: 'That is already the first monthly date' });

  const out = await require('./sales').setSaleMonthlyDate({
    id: sale.id, monthlyDate: date, userId: req.user.id, historyRole: access.role,
    note: note ? `Support: ${note}` : 'Changed by the support desk',
  });
  if (out.code !== 200) return res.status(out.code).json(out.json);

  // The steps already logged carry a copy of the date; keep the copy true.
  const { error: stepErr } = await supabaseAdmin.from('first_monthly_steps').update({ monthly_date: date }).eq('sale_id', sale.id);
  if (stepErr) logger.warn('SUPPORT', `monthly-date: step copies not updated for ${sale.id}: ${stepErr.message}`);
  // What it was before, in the policy History. A failure here must not undo the change.
  const was = sale.monthly_date || 'not set';
  const { error: noteErr } = await supabaseAdmin.from('support_notes').insert({
    sale_id: sale.id, kind: 'policy_update', agent_id: req.user.id,
    note: `1st monthly date changed from ${was} to ${date}.${note ? ` ${note}` : ''}`,
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
  });
  if (noteErr) logger.warn('SUPPORT', `monthly-date: history line not written for ${sale.id}: ${noteErr.message}`);
  logger.info('SUPPORT', `policy ${sale.id} first monthly date ${was} -> ${date} by ${req.user.id}`);
  res.json({ policy: { id: sale.id, monthly_date: date, previous: sale.monthly_date || null } });
}));

// ── POST /support/cases/:id/status -- saved | lost | open ───────────────────
// Saved and Not Saved are where a case ends. Neither touches the sale.
router.post('/cases/:id/status', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can change a case' });
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Case not found' });
  const { data: c } = await supabaseAdmin.from('retention_cases').select('*').eq('id', req.params.id).maybeSingle();
  if (!c || (access.isAgent && c.agent_id !== req.user.id)) return res.status(404).json({ error: 'Case not found' });

  const status = String(req.body?.status || '');
  const reason = String(req.body?.reason || '').trim();
  const now = new Date().toISOString();

  let patch;
  if (status === 'saved') {
    if (c.status !== 'open') return res.status(409).json({ error: 'Only a case in progress can be marked saved' });
    if (!c.call_count) return res.status(400).json({ error: 'Log at least one call before marking the customer saved' });
    if (reason.length < 10) return res.status(400).json({ error: 'Write a note: what the customer agreed to' });
    patch = { status: 'saved', save_reason: reason, saved_at: now, lost_reason: null, next_follow_up_at: null };
  } else if (status === 'lost') {
    if (!LIVE_CASE.includes(c.status)) return res.status(409).json({ error: 'This case is already closed' });
    if (reason.length < 5) return res.status(400).json({ error: 'Write why the customer could not be saved' });
    patch = { status: 'lost', lost_reason: reason, saved_at: null, next_follow_up_at: null };
  } else if (status === 'open') {
    if (c.status === 'open') return res.status(409).json({ error: 'This case is already in progress' });
    patch = { status: 'open', saved_at: null };
  } else {
    return res.status(400).json({ error: 'Unknown status' });
  }

  const { data, error } = await supabaseAdmin.from('retention_cases')
    .update({ ...patch, updated_at: now }).eq('id', c.id).select('*').single();
  // Reopening a Not Saved case while someone else has since started on the
  // customer hits the one-live-case index.
  if (error?.code === '23505') return res.status(409).json({ error: 'Another support agent is working this customer now', code: 'OTHER_AGENT' });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ case: data });
}));

// What a support agent may record as the result of a closer tag (mig 372).
const TAG_OUTCOMES = ['saved', 'not_saved'];

// ── POST /support/policies/:saleId/tags -- tag a closer on a policy ─────────
router.post('/policies/:saleId/tags', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can tag a closer' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const target = String(req.body?.user_id || '');
  const note = String(req.body?.note || '').trim();
  if (!safeUuid(target)) return res.status(400).json({ error: 'Pick the closer to tag' });
  if (note.length < 3) return res.status(400).json({ error: 'Write what you need the closer to do' });

  const { data: sale } = await supabaseAdmin
    .from('sales').select('id, client_name, customer_name, reference_no, policy_number')
    .eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });

  // The target must really be a closer -- a tag opens this customer's record to
  // whoever is named on it.
  const closer = (await taggableClosers()).find(c => c.user_id === target);
  if (!closer) return res.status(400).json({ error: 'That user is not an active closer' });

  const { data: live } = await supabaseAdmin
    .from('retention_cases').select('id').eq('sale_id', sale.id).in('status', LIVE_CASE).maybeSingle();

  const { data: tag, error } = await supabaseAdmin.from('retention_tags').insert({
    sale_id: sale.id, case_id: live?.id || null, tagged_user_id: target, tagged_by: req.user.id, note,
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
  }).select('*').single();
  if (error?.code === '23505') return res.status(409).json({ error: `${closer.name} already has an open tag on this policy`, code: 'ALREADY_TAGGED' });
  if (error) return res.status(500).json({ error: error.message });

  // Bell + push, straight away. A failed notification never undoes the tag --
  // the closer still finds it under Support Requests.
  try {
    const me = (await namesOf([req.user.id]))[req.user.id] || 'Support';
    await notifications.notifyUsers([target], {
      companyId: closer.company_id, type: 'support_tag',
      title: 'Support tagged you on a policy',
      message: `${me}: ${sale.customer_name || 'a customer'}${sale.client_name ? ` (${sale.client_name})` : ''} - ${note}`.slice(0, 400),
      data: { tag_id: tag.id, sale_id: sale.id, tab: 'support_requests' },
    });
  } catch (e) { logger.warn('SUPPORT', `tag notify failed: ${e.message}`); }

  res.json({ tag: { ...tag, tagged_name: closer.name } });
}));

// ── GET /support/tags/sent -- the closers I tagged, and what they answered ──
// The agent's side of a tag. Without it the only place a closer's reply showed
// was the History of each policy, so an agent had to open every policy they
// had tagged to find out which ones were answered.
//   an agent  -> the tags THEY wrote;
//   a viewer  -> every tag on the clients the desk works (same scope as lists);
//                an agent who is also the manager asks for that with all=1.
// status = open (waiting on the closer) | done (answered) | saved / not_saved
// (the closer's result, mig 372) | anything else = all.
router.get('/tags/sent', gate(async (req, res, access) => {
  const status = ['open', 'done'].includes(req.query.status) ? req.query.status : null;
  const outcome = TAG_OUTCOMES.includes(req.query.status) ? req.query.status : null;
  const everyone = access.isViewer && (!access.isAgent || req.query.all === '1');
  const scoped = (q) => {
    if (!everyone) return q.eq('tagged_by', req.user.id);
    if (access.clients === null) return q;
    if (!access.clients.length) return q.eq('id', '00000000-0000-0000-0000-000000000000');
    return q.in('client_name', access.clients);
  };
  const head = (st) => scoped(supabaseAdmin.from('retention_tags').select('id', { count: 'exact', head: true })).eq('status', st);
  const headOut = (o) => scoped(supabaseAdmin.from('retention_tags').select('id', { count: 'exact', head: true })).eq('closer_outcome', o);
  let q = scoped(supabaseAdmin.from('retention_tags')
    .select('id, sale_id, tagged_user_id, tagged_by, note, status, closer_note, created_at, done_at, client_name, customer_name, reference_no, closer_outcome, outcome_at'))
    .order('created_at', { ascending: false }).limit(500);
  if (status) q = q.eq('status', status);
  if (outcome) q = q.eq('closer_outcome', outcome);
  const [{ data, error }, open, done, saved, notSaved] = await Promise.all([q, head('open'), head('done'), headOut('saved'), headOut('not_saved')]);
  if (error) return res.status(500).json({ error: error.message });

  const tags = data || [];
  const names = await namesOf(tags.flatMap(t => [t.tagged_user_id, t.tagged_by]));
  res.json({
    counts: { open: open.count || 0, done: done.count || 0, saved: saved.count || 0, not_saved: notSaved.count || 0 },
    all_agents: everyone,
    can_set: access.canWork,
    tags: tags.map(t => ({
      ...t,
      closer_name: names[t.tagged_user_id] || 'Closer',
      tagged_by_name: names[t.tagged_by] || 'Support',
      mine: t.tagged_by === req.user.id,
    })),
  });
}));

// ── POST /support/tags/:id/outcome -- "Saved by closer" / "Not saved by closer"
// The support agent records what came of a tag (mig 372). It is the CLOSER's
// result and lives on the tag: no retention_case is opened or changed, so it
// never counts in the agent's own Saved / Not Saved. '' clears it. An agent
// sets it on a tag they wrote; an agent who is also a viewer on any tag in
// their client scope.
router.post('/tags/:id/outcome', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can set this' });
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Tag not found' });
  const raw = String(req.body?.outcome || '');
  if (raw && !TAG_OUTCOMES.includes(raw)) return res.status(400).json({ error: 'Pick Saved by closer or Not saved by closer' });
  const { data: tag } = await supabaseAdmin.from('retention_tags').select('id, tagged_by, client_name').eq('id', req.params.id).maybeSingle();
  const inScope = tag && (tag.tagged_by === req.user.id
    || (access.isViewer && (access.clients === null || (access.clients || []).includes(tag.client_name))));
  if (!inScope) return res.status(404).json({ error: 'Tag not found' });
  const { data, error } = await supabaseAdmin.from('retention_tags')
    .update({ closer_outcome: raw || null, outcome_by: raw ? req.user.id : null, outcome_at: raw ? new Date().toISOString() : null })
    .eq('id', tag.id).select('*').single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ tag: data });
}));

// ── GET /support/tags/mine -- the policies I have been tagged on ────────────
// NOT behind gate(): this is the closer's door. It returns ONLY tags that name
// the caller, with just enough of the sale to act on it.
router.get('/tags/mine', asyncHandler(async (req, res) => {
  const status = ['open', 'done'].includes(req.query.status) ? req.query.status : null;
  let q = supabaseAdmin.from('retention_tags').select('*')
    .eq('tagged_user_id', req.user.id).order('created_at', { ascending: false }).limit(200);
  if (status) q = q.eq('status', status);
  const [{ data, error }, { count: openCount }] = await Promise.all([
    q,
    supabaseAdmin.from('retention_tags').select('id', { count: 'exact', head: true })
      .eq('tagged_user_id', req.user.id).eq('status', 'open'),
  ]);
  if (error) return res.status(500).json({ error: error.message });

  const tags = data || [];
  const saleIds = [...new Set(tags.map(t => t.sale_id).filter(Boolean))];
  const saleBy = {};
  for (let i = 0; i < saleIds.length; i += 100) {
    const { data: s } = await supabaseAdmin.from('sales')
      .select('id, customer_name, customer_phone, customer_phone_2, client_name, plan, status, sale_date, cancellation_date, reference_no, policy_number, car_year, car_make, car_model, monthly_payment, monthly_date:form_data->>Monthly_Date')
      .in('id', saleIds.slice(i, i + 100));
    (s || []).forEach(x => { saleBy[x.id] = x; });
  }
  const names = await namesOf(tags.map(t => t.tagged_by));
  res.json({
    open_count: openCount || 0,
    results: TAG_RESULTS,
    tags: tags.map(t => ({ ...t, tagged_by_name: names[t.tagged_by] || 'Support', sale: saleBy[t.sale_id] || null })),
  });
}));

// ── POST /support/tags/:id/done -- the tagged closer closes it ──────────────
router.post('/tags/:id/done', asyncHandler(async (req, res) => {
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Request not found' });
  const { data: tag } = await supabaseAdmin.from('retention_tags').select('*').eq('id', req.params.id).maybeSingle();
  if (!tag || tag.tagged_user_id !== req.user.id) return res.status(404).json({ error: 'Request not found' });
  if (tag.status === 'done') return res.status(409).json({ error: 'This request is already done' });
  const typed = String(req.body?.note || '').trim();
  const result = String(req.body?.result || '');
  if (!TAG_RESULT_LABEL[result]) return res.status(400).json({ error: 'Pick what happened before closing the request' });
  if (result === 'other' && typed.length < 3) return res.status(400).json({ error: 'Write what happened' });
  // No status column for the result (mig 357 has open | done only), so it leads
  // the note the support agent reads.
  const note = typed ? `${TAG_RESULT_LABEL[result]}: ${typed}` : TAG_RESULT_LABEL[result];

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin.from('retention_tags')
    .update({ status: 'done', closer_note: note || null, done_at: now })
    .eq('id', tag.id).eq('status', 'open').select('*').single();
  if (error) return res.status(500).json({ error: error.message });

  try {
    const me = (await namesOf([req.user.id]))[req.user.id] || 'The closer';
    await notifications.notifyUsers([tag.tagged_by], {
      companyId: req.user.company_id, type: 'support_tag_done',
      title: 'Closer finished your request',
      message: `${me} is done with ${tag.customer_name || 'your customer'}${note ? `: ${note}` : '.'}`.slice(0, 400),
      data: { tag_id: tag.id, sale_id: tag.sale_id },
    });
  } catch (e) { logger.warn('SUPPORT', `tag-done notify failed: ${e.message}`); }

  res.json({ tag: data });
}));

// ── GET /support/first-monthly -- policies whose first monthly is coming ────
// view = due (a call or the final status is owed today) | all.
// date_from / date_to bound the FIRST MONTHLY DATE, not the sale date.
// PUT /support/first-monthly/setup { days: [7, 3, 1] } -- how many follow-up
// calls there are and how many days before the first monthly each one is.
// { reset: true } goes back to 7 / 3 / 1. Lowering the number hides the later
// columns; nothing already logged is deleted, and raising it shows them again.
router.put('/first-monthly/setup', gate(async (req, res, access) => {
  if (!access.canColors) return res.status(403).json({ error: 'Only a superadmin or a support manager can change the follow-ups' });
  const days = req.body?.reset ? fm.DEFAULT_DAYS : fm.cleanDays(req.body?.days);
  if (!days) {
    return res.status(400).json({ error: `Set 1 to ${fm.MAX_FOLLOW_UPS} follow-ups. Each one needs a whole number of days (0 to 90) and must be closer to the payment date than the one before it, e.g. 7, 3, 1.` });
  }
  await setConfig('global', 'support.first_monthly', { days }, req.user.id);
  logger.info('SUPPORT', `first-monthly follow-ups set to [${days.join(', ')}] by ${req.user.id}`);
  res.json({ follow_ups: fm.buildFollowUps(days) });
}));

// view = due | approved | declined | other | all (the last four by the 1st
// Monthly Status). date_from / date_to bound the POLICY date (sale date); with
// neither ("All dates") EVERY first-monthly policy is listed. "Due today" alone
// keeps the working window -- first monthly dates from a week ago to a week
// ahead -- so it and the daily reminder count the same customers (an old policy
// with no status yet is "due" for ever and would bury today's calls).
const FM_VIEWS = ['due', 'approved', 'declined', 'other', 'charged', 'all'];
router.get('/first-monthly', gate(async (req, res, access) => {
  const today = todayEt();
  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const byPolicy = ok(req.query.date_from) || ok(req.query.date_to);
  const dueFrom = fm.addDays(today, -7), dueTo = fm.addDays(today, 7);
  const from = byPolicy ? (ok(req.query.date_from) ? req.query.date_from : '2000-01-01') : '2000-01-01';
  const to   = byPolicy ? (ok(req.query.date_to) ? req.query.date_to : today) : '2100-12-31';
  const view = FM_VIEWS.includes(req.query.view) ? req.query.view : 'due';
  const followUps = await fm.loadFollowUps();
  const stepKeys = fm.stepsOf(followUps);
  let rows;
  try {
    rows = await fm.listFirstMonthly({
      clients: access.clients, from, to, today, followUps, by: byPolicy ? 'policy' : 'monthly',
      client: String(req.query.client || '').trim(), search: String(req.query.search || '').trim(),
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
  // Names, notes and the charged marks do not depend on each other: read together.
  const idChunks = [];
  {
    const ids = rows.map(r => r.id);
    for (let i = 0; i < ids.length; i += 200) idChunks.push(ids.slice(i, i + 200));
  }
  const [names, noteChunks, chargedBy] = await Promise.all([
    namesOf(rows.flatMap(r => stepKeys.map(k => r.steps[k].agent_id))),
    Promise.all(idChunks.map(c => supabaseAdmin.from('support_notes')
      .select('sale_id, kind, note, agent_id, created_at').in('sale_id', c)
      .order('created_at', { ascending: false }).limit(2000))),
    chargedMap(rows.map(r => r.id)),
  ]);
  rows.forEach(r => stepKeys.forEach(k => { r.steps[k].agent_name = names[r.steps[k].agent_id] || null; }));
  // The latest comment / policy-update line on each policy (mig 365). A missing
  // table (backend ahead of 365) reads as none.
  const noteBy = {};
  {
    // A policy's notes are all in ONE chunk (chunks hold different policies),
    // newest first, so the first one met is its latest.
    for (const { data: ns } of noteChunks) {
      (ns || []).forEach(n => {
        const cur = (noteBy[n.sale_id] = noteBy[n.sale_id] || { count: 0, last: null, follow_ups: 0, last_follow_up: null });
        cur.count++; if (!cur.last) cur.last = n;
        // Follow-up calls the agents made to this customer (mig 366).
        if (n.kind === 'follow_up_call') { cur.follow_ups++; if (!cur.last_follow_up) cur.last_follow_up = n; }
      });
    }
    const noteNames = await namesOf(Object.values(noteBy).flatMap(n => [n.last?.agent_id, n.last_follow_up?.agent_id]));
    rows.forEach(r => {
      const n = noteBy[r.id];
      r.notes = n ? { count: n.count, last: { ...n.last, kind_label: NOTE_LABEL[n.last.kind] || n.last.kind, agent_name: noteNames[n.last.agent_id] || null } } : null;
      r.follow_up_calls = n?.follow_ups || 0;
      r.last_follow_up = n?.last_follow_up ? { ...n.last_follow_up, agent_name: noteNames[n.last_follow_up.agent_id] || null } : null;
    });
  }
  // "Payment charged by support" (mig 373): its own tab, whatever the status.
  rows.forEach(r => { r.payment_charged = chargedOut(chargedBy[r.id]); });
  const chargedRows = rows.filter(r => r.payment_charged);
  // Each row says whether it is on "Due today", so a screen holding the whole
  // list (view=all) can change tab without asking again.
  rows.forEach(r => {
    r.due = !!(r.needs_action && (byPolicy || (String(r.monthly_date) >= dueFrom && String(r.monthly_date) <= dueTo)));
  });
  const due = rows.filter(r => r.due);
  const inGroup = (g) => rows.filter(r => r.group === g);
  res.json({
    // null = no policy dates were picked: the default working window.
    range: byPolicy ? { date_from: ok(req.query.date_from) ? from : '', date_to: ok(req.query.date_to) ? to : '' } : null,
    window: { date_from: from, date_to: to, by: byPolicy ? 'policy' : 'monthly' },
    today, view, follow_ups: followUps,
    total: rows.length, due_count: due.length,
    counts: { due: due.length, approved: inGroup('approved').length, declined: inGroup('declined').length, other: inGroup('other').length, charged: chargedRows.length, all: rows.length },
    policies: view === 'due' ? due : view === 'all' ? rows : view === 'charged' ? chargedRows : inGroup(view),
  });
}));

// ── POST /support/first-monthly/:saleId/steps -- log one call / the status ──
// { step: fu1..fuN|final, result, note }. Logging the same step again
// corrects it. Never touches the sale.
router.post('/first-monthly/:saleId/steps', gate(async (req, res, access) => {
  if (!access.canWork) return res.status(403).json({ error: 'Only a support agent can log a first-monthly call' });
  if (!safeUuid(req.params.saleId)) return res.status(404).json({ error: 'Policy not found' });
  const step = String(req.body?.step || '');
  const result = String(req.body?.result || '');
  const note = String(req.body?.note || '').trim().slice(0, 2000);
  if (!fm.stepsOf(await fm.loadFollowUps()).includes(step)) return res.status(400).json({ error: 'Unknown step' });
  if (!fm.validResult(step, result)) return res.status(400).json({ error: step === 'final' ? 'Pick the payment status' : 'Pick how the call ended' });
  if (result === 'other' && note.length < 3) return res.status(400).json({ error: 'Write a note for "Other"' });

  const { data: sale } = await supabaseAdmin.from('sales')
    .select('id, client_name, customer_name, reference_no, policy_number, monthly_date:form_data->>Monthly_Date')
    .eq('id', req.params.saleId).maybeSingle();
  if (!mayTouchSale(sale, access)) return res.status(404).json({ error: 'Policy not found' });

  const { data: before } = await supabaseAdmin.from('first_monthly_steps')
    .select('result, source').eq('sale_id', sale.id).eq('step', step).maybeSingle();
  const { data, error } = await supabaseAdmin.from('first_monthly_steps').upsert({
    sale_id: sale.id, step, result, note: note || null, agent_id: req.user.id,
    client_name: sale.client_name, customer_name: sale.customer_name,
    reference_no: sale.policy_number || sale.reference_no,
    monthly_date: /^\d{4}-\d{2}-\d{2}$/.test(sale.monthly_date || '') ? sale.monthly_date : null,
    done_at: new Date().toISOString(),
    // An agent's own entry replaces one that came from a report.
    source: 'agent', upload_id: null,
  }, { onConflict: 'sale_id,step' }).select('*').single();
  if (error) return res.status(500).json({ error: error.message });
  // Every write is remembered, so the policy History shows what it was before.
  await fm.logSteps([{
    sale_id: sale.id, step, old_result: before?.result || null, new_result: result,
    old_source: before?.source || null, new_source: 'agent', note: note || null,
    upload_id: null, changed_by: req.user.id, changed_at: data.done_at,
  }]);
  res.json({ step: { ...data, result_label: fm.labelOf(step, result) } });
}));

// ── The client's payment reports (mig 361) ──────────────────────────────────
// POST /support/report-uploads { file_name, rows } -- the browser reads the
// spreadsheet and posts its rows. Which report it is comes from the columns.
// Admin, compliance and the support manager only; agents see the result.
router.post('/report-uploads', gate(async (req, res, access) => {
  if (!access.isReviewer) return res.status(403).json({ error: 'Only an admin, compliance or the support manager can upload a report' });
  const raw = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!raw.length) return res.status(400).json({ error: 'The file has no rows' });
  if (raw.length > sr.MAX_ROWS) return res.status(400).json({ error: `The file has more than ${sr.MAX_ROWS} rows. Split it and upload the parts.` });
  const kind = sr.detectKind(raw);
  if (!kind) {
    return res.status(400).json({ error: 'This is not a Payment Transactions or a Delinquent report. It needs a "Policy Number" column and either "Approval Status" + "Transaction Date" or "DAYSDELINQUENT".' });
  }
  // Each report has its own upload box. A file sent from the other box is
  // refused, so a Delinquent report can never be filed as payments (or back).
  const LABEL = { payment: 'Payment Transactions', delinquent: 'Delinquent' };
  const want = String(req.body?.kind || '');
  if (LABEL[want] && want !== kind) {
    return res.status(400).json({ error: `This file is a ${LABEL[kind]} report. Upload it in the ${LABEL[kind]} box.`, code: 'WRONG_BOX' });
  }
  // The Delinquent report is retired (2026-12-10): the Delinquent tab stands on
  // the policy status + the 1st Monthly Status alone. Refused here as well as
  // hidden on the screen, so a browser tab on the old build cannot file one.
  if (kind === 'delinquent') {
    return res.status(400).json({ error: 'The Delinquent report is no longer uploaded. The Delinquent tab now fills itself from the policy status and the 1st Monthly Status.', code: 'DELINQUENT_RETIRED' });
  }
  const rows = kind === 'payment' ? sr.parsePayment(raw) : sr.parseDelinquent(raw);
  if (!rows.length) return res.status(400).json({ error: 'No row in the file has a policy number' });
  const fileName = String(req.body?.file_name || '').slice(0, 200) || null;
  try {
    const upload = kind === 'payment'
      ? await sr.applyPayment(rows, { fileName, userId: req.user.id })
      : await sr.applyDelinquent(rows, { fileName, userId: req.user.id });
    logger.info('SUPPORT', `report upload kind=${kind} rows=${rows.length} matched=${upload.matched} by=${req.user.id}`);
    const { undo_data: _big, ...slim } = upload;
    res.json({ upload: slim });
  } catch (e) {
    logger.error('SUPPORT', 'report upload failed', e);
    res.status(500).json({ error: e.message });
  }
}));

// GET /support/report-uploads -- what was uploaded, by whom, and what matched.
router.get('/report-uploads', gate(async (req, res, access) => {
  if (!access.isViewer) return res.status(403).json({ error: 'Not available for your role' });
  const { data, error } = await supabaseAdmin.from('support_report_uploads')
    .select('*').order('uploaded_at', { ascending: false }).limit(60);
  if (error) return res.status(500).json({ error: error.message });
  const names = await namesOf((data || []).flatMap(u => [u.uploaded_by, u.undone_by]));
  // A delinquent list can only be undone while it is still its seller's newest.
  const newestDel = {};
  (data || []).forEach(u => { if (u.kind === 'delinquent' && !u.undone_at && !newestDel[u.seller || '']) newestDel[u.seller || ''] = u.id; });
  res.json({
    uploads: (data || []).map(({ undo_data: _big, ...u }) => ({
      ...u,
      uploaded_by_name: names[u.uploaded_by] || null,
      undone_by_name: names[u.undone_by] || null,
      can_undo: access.isReviewer && !u.undone_at && (u.kind === 'payment' || newestDel[u.seller || ''] === u.id),
    })),
  });
}));

// DELETE /support/report-uploads/:id -- take an UNDONE upload out of the list
// (a test file). A live upload answers 409: undo it first.
router.delete('/report-uploads/:id', gate(async (req, res, access) => {
  if (!access.isReviewer) return res.status(403).json({ error: 'Only an admin, compliance or the support manager can remove an upload' });
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Upload not found' });
  try {
    await sr.removeUpload(req.params.id);
    logger.info('SUPPORT', `report upload removed id=${req.params.id} by=${req.user.id}`);
    res.json({ ok: true });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    logger.error('SUPPORT', 'report remove failed', e);
    res.status(500).json({ error: e.message });
  }
}));

// POST /support/report-uploads/:id/undo -- take one upload back out.
// Its charges and the statuses it set are removed, a status an agent had set
// before it comes back, and a delinquent list goes back to the one before.
// The upload row stays in the history, marked undone.
router.post('/report-uploads/:id/undo', gate(async (req, res, access) => {
  if (!access.isReviewer) return res.status(403).json({ error: 'Only an admin, compliance or the support manager can undo an upload' });
  if (!safeUuid(req.params.id)) return res.status(404).json({ error: 'Upload not found' });
  try {
    const { undo_data: _big, ...upload } = await sr.undoUpload(req.params.id, req.user.id);
    logger.info('SUPPORT', `report upload undone id=${upload.id} kind=${upload.kind} by=${req.user.id}`);
    res.json({ upload });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    logger.error('SUPPORT', 'report undo failed', e);
    res.status(500).json({ error: e.message });
  }
}));

// GET /support/delinquent -- policy CANCELLED and first monthly NOT received.
// The rule (2026-12-10, the operator's "0 0"): policy cancelled AND the 1st
// Monthly Status is a decline. It reverses the 2026-12-09 rule (active + not
// received): an ACTIVE policy with a declined payment is a customer to CALL,
// and it is on First Monthly -> Declined; once the policy is cancelled it
// leaves that call list and is recorded here.
// ONE source: the 1st Monthly Status. The client's Delinquent report is no
// longer uploaded or read (its old rows stay in support_delinquency, unused).
// A row leaves when the status is changed to something that is not a decline,
// or when compliance makes the policy active again.
// Scoped by the caller's clients like every other list on the desk.
// 2026-12-16: the 1st Monthly Status "Cancelled" (key refund_request) is here
// too, WHATEVER the policy's own status -- the agent has said the payment is
// off, so the policy is a record here and not a call on First Monthly.
const DELINQUENT_ALWAYS = ['refund_request'];
router.get('/delinquent', gate(async (req, res, access) => {
  const { data: declined, error } = await supabaseAdmin.from('first_monthly_steps')
    .select('sale_id, result, source, note, done_at').eq('step', 'final').in('result', [...fm.DECLINED_KEYS, ...DELINQUENT_ALWAYS])
    .order('done_at', { ascending: false }).limit(5000);
  if (error) return res.status(500).json({ error: error.message });
  const steps = (declined || []).filter(d => d.sale_id);
  const saleBy = {};
  for (let i = 0; i < steps.length; i += 100) {
    const { data: s } = await scopeSales(supabaseAdmin.from('sales').select(SALE_LIST_COLS), access)
      .in('id', steps.slice(i, i + 100).map(d => d.sale_id));
    (s || []).forEach(x => { saleBy[x.id] = x; });
  }
  const reasons = Object.fromEntries((await cancelReasons()).map(r => [r.key, r.label]));
  const out = [];
  steps.forEach(d => {
    const sale = saleBy[d.sale_id];
    if (!sale) return;
    if (!CANCELLED.includes(sale.status) && !DELINQUENT_ALWAYS.includes(d.result)) return;
    out.push({
      sale_id: sale.id, policy_number: sale.policy_number || sale.reference_no, customer_name: sale.customer_name,
      cancel_reason: reasons[sale.cancellation_reason_key] || '',
      sale, final: { ...d, result_label: fm.labelOf('final', d.result) }, from: 'status',
    });
  });
  res.json({ rows: out, total: out.length });
}));

// ── GET /support/worklog -- everything done on the desk, one list ───────────
// When, who, where, what, before -> after, and why. Read from the records each
// part of the desk already keeps (utils/supportWorkLog.js); nothing is stored
// for it. EVERYONE on the desk sees every agent's work (2026-12-09: agents
// asked to see each other's), scoped by the caller's clients: an agent's own
// ticked clients, an admin's the clients the desk works. Report uploads and
// client assignments stay with reviewers. Days are US Eastern. No dates = the
// last 7 days.
router.get('/worklog', gate(async (req, res, access) => {
  const today = todayEt();
  const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const picked = ok(req.query.date_from) || ok(req.query.date_to) || req.query.all_dates === '1';
  const dateFrom = ok(req.query.date_from) ? req.query.date_from : picked ? '2000-01-01' : fm.addDays(today, -6);
  const dateTo = ok(req.query.date_to) ? req.query.date_to : today;
  const everyone = true;
  let agentIds = [];
  try { agentIds = (await agentRoster()).map(a => a.user_id); } catch (_) { agentIds = []; }
  const out = await workLog.workLog({
    from: etDateToUtcStart(dateFrom), to: etDateToUtcEnd(dateTo),
    mine: null,
    clients: access.clients || [],
    admin: access.isReviewer,
    agentIds,
    labels: {
      outcome: Object.fromEntries(OUTCOMES.map(o => [o.key, o.label])),
      action: Object.fromEntries(ACTIONS.map(a => [a.key, a.label])),
    },
  });
  res.json({
    range: { date_from: dateFrom, date_to: dateTo }, everyone,
    rows: out.rows, total: out.rows.length, skipped: out.skipped,
    kinds: Object.entries(workLog.KINDS).map(([key, k]) => ({ key, label: k.label, area: k.area })),
  });
}));

// ── GET /support/reports -- per-agent numbers + the call log ────────────────
// An agent gets their own numbers only. Days are US Eastern, like every report.
router.get('/reports', gate(async (req, res, access) => {
  const today = todayEt();
  const dateFrom = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date_from || '') ? req.query.date_from : `${today.slice(0, 8)}01`;
  const dateTo   = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date_to || '')   ? req.query.date_to   : today;
  const from = etDateToUtcStart(dateFrom), to = etDateToUtcEnd(dateTo);
  const onlyAgent = access.isAgent ? req.user.id
    : (req.query.agent_id && safeUuid(req.query.agent_id) ? req.query.agent_id : null);

  const pageAll = async (build) => {
    const out = [];
    for (let p = 0; p < 30; p++) {
      const { data, error } = await build().range(p * 1000, p * 1000 + 999);
      if (error) throw new Error(error.message);
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  };
  const who = (q, col = 'agent_id') => (onlyAgent ? q.eq(col, onlyAgent) : q);
  // An admin's report covers the clients the desk works (resolveAccess). An
  // agent's own numbers are theirs whichever client the work was on.
  const only = access.isAgent ? null : access.clients;
  const byClient = (q) => (!only ? q : only.length ? q.in('client_name', only) : q.eq('client_name', ' none'));

  const [allCalls, cases, tags, fmSteps] = await Promise.all([
    pageAll(() => who(supabaseAdmin.from('retention_calls')
      .select('id, case_id, sale_id, agent_id, outcome, notes, follow_up_at, called_at, cancel_request, refund_processed, action')
      .gte('called_at', from).lte('called_at', to)).order('called_at', { ascending: false })),
    // Every case that MOVED in the window: opened, saved or closed.
    pageAll(() => byClient(who(supabaseAdmin.from('retention_cases')
      .select('id, sale_id, agent_id, client_name, customer_name, reference_no, status, created_at, saved_at, call_count, updated_at'))
      .or(`created_at.gte."${from}",saved_at.gte."${from}",updated_at.gte."${from}"`))
      .order('updated_at', { ascending: false })),
    pageAll(() => byClient(who(supabaseAdmin.from('retention_tags').select('id, tagged_by, status, created_at')
      .gte('created_at', from).lte('created_at', to), 'tagged_by')).order('created_at', { ascending: false })),
    // First-monthly work done in the window (mig 359).
    pageAll(() => byClient(who(supabaseAdmin.from('first_monthly_steps').select('id, step, result, agent_id, done_at')
      .gte('done_at', from).lte('done_at', to))).order('done_at', { ascending: false })),
  ]);
  // Policy-update calls and comments (mig 365). Its own read, so a backend that
  // is ahead of the migration still serves the rest of the report.
  let notes = [];
  try {
    notes = await pageAll(() => byClient(who(supabaseAdmin.from('support_notes').select('id, kind, agent_id, created_at')
      .gte('created_at', from).lte('created_at', to))).order('created_at', { ascending: false }));
  } catch (_) { notes = []; }

  // A call has no client of its own; its case does. The call log needs the
  // customer anyway, even when the case did not move in the window in a way
  // the .or() above caught, so those cases are read here, before any counting.
  const caseBy = Object.fromEntries(cases.map(c => [c.id, c]));
  {
    const missing = [...new Set(allCalls.map(c => c.case_id).filter(id => !caseBy[id]))];
    for (let i = 0; i < missing.length; i += 100) {
      const { data } = await supabaseAdmin.from('retention_cases')
        .select('id, client_name, customer_name, reference_no, status').in('id', missing.slice(i, i + 100));
      (data || []).forEach(c => { caseBy[c.id] = c; });
    }
  }
  const calls = only ? allCalls.filter(c => only.includes(caseBy[c.case_id]?.client_name)) : allCalls;

  const fromMs = Date.parse(from), toMs = Date.parse(to);
  const inWin = (t) => { if (!t) return false; const ms = Date.parse(t); return ms >= fromMs && ms <= toMs; };
  const blank = () => ({
    calls: 0, customers: 0, opened: 0, saved: 0, lost: 0, in_progress: 0, tags: 0,
    cancel_requests: 0, refunds: 0, guided: 0, fm_calls: 0, fm_agreed: 0, fm_closed: 0,
    policy_updates: 0, comments: 0, follow_up_calls: 0,
  });
  const by = {};
  const row = (id) => (by[id] = by[id] || { ...blank(), _cust: new Set() });

  calls.forEach(c => {
    const r = row(c.agent_id); r.calls++; r._cust.add(c.case_id);
    if (c.cancel_request) r.cancel_requests++;
    if (c.refund_processed) r.refunds++;
    if (c.action === 'guided') r.guided++;
  });
  fmSteps.forEach(x => {
    if (!x.agent_id) return;                // filled from an uploaded report: nobody's work
    const r = row(x.agent_id);
    if (x.step === 'final') r.fm_closed++;
    else { r.fm_calls++; if (x.result === 'agreed') r.fm_agreed++; }
  });
  cases.forEach(c => {
    const r = row(c.agent_id);
    if (inWin(c.created_at)) r.opened++;
    if (c.status === 'saved' && inWin(c.saved_at))   r.saved++;
    if (c.status === 'lost'  && inWin(c.updated_at)) r.lost++;
    if (c.status === 'open') r.in_progress++;
  });
  tags.forEach(t => { row(t.tagged_by).tags++; });
  const NOTE_METRIC = { policy_update: 'policy_updates', follow_up_call: 'follow_up_calls' };
  notes.forEach(n => { if (n.agent_id) row(n.agent_id)[NOTE_METRIC[n.kind] || 'comments']++; });

  const names = await namesOf(Object.keys(by));
  const agents = Object.entries(by).map(([id, r]) => {
    const { _cust, ...rest } = r;
    const decided = rest.saved + rest.lost;
    return {
      agent_id: id, name: names[id] || 'Unknown', ...rest, customers: _cust.size,
      save_rate: decided ? Math.round((rest.saved / decided) * 100) : null,
    };
  }).sort((a, b) => b.saved - a.saved || b.calls - a.calls);

  const totals = agents.reduce((t, a) => {
    Object.keys(blank()).forEach(k => { t[k] += a[k] || 0; });
    return t;
  }, blank());
  const decidedAll = totals.saved + totals.lost;
  totals.save_rate = decidedAll ? Math.round((totals.saved / decidedAll) * 100) : null;

  const outcomes = {};
  calls.forEach(c => { outcomes[c.outcome] = (outcomes[c.outcome] || 0) + 1; });

  // "Escalated to the closer" = a closer was tagged on that policy.
  const shownCalls = calls.slice(0, 500);
  const tagged = new Set();
  const tagSales = [...new Set(shownCalls.map(c => c.sale_id).filter(Boolean))];
  for (let i = 0; i < tagSales.length; i += 100) {
    const { data } = await supabaseAdmin.from('retention_tags').select('sale_id').in('sale_id', tagSales.slice(i, i + 100));
    (data || []).forEach(t => tagged.add(t.sale_id));
  }

  res.json({
    range: { date_from: dateFrom, date_to: dateTo },
    agents, totals,
    outcomes: Object.entries(outcomes).map(([key, n]) => ({ key, label: OUTCOME_LABEL[key] || key, count: n }))
      .sort((a, b) => b.count - a.count),
    calls: shownCalls.map(c => ({
      ...c,
      action_label: ACTION_LABEL[c.action] || null,
      escalated: c.action === 'escalated' || tagged.has(c.sale_id),
      outcome_label: OUTCOME_LABEL[c.outcome] || c.outcome,
      agent_name: names[c.agent_id] || null,
      customer_name: caseBy[c.case_id]?.customer_name || null,
      client_name: caseBy[c.case_id]?.client_name || null,
      reference_no: caseBy[c.case_id]?.reference_no || null,
      case_status: caseBy[c.case_id]?.status || null,
    })),
    calls_total: calls.length,
  });
}));

// ── GET /support/agents -- every support agent and the clients they work ────
router.get('/agents', gate(async (req, res, access) => {
  if (!access.isViewer) return res.status(403).json({ error: 'Not permitted' });
  res.json({ agents: await agentRoster() });
}));

// ── GET /support/active-clients -- the clients support agents are working ───
// A client is "active for support" when at least one ACTIVE support agent has
// it ticked in Agents & Clients. Per client: who works it, how many policies it
// holds (post-dates excluded, like every list on this desk) and where its
// retention cases stand. Counts are head queries: no rows leave the database.
router.get('/active-clients', gate(async (req, res, access) => {
  if (!access.isViewer) return res.status(403).json({ error: 'Not permitted' });
  const by = clientAgents(await agentRoster());
  const count = async (q) => {
    const { count: n, error } = await q;
    if (error) throw new Error(error.message);
    return n || 0;
  };
  const sales = () => excludePostDate(supabaseAdmin.from('sales').select('id', { count: 'exact', head: true }));
  const cases = () => supabaseAdmin.from('retention_cases').select('id', { count: 'exact', head: true });
  const clients = await Promise.all(Object.keys(by).sort().map(async (name) => {
    const [cancelled, active, inProgress, saved, lost] = await Promise.all([
      count(sales().eq('client_name', name).in('status', CANCELLED)),
      count(sales().eq('client_name', name).eq('status', 'closed_won')),
      count(cases().eq('client_name', name).eq('status', 'open')),
      count(cases().eq('client_name', name).eq('status', 'saved')),
      count(cases().eq('client_name', name).eq('status', 'lost')),
    ]);
    return { client_name: name, agents: by[name], cancelled, active, in_progress: inProgress, saved, lost };
  }));
  res.json({ clients });
}));

// ── PUT /support/agents/:userId/clients -- set an agent's clients ───────────
router.put('/agents/:userId/clients', gate(async (req, res, access) => {
  if (!access.isReviewer) return res.status(403).json({ error: 'Only a superadmin, compliance or a support manager can assign clients' });
  const userId = req.params.userId;
  if (!safeUuid(userId)) return res.status(404).json({ error: 'Agent not found' });
  const wanted = [...new Set((Array.isArray(req.body?.clients) ? req.body.clients : [])
    .map(c => String(c || '').trim()).filter(Boolean))];

  // The target must actually be a support agent -- this table is what opens
  // customer records, so it is never written for anyone else.
  const { data: isAgent } = await supabaseAdmin
    .from('user_company_roles').select('user_id, custom_roles!inner(level)')
    .eq('user_id', userId).eq('is_active', true).eq('custom_roles.level', 'support_agent').limit(1);
  if (!isAgent?.length) return res.status(400).json({ error: 'That user is not a support agent' });

  // Only real client names (the spelling on sales is the one the scope matches).
  const { data: known } = await supabaseAdmin.from('app_sale_client_names').select('client_name');
  const knownSet = new Set((known || []).map(r => r.client_name));
  const bad = wanted.filter(c => !knownSet.has(c));
  if (bad.length) return res.status(400).json({ error: `Unknown client: ${bad.join(', ')}` });

  const { error: delErr } = await supabaseAdmin.from('support_agent_clients').delete().eq('user_id', userId);
  if (delErr) return res.status(500).json({ error: delErr.message });
  if (wanted.length) {
    const { error: insErr } = await supabaseAdmin.from('support_agent_clients')
      .insert(wanted.map(c => ({ user_id: userId, client_name: c, assigned_by: req.user.id })));
    if (insErr) return res.status(500).json({ error: insErr.message });
  }
  _activeClients = { at: 0, names: [] };      // the admin's own scope just changed
  _agentClients.delete(userId);               // and so did this agent's
  logger.info('SUPPORT', `clients for ${userId} set to [${wanted.join(', ')}] by ${req.user.id}`);
  res.json({ user_id: userId, clients: wanted.sort() });
}));

module.exports = router;
