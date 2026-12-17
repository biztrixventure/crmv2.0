// ============================================================================
// saleCopyFields.js — the catalog of copyable sale fields + the builder that
// turns a copy PRESET into a clipboard string. Shared by the drawer's copy
// buttons and the preset editor, so "what can be copied" has ONE source.
//
// A preset = { id, name, sep, fields:[fieldKey,...] }. Clicking its button emits
// each field's value in order, joined by the chosen separator (default TAB, so a
// paste into one spreadsheet cell spreads across columns).
// ============================================================================

const SALE_LABEL = {
  open: 'Pending', sold: 'Sold', cancelled: 'Cancelled', follow_up: 'Follow Up',
  closed_won: 'Approved', closed_lost: 'Lost', pending_review: 'In Review', needs_revision: 'Needs Revision',
};

const CANCELLED = new Set(['cancelled', 'compliance_cancelled']);

// form_data getter: first non-empty of the given keys.
const gd = (fd, ...keys) => { for (const k of keys) { const v = fd?.[k]; if (v != null && String(v).trim() !== '') return String(v).trim(); } return ''; };
const asDate = (v) => { if (!v) return ''; const d = new Date(v); return isNaN(d) ? '' : d.toISOString().slice(0, 10); };
const planYearsOf = (fd) => { const m = String(gd(fd, 'PlanDuration')).match(/(\d+)/); return m ? parseInt(m[1], 10) : null; };
const maturityOf = (sale, fd) => {
  const yrs = planYearsOf(fd);
  if (!sale.sale_date || !yrs) return '';
  const d = new Date(String(sale.sale_date).slice(0, 10) + 'T00:00:00');
  if (isNaN(d)) return '';
  d.setFullYear(d.getFullYear() + yrs);
  return d.toISOString().slice(0, 10);
};
// ── sheet-style helpers (the TMC sheet, and any other that wants them) ───────
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 2026-12-09 -> 9-Dec-2026. String arithmetic: new Date('2026-12-09') is UTC
// midnight and prints as the 8th in any zone west of Greenwich.
const dmy = (v) => {
  const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m && MONTHS[+m[2] - 1] ? `${+m[3]}-${MONTHS[+m[2] - 1]}-${m[1]}` : '';
};
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[^0-9.-]/g, '')); return Number.isFinite(n) ? n : null; };
const usd = (n) => (n == null ? '' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const monthlyOf = (s, fd) => num(s.monthly_payment ?? gd(fd, 'SaleMonthlyPayment'));
// How many MONTHS the customer pays for: Payment_Duration "24 Months" -> 24.
// "Monthly Plan" / "Paid In Full" carry no number -> null (the cells stay blank).
const payMonthsOf = (fd) => { const m = gd(fd, 'Payment_Duration').match(/(\d+)\s*month/i); return m ? parseInt(m[1], 10) : null; };
const trimNum = (n) => String(Math.round(n * 100) / 100);
const clientOf = (s, fd) => s.client_name || gd(fd, 'SaleClient');
// A sheet says "Closed" for a sale compliance approved; everything else as usual.
const sheetStatus = (s) => (s.status === 'closed_won' ? 'Closed'
  : s.status === 'compliance_cancelled' ? 'Cancelled' : (SALE_LABEL[s.status] || s.status || ''));

const nameOf = (sale, fd) => sale.customer_name || [gd(fd, 'FirstName'), gd(fd, 'LastName')].filter(Boolean).join(' ');

// ── the catalog. `fin: true` = only emitted when the viewer has financial access.
// `get(sale, formData) → value`. Keep keys STABLE — presets store these keys.
export const SALE_COPY_FIELDS = [
  { key: 'sale_date',     label: 'Sale Date',        get: (s, fd) => String(s.sale_date || gd(fd, 'SaleDate') || '').slice(0, 10) },
  { key: 'cli',           label: 'CLI / Phone',      get: (s, fd) => s.customer_phone || gd(fd, 'Phone', 'cli_number', 'customer_phone') },
  { key: 'phone2',        label: 'Phone 2',          get: (s, fd) => s.customer_phone_2 || gd(fd, 'Phone2') },
  { key: 'client',        label: 'Client / Project', get: (s, fd) => s.client_name || gd(fd, 'SaleClient') },
  { key: 'status',        label: 'Status',           get: (s) => SALE_LABEL[s.status] || s.status || '' },
  { key: 'post_date',     label: 'Post Date',        get: (s) => asDate(s.charge_at) },
  { key: 'maturity',      label: 'Maturity Date',    get: (s, fd) => maturityOf(s, fd) },
  { key: 'name',          label: 'Customer Name',    get: (s, fd) => nameOf(s, fd) },
  { key: 'zip',           label: 'ZIP',              get: (s, fd) => gd(fd, 'Zip') },
  { key: 'city',          label: 'City',             get: (s, fd) => gd(fd, 'City') },
  { key: 'state',         label: 'State',            get: (s, fd) => gd(fd, 'State') },
  { key: 'address',       label: 'Address',          get: (s, fd) => s.customer_address || gd(fd, 'Address') },
  { key: 'email',         label: 'Email',            get: (s, fd) => s.customer_email || gd(fd, 'Email') },
  { key: 'year',          label: 'Vehicle Year',     get: (s, fd) => s.car_year || gd(fd, 'CarYear') },
  { key: 'make',          label: 'Vehicle Make',     get: (s, fd) => s.car_make || gd(fd, 'CarMake') },
  { key: 'model',         label: 'Vehicle Model',    get: (s, fd) => s.car_model || gd(fd, 'CarModel') },
  { key: 'miles',         label: 'Miles',            get: (s, fd) => s.car_miles || gd(fd, 'Miles') },
  { key: 'vin',           label: 'VIN',              get: (s, fd) => s.car_vin || gd(fd, 'VIN') },
  { key: 'plan',          label: 'Plan',             get: (s) => s.plan || '' },
  { key: 'plan_duration', label: 'Plan Duration',    get: (s, fd) => gd(fd, 'PlanDuration') },
  // "24 Months" / "Monthly Plan" / "Paid In Full" -- how the plan is paid.
  { key: 'payment_duration', label: 'Payment Frequency / Duration', get: (s, fd) => gd(fd, 'Payment_Duration') },
  { key: 'monthly',       label: 'Monthly Amount',   fin: true, get: (s, fd) => s.monthly_payment || gd(fd, 'SaleMonthlyPayment') },
  { key: 'down',          label: 'Down Payment',     fin: true, get: (s, fd) => s.down_payment || gd(fd, 'SaleDownPayment') },
  { key: 'closer',        label: 'Closer Name',      get: (s) => s.closer_name || '' },
  { key: 'fronter',       label: 'Fronter / Employee', get: (s) => s.fronter_name || '' },
  // Company is enrichment, not a column: the list routes attach `companies`,
  // GET /sales/:id attaches both shapes. Read either, never sale.company_id —
  // a raw uuid in a spreadsheet cell helps nobody.
  { key: 'company',       label: 'Company',          get: (s) => s.company_name || s.companies?.name || '' },
  // Two numbers, two fields. `ref` is the CRM's own Reference No; the client's
  // Policy Number is `policy_number`. They were one "Policy / Ref #" field that
  // copied the policy number whenever a sale had one.
  { key: 'ref',           label: 'Reference #',      get: (s, fd) => s.reference_no || gd(fd, 'SaleReferenceNo') },
  { key: 'policy_number', label: 'Policy Number',    get: (s, fd) => s.policy_number || gd(fd, 'PolicyNumber') },
  // Blank while the policy is live; "Cancelled <date>" once it is not.
  { key: 'cancel_status', label: 'Cancellation Status', get: (s) => (CANCELLED.has(s.status)
    ? ['Cancelled', String(s.cancellation_date || '').slice(0, 10)].filter(Boolean).join(' ') : '') },
  { key: 'comments',      label: 'Comments',         get: (s) => s.compliance_note || '' },
  { key: 'created',       label: 'Created At',       get: (s) => asDate(s.created_at) },
  // ── sheet-style columns ───────────────────────────────────────────────────
  { key: 'sale_date_dmy', label: 'Sale Date (9-Dec-2026)', get: (s, fd) => dmy(s.sale_date || gd(fd, 'SaleDate')) },
  // The fronter's team lead; with no team, the fronter company's admin. Comes
  // from GET /sales/:id (`team_lead_name`) -- the list rows do not carry it.
  { key: 'team_lead',     label: 'Team Lead',        get: (s) => s.team_lead_name || '' },
  // "Alyson Aw" -> AW, "James Mtm" -> MTM. A one-word client is left as it is.
  { key: 'project_code',  label: 'Project code (AW / MTM)', get: (s, fd) => {
    const w = clientOf(s, fd).split(/\s+/).filter(Boolean);
    return w.length > 1 ? w[w.length - 1].toUpperCase() : (w[0] || '');
  } },
  // Client's first word + the plan family before the dash: "Alyson Express".
  { key: 'call_type',     label: 'Call Type (client + plan family)', get: (s, fd) => {
    const c = clientOf(s, fd).split(/\s+/).filter(Boolean)[0] || '';
    const plan = String(s.plan || gd(fd, 'SalePlan'));
    const fam = plan.includes('-') ? plan.split('-')[0].trim() : '';
    return [c, fam].filter(Boolean).join(' ');
  } },
  { key: 'pay_years',     label: 'Payment years (24 Months = 2)', get: (s, fd) => { const m = payMonthsOf(fd); return m ? trimNum(m / 12) : ''; } },
  { key: 'monthly_usd',   label: 'Monthly Amount ($)', fin: true, get: (s, fd) => usd(monthlyOf(s, fd)) },
  { key: 'yearly_usd',    label: 'Yearly Amount ($, monthly x 12)', fin: true, get: (s, fd) => { const m = monthlyOf(s, fd); return m == null ? '' : usd(m * 12); } },
  { key: 'total_usd',     label: 'Total Amount ($, monthly x months)', fin: true, get: (s, fd) => {
    const m = monthlyOf(s, fd); const n = payMonthsOf(fd);
    return m == null || !n ? '' : usd(m * n);
  } },
  { key: 'sheet_status',  label: 'Status (Closed / Cancelled)', get: (s) => sheetStatus(s) },
  { key: 'dp_comment',    label: 'Down payment as "DP$100"', fin: true, get: (s, fd) => { const d = num(s.down_payment ?? gd(fd, 'SaleDownPayment')); return d == null ? '' : `DP$${trimNum(d)}`; } },
  { key: 'blank',         label: '(blank column)',   get: () => '' },
];

export const FIELD_BY_KEY = Object.fromEntries(SALE_COPY_FIELDS.map(f => [f.key, f]));

export const COPY_SEPARATORS = [
  { key: 'tab',     label: 'Tab (spreadsheet row →)', ch: '\t' },
  { key: 'newline', label: 'New line (column ↓)',      ch: '\n' },
  { key: 'comma',   label: 'Comma',                    ch: ', ' },
  { key: 'pipe',    label: 'Pipe |',                   ch: ' | ' },
  { key: 'space',   label: 'Space',                    ch: ' ' },
];
const SEP_CH = Object.fromEntries(COPY_SEPARATORS.map(s => [s.key, s.ch]));

// The built-in "Silverton" format = the exact 29-column sheet layout that used to
// be hardcoded, so behaviour is unchanged until a manager makes their own presets.
export const DEFAULT_PRESET = {
  id: 'silverton', name: 'Silverton', sep: 'tab',
  fields: [
    'sale_date', 'cli', 'client', 'status', 'post_date', 'maturity', 'blank', // Payment Status (not stored)
    'name', 'zip', 'year', 'make', 'model', 'miles', 'plan_duration', 'monthly', 'down', 'vin',
    'closer', 'fronter', 'address', 'city', 'state',
    'blank', 'blank', 'blank', 'blank',                                       // Payment Method, Card #, CVV, Expiry (not stored)
    'email', 'ref', 'comments',
  ],
};

// Build the clipboard string for a preset. `canFinancial` blanks $ fields when off.
export function buildCopyString(preset, sale, formData, canFinancial) {
  const fd = formData || {};
  const sep = SEP_CH[preset?.sep] ?? '\t';
  return (preset?.fields || []).map(k => {
    const f = FIELD_BY_KEY[k];
    if (!f) return '';
    if (f.fin && !canFinancial) return '';
    let v = '';
    try { v = f.get(sale, fd); } catch { v = ''; }
    return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  }).join(sep);
}

// Normalize whatever is stored in config into a clean preset array.
export function readPresets(config) {
  const raw = config?.['copy_presets.sale'];
  if (!Array.isArray(raw) || !raw.length) return [DEFAULT_PRESET];
  return raw
    .filter(p => p && typeof p === 'object' && Array.isArray(p.fields))
    // A key this build does not know becomes a BLANK column, never a dropped
    // one: dropping it shifts every later value one cell left in the sheet.
    .map((p, i) => ({ id: p.id || `preset_${i}`, name: p.name || `Copy ${i + 1}`, sep: p.sep || 'tab', fields: p.fields.map(k => (FIELD_BY_KEY[k] ? k : 'blank')) }));
}
