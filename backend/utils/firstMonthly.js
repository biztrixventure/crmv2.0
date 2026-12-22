// ============================================================================
// utils/firstMonthly.js -- the support desk's "First Monthly call" list.
//
// A new policy's first monthly payment is the moment most customers fall off.
// Support calls each one three times before it -- 1 week, 3 days and 1 day
// ahead -- then records what happened to the payment (mig 359).
//
// Nothing about the policy is copied: the list IS the sales whose
// form_data->>'Monthly_Date' falls in the window, joined to the steps logged
// so far (first_monthly_steps, one row per sale + step).
//
// Everything that decides "what is due today" is in stepStates(), a pure
// function, because three callers must agree on it: the list the agent works
// from, the count in their daily reminder, and the report.
//
// Days are US Eastern calendar days, written 'YYYY-MM-DD', and are compared as
// strings. No Date arithmetic touches a time zone.
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const { excludePostDate } = require('./postDate');
const { getConfig } = require('./businessConfig');

// The follow-up calls. `days` = how many days before the first monthly date.
// HOW MANY there are is a setting (mig 365): the support admin picks the
// number and the day of each in Support Reports -> Follow-up Setup, stored in
// business_config 'support.first_monthly' as { days: [7, 3, 1] }. A step is
// named by its POSITION (fu1, fu2, ...), so lowering the number only hides the
// later columns -- their rows stay in first_monthly_steps and come back when
// the number is raised again.
const DEFAULT_DAYS = [7, 3, 1];
const MAX_FOLLOW_UPS = 10;
const whenLabel = (d) => (d === 0 ? 'on the day' : d === 7 ? '1 week before' : d === 14 ? '2 weeks before' : `${d} day${d === 1 ? '' : 's'} before`);
const buildFollowUps = (days) => days.map((d, i) => ({
  step: `fu${i + 1}`, label: `Follow up ${i + 1}`, days: d, when: whenLabel(d),
}));
// A saved setting is used only when it is sane: 1..10 whole numbers of days,
// each call EARLIER than the next (strictly descending). Anything else falls
// back to the default, so a bad value can never blank the list.
function cleanDays(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.days) ? raw.days : null);
  if (!list || list.length < 1 || list.length > MAX_FOLLOW_UPS) return null;
  const days = list.map(Number);
  if (days.some(d => !Number.isInteger(d) || d < 0 || d > 90)) return null;
  for (let i = 1; i < days.length; i++) if (days[i] >= days[i - 1]) return null;
  return days;
}
const FOLLOW_UPS = buildFollowUps(DEFAULT_DAYS);
const STEPS = [...FOLLOW_UPS.map(f => f.step), 'final'];
const stepsOf = (followUps) => [...followUps.map(f => f.step), 'final'];
// The follow-ups in force right now.
async function loadFollowUps() {
  let raw = null;
  try { raw = await getConfig(null, 'support.first_monthly', null); } catch (_) { /* default */ }
  return buildFollowUps(cleanDays(raw) || DEFAULT_DAYS);
}
// A step's name, whether or not it is still shown ("Follow up 4" stays
// readable in a policy's History after the number is lowered to 3).
const stepLabel = (step) => {
  if (step === 'final') return '1st Monthly status';
  const m = /^fu(\d+)$/.exec(String(step || ''));
  return m ? `Follow up ${m[1]}` : step;
};

// How a follow-up call ended. 'agreed' is the one that matters to the rule:
// once the customer has agreed, the later calls are not needed (N/A).
const FU_RESULTS = [
  { key: 'agreed',       label: 'Agreed - will pay' },
  { key: 'no_answer',    label: 'No answer' },
  { key: 'voicemail',    label: 'Left voicemail' },
  { key: 'callback',     label: 'Asked to call back' },
  { key: 'card_issue',   label: 'Card / payment problem' },
  { key: 'wants_cancel', label: 'Wants to cancel' },
  { key: 'wrong_number', label: 'Wrong number' },
  { key: 'other',        label: 'Other' },
];
// What happened to the first monthly payment itself. These are the payment
// processor's own words, taken from the client's Payment Transactions and
// Delinquent reports (mig 361), so a status set by hand and one filled from an
// uploaded report read the same. `match` is how a report's "Decline Reason" /
// "Decline Message" finds its key (lowercased, starts-with).
const FINAL_STATUSES = [
  { key: 'approved',               label: 'Approved' },
  { key: 'insufficient_funds',     label: 'Declined - Insufficient Funds',  match: 'insufficient funds' },
  { key: 'suspected_fraud',        label: 'Declined - Suspected Fraud',     match: 'suspected fraud' },
  { key: 'lost_stolen_card',       label: 'Declined - Lost/Stolen Card',    match: 'lost/stolen card' },
  { key: 'lifecycle',              label: 'Declined - Lifecycle',           match: 'lifecycle' },
  { key: 'hard_decline',           label: 'Declined - Hard Decline',        match: 'hard decline' },
  { key: 'generic_decline',        label: 'Declined - Generic Decline',     match: 'generic decline' },
  { key: 'do_not_honor',           label: 'Declined - Do Not Honor',        match: 'do not honor' },
  { key: 'invalid_account_number', label: 'Declined - Invalid Account Number', match: 'invalid account number' },
  { key: 'restricted_card',        label: 'Declined - Restricted Card',     match: 'restricted card' },
  { key: 'pick_up_card',           label: 'Declined - Pick Up Card',        match: 'pick up card' },
  { key: 'account_closed',         label: 'Declined - Account Closed',      match: 'the account was closed' },
  { key: 'recurring_stopped',      label: 'Declined - Customer Stopped Recurring Payment', match: 'cardholder requested' },
  // Shown as "Cancelled" since 2026-12-16 (it read "Refund Request"). The KEY
  // is unchanged, so anything saved with it and a report's "refund request"
  // reason still land here.
  { key: 'refund_request',         label: 'Cancelled',                      match: 'refund request' },
  { key: 'other',                  label: 'Other' },
];
// The list before mig 361. No longer offered, but a status already saved with
// one of these keys must keep its wording.
const LEGACY_FINAL = {
  file_closed: 'File closed', authorized: 'Authorized / Paid', insufficient: 'Insufficient funds',
  declined: 'Card declined', rescheduled: 'Payment rescheduled', cancelled: 'Customer cancelled',
  no_response: 'No response',
};
// The payment went through: nobody needs to be called about it any more.
const PAID_KEYS = ['approved', 'authorized'];
// Says nothing about the charge either way.
const NEUTRAL_KEYS = ['refund_request', 'other', 'file_closed', 'rescheduled', 'cancelled', 'no_response'];
// Which First Monthly tab a status belongs in: approved | declined | other.
// null = no tab of its own (no status yet, or a neutral status that is not
// literally "Other"): such a policy is on All only. A declined one is also
// what puts a policy on the Delinquent tab without waiting for the client's
// report.
// THE "OTHER" TAB IS THE STATUS "OTHER" AND NOTHING ELSE (2026-12-16). It used
// to collect every neutral status -- "Cancelled" (key refund_request) and the
// four retired ones -- so the tab named Other listed statuses that were not.
const finalGroup = (key) => (!key ? null
  : PAID_KEYS.includes(key) ? 'approved'
    : key === 'other' ? 'other'
      : NEUTRAL_KEYS.includes(key) ? null : 'declined');
const DECLINED_KEYS = [...FINAL_STATUSES.map(s => s.key), 'insufficient', 'declined'].filter(k => finalGroup(k) === 'declined');
const labelOf = (step, key) =>
  ((step === 'final' ? FINAL_STATUSES : FU_RESULTS).find(r => r.key === key) || {}).label
  || (step === 'final' && LEGACY_FINAL[key]) || key;

// A report row -> a 1st Monthly Status key. Approved wins on the status word;
// a decline is named by its reason; a reason this list does not know is
// 'other' (the caller keeps the processor's own text in the note).
function finalKeyFromFile(approvalStatus, reason) {
  const st = String(approvalStatus || '').trim().toLowerCase();
  const why = String(reason || '').trim().toLowerCase();
  if (st === 'approved' || (!st && why === 'approved')) return 'approved';
  const hit = FINAL_STATUSES.find(s => s.match && why.startsWith(s.match));
  return hit ? hit.key : 'other';
}
const validResult = (step, key) =>
  (step === 'final' ? FINAL_STATUSES : FU_RESULTS).some(r => r.key === key);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CANCELLED = ['cancelled', 'compliance_cancelled'];
// Policies that can still have a first monthly: sold and standing, or already
// cancelled (shown so the sheet's Status column is complete; nothing is due).
const LIST_STATUSES = ['closed_won', 'open', 'pending_review', ...CANCELLED];

// 'YYYY-MM-DD' +/- n days, as a string. UTC maths on a bare date is exact.
const addDays = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

// The state of every step of one policy on `today`.
//   done     -- logged
//   na       -- not needed: the customer already agreed, or the policy is cancelled
//   upcoming -- its day has not come
//   due      -- inside its window and not logged: call now
//   missed   -- its window passed without a call
// A follow-up's window runs from its own day up to the day before the next
// one's; the last one runs through the monthly date itself. The final status
// is due from the monthly date on, and never "missed" -- it is still owed.
function stepStates(monthlyDate, done, today, saleStatus, followUps = FOLLOW_UPS) {
  const out = {};
  if (!ISO_DAY.test(String(monthlyDate || ''))) {
    stepsOf(followUps).forEach(s => { out[s] = { state: done[s] ? 'done' : 'na', due: null }; });
    return out;
  }
  const cancelled = CANCELLED.includes(saleStatus);
  // A payment already approved (by hand or from an uploaded report) makes the
  // calls that were still to come pointless.
  let agreed = PAID_KEYS.includes(done.final?.result);
  followUps.forEach((f, i) => {
    const due = addDays(monthlyDate, -f.days);
    const next = followUps[i + 1];
    const windowEnd = next ? addDays(monthlyDate, -next.days - 1) : monthlyDate;
    let state;
    if (done[f.step]) state = 'done';
    else if (agreed || cancelled) state = 'na';
    else if (today < due) state = 'upcoming';
    else if (today <= windowEnd) state = 'due';
    else state = 'missed';
    out[f.step] = { state, due };
    if (done[f.step]?.result === 'agreed') agreed = true;
  });
  out.final = {
    due: monthlyDate,
    state: done.final ? 'done' : cancelled ? 'na' : today >= monthlyDate ? 'due' : 'upcoming',
  };
  return out;
}
const needsAction = (states) => Object.values(states).some(s => s.state === 'due');

const SALE_COLS = 'id, customer_name, customer_phone, client_name, status, sale_date, reference_no, policy_number, company_id, monthly_date:form_data->>Monthly_Date';

// Every policy in [from, to], with its steps. `by` says which date the window
// bounds: 'monthly' (the first monthly date -- the default list and the daily
// reminder) or 'policy' (the sale date -- what the screen's date boxes filter).
// clients: null = every client; [] = nothing (never an unfiltered query).
async function listFirstMonthly({ clients = null, from, to, today, client = '', search = '', by = 'monthly', followUps = null }) {
  if (Array.isArray(clients) && clients.length === 0) return [];
  const fus = followUps || await loadFollowUps();
  const steps_ = stepsOf(fus);
  const dateCol = by === 'policy' ? 'sale_date' : 'form_data->>Monthly_Date';
  // One page of 1,000. The first page also counts the list, so the pages after
  // it are read side by side instead of one after another.
  const pageOf = (p, counted) => {
    let q = excludePostDate(supabaseAdmin.from('sales').select(SALE_COLS, counted ? { count: 'exact' } : undefined))
      .in('status', LIST_STATUSES)
      .gte(dateCol, from).lte(dateCol, to);
    if (Array.isArray(clients)) q = q.in('client_name', clients);
    if (client) q = q.eq('client_name', client);
    if (search) {
      const digits = search.replace(/\D/g, '');
      const safe = search.replace(/[%,()"\\]/g, ' ').trim();
      if (digits.length >= 4 && digits.length === search.replace(/[\s()+.-]/g, '').length) q = q.ilike('customer_phone', `%${digits}%`);
      else if (safe) q = q.or(`customer_name.ilike.%${safe}%,reference_no.ilike.%${safe}%,policy_number.ilike.%${safe}%`);
    }
    return q.order(dateCol, { ascending: true }).order('id', { ascending: true })
      .range(p * 1000, p * 1000 + 999);
  };
  const first = await pageOf(0, true);
  if (first.error) throw new Error(first.error.message);
  const sales = [...(first.data || [])];
  if (sales.length === 1000) {
    const pages = Math.min(10, Math.ceil((first.count || 0) / 1000));
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => pageOf(i + 1, false)));
    for (const r of rest) {
      if (r.error) throw new Error(r.error.message);
      sales.push(...(r.data || []));
    }
  }
  // A free-text Monthly_Date ("15th") sorts inside an ISO range by accident.
  const rows = sales.filter(s => ISO_DAY.test(String(s.monthly_date || '')));

  const stepsBy = {};
  const ids = rows.map(r => r.id);
  const idChunks = [];
  for (let i = 0; i < ids.length; i += 200) idChunks.push(ids.slice(i, i + 200));
  const stepChunks = await Promise.all(idChunks.map(c => supabaseAdmin.from('first_monthly_steps').select('*').in('sale_id', c)));
  for (const { data, error } of stepChunks) {
    if (error) throw new Error(error.message);
    (data || []).forEach(s => { (stepsBy[s.sale_id] = stepsBy[s.sale_id] || {})[s.step] = s; });
  }

  return rows.map(r => {
    const done = stepsBy[r.id] || {};
    const states = stepStates(r.monthly_date, done, today, r.status, fus);
    const steps = {};
    steps_.forEach(s => {
      const d = done[s];
      steps[s] = {
        ...states[s],
        result: d?.result || null,
        result_label: d ? labelOf(s, d.result) : null,
        note: d?.note || null,
        agent_id: d?.agent_id || null,
        done_at: d?.done_at || null,
        // 'file' = filled from an uploaded report, not typed by an agent.
        source: d ? (d.source || 'agent') : null,
      };
    });
    // A CANCELLED policy with a declined first monthly is nobody's call: there
    // is no policy left to collect for. It keeps its line on "All" (the sheet's
    // record) and leaves the Declined tab, the same rule that keeps it off the
    // Delinquent list. Approved / Other are records, not call lists: unchanged.
    const group = finalGroup(done.final?.result);
    return {
      ...r, steps, needs_action: needsAction(states),
      group: group === 'declined' && CANCELLED.includes(r.status) ? null : group,
    };
  });
}

// first_monthly_steps keeps ONE row per (sale, step); this log keeps every
// write, so the policy History can show "Insufficient funds -> Approved"
// instead of only the latest (mig 364). Never blocks the write it records: a
// missing table (backend ahead of 364) or any other error is swallowed.
async function logSteps(entries) {
  const rows = (entries || []).filter(e => e && e.sale_id && e.step && e.new_result);
  try {
    for (let i = 0; i < rows.length; i += 300) {
      const { error } = await supabaseAdmin.from('first_monthly_step_log').insert(rows.slice(i, i + 300));
      if (error) return;
    }
  } catch (_) { /* a lost history line must never fail an upload or a call log */ }
}

module.exports = {
  logSteps,
  FOLLOW_UPS, STEPS, FU_RESULTS, FINAL_STATUSES, LIST_STATUSES, PAID_KEYS, DECLINED_KEYS,
  DEFAULT_DAYS, MAX_FOLLOW_UPS, buildFollowUps, cleanDays, loadFollowUps, stepsOf, stepLabel, finalGroup,
  labelOf, validResult, finalKeyFromFile, addDays, stepStates, needsAction, listFirstMonthly,
};
