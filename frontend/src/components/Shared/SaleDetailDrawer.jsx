import { useEffect, useState } from 'react';
import { AlertTriangle, DollarSign, RefreshCw } from 'lucide-react';
import { SmartText, BalancedText } from '../UI';
import SaleStatusBadge from '../UI/SaleStatusBadge';
import client from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { useCardConfirmation, paymentView } from '../../hooks/useCardConfirmation';
import { useFocus } from '../../contexts/FocusContext';
import { useIsMobile } from '../../hooks/useIsMobile';
import DrawerShell from './DrawerShell';
import SaleEssentials from './SaleEssentials';
import { fmtSaleDate } from '../../utils/timezone';
import { salePaidTenure } from '../../utils/saleTenure';
import ResellModal from '../Closer/ResellModal';
import CustomerTimeline from './CustomerTimeline';
import NumberRiskCheck from './NumberRiskCheck';
import ReassignOwnership from './ReassignOwnership';
import { useDrawerLayout } from '../../hooks/useDrawerLayout';
import { useCancellationReasons } from '../../hooks/useCancellationReasons';
import { usePostDateFailReasons } from '../../hooks/usePostDateFailReasons';
import SaleCopyBar from './SaleCopyBar';
import DialerBadge from './DialerBadge';

const SALE_BADGE = {
  open: 'info', sold: 'success', cancelled: 'error', follow_up: 'warning',
  closed_won: 'success', closed_lost: 'error',
  pending_review: 'warning', needs_revision: 'error',
};
const SALE_LABEL = {
  open: 'Pending', sold: 'Sold', cancelled: 'Cancelled', follow_up: 'Follow Up',
  closed_won: 'Approved', closed_lost: 'Lost',
  pending_review: 'In Review', needs_revision: 'Needs Revision',
};
// Per-status tint for the multi-sale tab strip (bg/color).
const TAB_TINT = {
  closed_won: { bg: 'color-mix(in srgb, var(--color-success-500) 16%, transparent)', c: 'var(--color-success-700)' }, sold: { bg: 'color-mix(in srgb, var(--color-success-500) 16%, transparent)', c: 'var(--color-success-700)' },
  pending_review: { bg: 'color-mix(in srgb, var(--color-warning-500) 16%, transparent)', c: 'var(--color-warning-700)' }, needs_revision: { bg: 'color-mix(in srgb, var(--color-error-500) 16%, transparent)', c: 'var(--color-error-700)' },
  cancelled: { bg: 'color-mix(in srgb, var(--color-error-500) 16%, transparent)', c: 'var(--color-error-700)' }, closed_lost: { bg: 'color-mix(in srgb, var(--color-error-500) 16%, transparent)', c: 'var(--color-error-700)' },
  open: { bg: 'color-mix(in srgb, var(--color-info-500) 16%, transparent)', c: 'var(--color-info-700)' }, follow_up: { bg: 'color-mix(in srgb, var(--color-warning-500) 16%, transparent)', c: 'var(--color-warning-700)' },
  _default: { bg: 'var(--color-surface-hover)', c: 'var(--color-text-secondary)' },
};

const SKIP_KEYS = new Set([
  'customer_name', 'customer_phone', 'customer_email', 'customer_address',
  'FirstName', 'LastName', 'Phone', 'Phone2', 'Email', 'Address', 'City', 'State', 'Zip',
  // Vehicle fields already shown in the "Vehicle info" section (from typed
  // columns). List BOTH the CarXxx aliases AND the actual stored keys (VIN,
  // Miles) so they don't ALSO render as free-form "Additional info" rows —
  // otherwise VIN/Miles appear twice (and, if the column is stale, mismatched).
  'CarYear', 'CarMake', 'CarModel', 'CarMiles', 'CarVin',
  'VIN', 'Vin', 'vin', 'Miles', 'Mileage',
  'SaleDisposition',
  // Internal/derived keys we never want to render as free-form rows.
  'manual_entry_by', 'cli_number', 'transfer_date', 'last_redial_at', 'state_abbr',
]);

// Safely stringify a form_data value — objects become JSON strings so we
// never render "[object Object]" by accident.
const renderVal = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch { return ''; }
  }
  return String(v);
};

// Reference / policy / code-like fields are identifiers whose casing is
// meaningful — always show them uppercase (e.g. MBH4220SBN), even on legacy
// rows whose form_data was stored title-cased before the storage fix.
const REF_KEY_RE = /(reference|ref[_ ]?no|refno|policy|\bcode\b|sku|vin)/i;
const displayFieldValue = (key, v) => {
  const s = renderVal(v);
  return REF_KEY_RE.test(String(key)) ? s.toUpperCase() : s;
};

// A label/value pair. At 390px the old version could not lay out: the label was
// flex-shrink-0 and the value had no min-width, so a long VIN or address pushed
// the row wider than the panel and clipped. The label may now shrink, the value
// may wrap, and the gap tightens on small screens.
const Row = ({ label, value, mono = false, highlight }) => {
  if (!value && value !== 0) return null;
  return (
    <div className="flex justify-between items-start gap-2 sm:gap-4 py-2"
      style={{ borderBottom: '1px solid var(--color-border)' }}>
      <span className="text-[11px] sm:text-xs font-semibold text-text-secondary uppercase tracking-wide flex-shrink min-w-0">{label}</span>
      <span className={`text-sm text-right min-w-0 break-words ${mono ? 'font-mono' : ''} ${highlight ? 'font-bold' : 'text-text'}`}
        style={highlight ? { color: highlight } : undefined}>{value}</span>
    </div>
  );
};

// A timestamptz in the viewer's own timezone. charge_at / post_dated_at are
// INSTANTS, not the zone-free DATE that sale_date is, so they must not be
// formatted by slicing the ISO string.
const fmtInstant = (v) => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString([], {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
};

const Section = ({ title, children }) => (
  <div className="mb-4 sm:mb-5">
    {/* mt-0 mb-2, not `m-0 mb-2` — the global `p { margin: 12px 0 }` has to be
        cancelled, but `m-0` and `mb-2` are the same specificity, so which wins
        depends on Tailwind's emit order rather than on intent. */}
    <p className="text-xs font-bold uppercase tracking-widest mt-0 mb-2"
      style={{ color: 'var(--color-primary-600)' }}>{title}</p>
    <div className="rounded-xl px-3 sm:px-4 py-1"
      style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
      {children}
    </div>
  </div>
);

export default function SaleDetailDrawer({ sale: saleProp, onClose, onResold }) {
  // Close animation, Esc, the scrim and the portal all belong to DrawerShell
  // now — this component is the sale's CONTENT, not its chrome.
  const { user, hasPermission, isReadOnly, roFlag } = useAuth();
  const { sections } = useDrawerLayout('sale');
  // Reason keys → readable labels (same catalog the cancel modals use).
  const { labelOf: reasonLabelOf } = useCancellationReasons();
  // Failed-charge reason keys → labels (post_date_fail_reasons catalog).
  const { labelOf: postDateFailLabel } = usePostDateFailReasons();

  // Did we get here by tapping a sale-review notification, on a phone? If so
  // the drawer opens straight onto the essentials view — the recipient tapped
  // "a sale is waiting", and the eight identifying fields are what answers
  // that on a 390px screen; the full record is one tap away.
  //
  // Read here rather than threaded down from six call sites: the intent is a
  // property of HOW the record was opened, which the shells would only have
  // had to forward unchanged through every one of them.
  const { focus } = useFocus();
  const isMobile = useIsMobile();
  const openedFromDeepLink = !!focus
    && focus.kind === 'sale'
    && focus.open === 'drawer'
    && saleProp?.id != null
    && String(focus.id) === String(saleProp.id);
  // Item 5.1 — bundle-sibling navigation: clicking a sibling swaps the viewed
  // sale locally (the parent still owns open/close via the prop). Every data
  // effect below keys on sale.id, so chain/lifetime/group refetch on swap.
  const [viewSale, setViewSale] = useState(null);
  useEffect(() => { setViewSale(null); }, [saleProp?.id]);
  const sale = viewSale || saleProp;
  // Card confirmation: compliance + superadmin (the support desk has its own screen).
  // Above the early return below: a hook must run on every render.
  const canSeeCard = ['superadmin', 'compliance_manager'].includes(user?.role);
  const card = useCardConfirmation(canSeeCard && sale?.id ? `sales/${sale.id}/card-confirmation` : '');
  const payView = paymentView(card.confirmation);
  const openSibling = (id) => {
    client.get(`sales/${id}`)
      .then(r => { if (r.data?.sale) setViewSale(r.data.sale); })
      .catch(() => { /* permission/404 — stay on the current sale */ });
  };
  const [resellOpen, setResellOpen]       = useState(false);
  const [enabledStatuses, setEnabledStatuses] = useState(null);
  // Resell chain — fetched on open when this sale carries an
  // original_sale_id OR has been resold into another row. Walk both
  // directions: original_sale_id chain backward + any row whose
  // original_sale_id points at us forward. Result: a linear timeline
  // ordered by sale_date so the auditor sees lifetime customer history.
  const [chain, setChain] = useState([]);
  // Lifetime customer rollup — fetched when the sale has a customer_uuid
  // (mig 079 backfilled it). Surfaces cross-company activity from the
  // /sales/lifetime/by-phone endpoint, role-scoped server-side.
  const [lifetime, setLifetime] = useState(null);
  // FIX 4 — multi-vehicle bundle siblings (shared sale_group_id, mig 165).
  const [groupSiblings, setGroupSiblings] = useState([]);
  // Every failed charge on this post-date (mig 221, append-only).
  const [chargeAttempts, setChargeAttempts] = useState([]);
  // The company of the closer and of the fronter. A list row does not carry
  // them, so the single-sale read is asked once per opened sale.
  const [peopleCo, setPeopleCo] = useState({});
  useEffect(() => {
    setPeopleCo({});
    if (!sale?.id || sale.closer_company_name !== undefined) return;
    let off = false;
    client.get(`sales/${sale.id}`)
      .then(r => {
        const s = r.data?.sale;
        if (!off && s) setPeopleCo({ closer: s.closer_company_name || null, fronter: s.fronter_company_name || null });
      })
      .catch(() => { /* the names show without a company */ });
    return () => { off = true; };
  }, [sale?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setGroupSiblings([]);
    if (!sale?.id) return;
    // The row may come from a caller that doesn't select sale_group_id, so ask
    // the endpoint regardless — it returns [] instantly for ungrouped sales.
    let cancelled = false;
    client.get(`sales/${sale.id}/group`)
      .then(r => { if (!cancelled) setGroupSiblings(r.data?.siblings || []); })
      .catch(() => { /* pre-mig-165 or no access — section just hides */ });
    return () => { cancelled = true; };
  }, [sale?.id]);

  // Pull resell.enabled_statuses once so the button hides for statuses the
  // superadmin has disabled. Falls back to a safe default when offline.
  useEffect(() => {
    if (!sale) return;
    client.get('business-config')
      .then(r => setEnabledStatuses(r.data?.config?.['resell.enabled_statuses'] || null))
      .catch(() => setEnabledStatuses(null));
  }, [sale?.id]);

  // Resell chain fetch — only runs when this sale is part of one.
  useEffect(() => {
    if (!sale) { setChain([]); return; }
    if (!sale.is_resell && !sale.original_sale_id) {
      // Could still be the ORIGINAL with resells off it; do a forward check.
    }
    let cancelled = false;
    // Use the existing compliance sales endpoint for cross-company visibility;
    // any user inside the drawer already has read access to this sale's
    // company, so the role-scoped endpoint is the safe shared fallback.
    const rootId = sale.original_sale_id || sale.id;
    client.get(`sales/${rootId}/chain`).then(r => {
      if (cancelled) return;
      setChain(Array.isArray(r.data?.chain) ? r.data.chain : []);
    }).catch(() => { /* endpoint optional; silent fallback */ });
    return () => { cancelled = true; };
  }, [sale?.id, sale?.original_sale_id]);

  // Failed-charge history for a post-date. Only fetched when the sale carries
  // the mig-221 origin marker, so a normal sale costs no round-trip. This is
  // where compliance reads WHY a card keeps not going through — that reason
  // used to exist nowhere at all.
  useEffect(() => {
    if (!sale?.id || !sale?.post_dated_at) { setChargeAttempts([]); return; }
    let cancelled = false;
    client.get(`sales/${sale.id}/charge-attempts`)
      .then(r => { if (!cancelled) setChargeAttempts(r.data?.attempts || []); })
      .catch(() => { /* pre-mig-221 — the section just hides */ });
    return () => { cancelled = true; };
  }, [sale?.id, sale?.post_dated_at]);

  // Lifetime customer fetch — by phone so cross-company sales surface even
  // when this user has never seen the other rows directly. Server-side
  // role scoping ensures the response is already permission-filtered.
  useEffect(() => {
    if (!sale?.customer_phone) { setLifetime(null); return; }
    let cancelled = false;
    client.get(`sales/lifetime/by-phone/${encodeURIComponent(sale.customer_phone)}`)
      .then(r => { if (!cancelled) setLifetime(r.data || null); })
      .catch(() => { /* silent */ });
    return () => { cancelled = true; };
  }, [sale?.id, sale?.customer_phone]);

  if (!sale) return null;

  // A person's row: the name, and under it the company they work for.
  const person = (name, company) => (company
    ? <span className="inline-flex flex-col items-end"><span>{name}</span><span className="text-xs text-text-tertiary">{company}</span></span>
    : name);

  // Closer-side roles only — fronters never see this button per privacy spec.
  const closerSide = ['closer', 'closer_manager', 'company_admin', 'operations_manager', 'compliance_manager', 'superadmin', 'readonly_admin'].includes(user?.role);
  const fallback = ['cancelled', 'compliance_cancelled', 'closed_won', 'sold', 'closed_lost', 'expired'];
  const eligible = (enabledStatuses ?? fallback).includes(sale.status);
  const showResell = !isReadOnly && closerSide && eligible && !sale.is_resell; // can't resell a resell row directly — use the new sale instead

  const fd = sale.form_data || {};
  // Same safe filter the transfer drawer uses — object values never leak.
  const extraFields = Object.entries(fd).filter(
    ([k, v]) => !SKIP_KEYS.has(k)
      && v !== null && v !== undefined && String(v).trim() !== ''
      && typeof v !== 'object'
  );

  const hist = Array.isArray(sale.edit_history) ? sale.edit_history : [];

  // ── Field renderers, keyed by the field ids the SuperAdmin sees in
  // Business Rules → Drawer Layout. Rendering is keyed by field id (NOT by a
  // hardcoded section), so a field appears in whatever section the SuperAdmin
  // placed it — including after dragging it between sections. Each entry is a
  // <Row> or null (null = empty value or not permitted). Financial fields keep
  // their permission gate no matter which section they're moved into.
  const canFinancial = hasPermission('view_financial_data') && roFlag('view_financial_data');
  // Who may build/edit the copy-button presets (stored in business_config).
  const canManageCopy = ['superadmin', 'compliance_manager', 'company_admin', 'operations_manager'].includes(user?.role);

  const FIELD = {
    name:    <Row key="name"    label="Name"  value={sale.customer_name} />,
    phone:   sale.customer_phone ? <Row key="phone" label="Phone" value={
               <span className="inline-flex items-center gap-2 justify-end flex-wrap">{sale.customer_phone}<NumberRiskCheck phone={sale.customer_phone} /></span>
             } /> : null,
    phone_2: sale.customer_phone_2 ? <Row key="phone_2" label="Phone 2" value={sale.customer_phone_2} /> : null,
    email:   sale.customer_email   ? <Row key="email"   label="Email"   value={sale.customer_email} /> : null,
    address: sale.customer_address ? <Row key="address" label="Address" value={sale.customer_address} /> : null,
    year:    sale.car_year  ? <Row key="year"  label="Year"  value={sale.car_year} /> : null,
    make:    sale.car_make  ? <Row key="make"  label="Make"  value={sale.car_make} /> : null,
    model:   sale.car_model ? <Row key="model" label="Model" value={sale.car_model} /> : null,
    // The car_miles column is not filled; the form keeps it in form_data.Miles.
    miles:   (() => {
      const raw = sale.car_miles ?? fd.Miles ?? fd.Mileage ?? fd.CarMiles;
      if (raw === null || raw === undefined || String(raw).trim() === '') return null;
      const n = Number(String(raw).replace(/,/g, '').trim());
      return <Row key="miles" label="Miles" value={Number.isFinite(n) ? n.toLocaleString() : String(raw)} />;
    })(),
    vin:     sale.car_vin   ? <Row key="vin"   label="VIN"   value={sale.car_vin} mono /> : null,
    client:  sale.client_name ? <Row key="client" label="Client" value={sale.client_name} /> : null,
    plan:    sale.plan        ? <Row key="plan"   label="Plan"   value={sale.plan} /> : null,
    sale_date: sale.sale_date ? <Row key="sale_date" label="Sale Date" value={fmtSaleDate(sale.sale_date)} /> : null,
    status:  <Row key="status" label="Status" value={SALE_LABEL[sale.status] || sale.status} />,
    cancellation_date: sale.cancellation_date ? <Row key="cancellation_date" label="Cancellation Date" value={fmtSaleDate(sale.cancellation_date)} highlight="var(--color-error-600, var(--color-error-600))" /> : null,
    // How long the customer kept paying (sale date → cancellation date). Only
    // meaningful once a cancel date is set; hidden otherwise.
    paid_for: (() => { const t = salePaidTenure(sale); return t ? <Row key="paid_for" label="Paid For" value={<span className="inline-flex items-center gap-1.5">{t.label}<span className="text-[11px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: 'color-mix(in srgb, var(--color-warning-500) 16%, transparent)', color: 'var(--color-warning-700)' }}>{t.monthsFloat}mo</span></span>} highlight="var(--color-warning-700)" /> : null; })(),
    cancellation_reason: sale.cancellation_reason_key ? <Row key="cancellation_reason" label="Cancellation Reason" value={reasonLabelOf(sale.cancellation_reason_key)} highlight="var(--color-error-600, var(--color-error-600))" /> : null,
    closer_disposition: sale.closer_disposition ? <Row key="closer_disposition" label="Closer Disposition" value={sale.closer_disposition} highlight="var(--color-primary-600)" /> : null,
    monthly_payment:  (canFinancial && sale.monthly_payment)  ? <Row key="monthly_payment" label="Monthly Payment" value={`$${Number(sale.monthly_payment).toLocaleString()}/mo`} highlight="var(--color-success-600)" /> : null,
    down_payment:     (canFinancial && sale.down_payment)     ? <Row key="down_payment" label="Down Payment" value={`$${Number(sale.down_payment).toLocaleString()}`} /> : null,
    payment_due_note: (canFinancial && sale.payment_due_note) ? <Row key="payment_due_note" label="Due Note" value={sale.payment_due_note} /> : null,
    closer:  sale.closer_name  ? <Row key="closer"  label="Closer"  value={person(sale.closer_name, sale.closer_company_name ?? peopleCo.closer)} /> : null,
    fronter: sale.fronter_name ? <Row key="fronter" label="Fronter" value={person(sale.fronter_name, sale.fronter_company_name ?? peopleCo.fronter)} /> : null,
    created: <Row key="created" label="Created" value={new Date(sale.created_at).toLocaleString()} />,
    updated: (sale.updated_at && sale.updated_at !== sale.created_at) ? <Row key="updated" label="Updated" value={new Date(sale.updated_at).toLocaleString()} /> : null,
    submitted_for_review: sale.submitted_for_review_at ? <Row key="submitted_for_review" label="Submitted for Review" value={new Date(sale.submitted_for_review_at).toLocaleString()} /> : null,
    compliance_reviewed:  sale.compliance_reviewed_at  ? <Row key="compliance_reviewed"  label="Compliance Reviewed"  value={new Date(sale.compliance_reviewed_at).toLocaleString()} /> : null,
  };

  // Default field order per section (used when a section has no configured
  // fields[] — i.e. older configs or untouched sections).
  const DEFAULT_FIELDS = {
    customer:  ['name', 'phone', 'phone_2', 'email', 'address'],
    vehicle:   ['year', 'make', 'model', 'miles', 'vin'],
    sale_info: ['client', 'plan', 'sale_date', 'status', 'cancellation_date', 'paid_for', 'cancellation_reason', 'closer_disposition'],
    financial: ['monthly_payment', 'down_payment', 'payment_due_note'],
    people:    ['closer', 'fronter'],
    timeline:  ['created', 'updated', 'submitted_for_review', 'compliance_reviewed'],
  };

  // The ordered, visible {id,label} for a section: the SuperAdmin's configured
  // fields[] when present, else the catalog default. label drives the row title
  // for dragged-in dynamic (form-builder) fields.
  const sectionFields = (s) => {
    if (Array.isArray(s.fields) && s.fields.length) {
      return [...s.fields].filter(f => f.visible !== false)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(f => ({ id: f.id, label: f.label }));
    }
    return (DEFAULT_FIELDS[s.id] || []).map(id => ({ id }));
  };

  // The fixed strips that sit between the header and the scrolling body.
  // Grouped into one node and handed to DrawerShell as `chrome`, so the
  // compact view can drop all of them together instead of each one needing to
  // know whether it is currently wanted.
  const chrome = (
    <>
        {/* Status bar */}
        <div className="flex items-center gap-2 sm:gap-3 px-3 sm:px-5 py-2.5 sm:py-3 flex-shrink-0 flex-wrap"
          style={{ borderBottom: '1px solid var(--color-border)', backgroundColor: 'var(--color-bg-secondary)' }}>
          <SaleStatusBadge sale={sale} size="md" />
          {sale.is_resell && (
            <span className="text-[11px] sm:text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded inline-flex items-center gap-1"
              style={{ backgroundColor: 'var(--color-primary-100, color-mix(in srgb, var(--color-primary) 16%, transparent))', color: 'var(--color-primary-700, #4338ca)' }}>
              <RefreshCw size={10} /> Resell{sale.resell_intent ? ` · ${sale.resell_intent}` : ''}
            </span>
          )}
          {sale.reference_no && (
            <span className="text-xs font-mono text-text-tertiary">#{String(sale.reference_no).toUpperCase()}</span>
          )}
          {/* Spelled out here — product AND box — because this is the detail
              view. Reads "Manual" for a sale nobody dialled. */}
          <DialerBadge record={sale} />
          <span className="text-xs text-text-tertiary ml-auto">
            {new Date(sale.created_at).toLocaleString()}
          </span>
          {showResell && (
            <button
              type="button"
              onClick={() => setResellOpen(true)}
              className="inline-flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-full transition-all hover:scale-105"
              style={{ background: 'var(--gradient-sidebar)', color: 'white', minHeight: 32 }}
              title="Resell this policy or add a new sale on this lead"
              aria-label="Resell or add new sale on this lead"
            >
              <RefreshCw size={12} /> New sale on lead
            </button>
          )}
        </div>

        {/* Multi-sale tabs — when this customer's NUMBER has more than one sale,
            show every sale as a tab across the top so the reviewer can flip
            between them without leaving the drawer. Active tab = current sale. */}
        {Array.isArray(lifetime?.sales) && lifetime.sales.length > 1 && (
          <div className="flex items-center gap-1.5 px-4 py-2 flex-shrink-0 overflow-x-auto"
            style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-surface)' }}>
            <span className="text-[11px] sm:text-[10px] font-bold uppercase tracking-wide mr-1 flex-shrink-0 whitespace-nowrap" style={{ color: 'var(--color-text-tertiary)' }}>
              {lifetime.sales.length} sales
            </span>
            {lifetime.sales.map((ls, i) => {
              const active = String(ls.id) === String(sale.id);
              const tint = TAB_TINT[ls.status] || TAB_TINT._default;
              const goto = () => { if (active) return; if (String(ls.id) === String(saleProp?.id)) setViewSale(null); else openSibling(ls.id); };
              const paid = salePaidTenure(ls);
              return (
                <button key={ls.id} onClick={goto} type="button"
                  title={`Sale #${i + 1}${ls.reference_no ? ` · ${ls.reference_no}` : ''}${ls.plan ? ` · ${ls.plan}` : ''}${ls.sale_date ? ` · sold ${ls.sale_date}` : ''}${paid ? ` · paid ${paid.label}` : ''}`}
                  className="flex-shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap inline-flex items-center gap-1.5 transition-colors"
                  style={active
                    ? { background: tint.bg, color: tint.c, border: `1px solid ${tint.c}`, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }
                    : { background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}>
                  <span className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: tint.c }} />
                  <span className="opacity-60">#{i + 1}</span>
                  <span>{ls.reference_no ? `${ls.reference_no}`.toUpperCase() : (ls.sale_date || 'sale')}</span>
                  {paid && <span className="text-[11px] sm:text-[9px] font-bold px-1 rounded" style={{ background: 'color-mix(in srgb, var(--color-warning-500) 16%, transparent)', color: 'var(--color-warning-700)' }}>{paid.short}</span>}
                </button>
              );
            })}
          </div>
        )}

        {/* Compliance note banner */}
        {sale.status === 'needs_revision' && sale.compliance_note && (
          <div className="mx-3 sm:mx-5 mt-3 sm:mt-4 p-3 rounded-xl flex items-start gap-2 flex-shrink-0"
            style={{ backgroundColor: 'var(--color-error-50)', border: '1px solid var(--color-error-200)' }}>
            <AlertTriangle size={14} className="text-error-600 mt-0.5 flex-shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-bold text-error-700 m-0">Compliance Note</p>
              <SmartText text={sale.compliance_note} maxLines={4} className="text-xs text-error-600 mt-0.5" />
            </div>
          </div>
        )}

        {/* Item 5.1 — viewing a bundle sibling: one-tap return to the original */}
        {viewSale && (
          <button type="button" onClick={() => setViewSale(null)}
            className="w-full text-left text-xs font-bold px-3 sm:px-5 py-2 flex-shrink-0 hover:opacity-80 truncate"
            style={{ background: 'var(--color-primary-50, #eef2ff)', color: 'var(--color-primary-700, #4338ca)', borderBottom: '1px solid var(--color-border)' }}>
            ← Back to {saleProp?.customer_name || 'the original sale'}{saleProp?.reference_no ? ` · #${saleProp.reference_no}` : ''}
          </button>
        )}

    </>
  );

  return (
    <>
      <DrawerShell
        icon={<DollarSign size={18} className="text-white" />}
        title={sale.customer_name || 'Sale'}
        subtitle="Sale Details"
        onClose={onClose}
        recordKey={sale.id}
        width={480}
        labelledById="sale-drawer-title"
        headerActions={<SaleCopyBar sale={sale} canFinancial={canFinancial} canManage={canManageCopy} />}
        chrome={chrome}
        essentials={<SaleEssentials sale={sale} canFinancial={canFinancial} />}
        defaultEssentials={openedFromDeepLink && isMobile}
      >
        {/* Body — section order + visibility from useDrawerLayout (SuperAdmin
            configures per role in Business Rules → Drawer Layout). Unknown
            sections (e.g. 'compliance_actions' for compliance role) are
            tolerated; the renderer map below decides what to render.
            The scroll container itself is DrawerShell's. */}
          {(() => {
            // Every field id explicitly placed in some section (core + dynamic).
            const placed = new Set(sections.flatMap(sec => (sec.fields || []).map(f => f.id)));
            // Render any field id: a core field via the FIELD registry, or a
            // dynamic form-config field by reading its form_data value — so a
            // SuperAdmin can drag a form-builder field into any drawer section.
            const renderField = ({ id, label }) => {
              if (FIELD[id] !== undefined) return FIELD[id];        // core (Row or null)
              const v = fd[id];
              return (v != null && String(v).trim() !== '' && typeof v !== 'object')
                ? <Row key={id} label={label || id.replace(/_/g, ' ')} value={displayFieldValue(id, v)} /> : null;
            };
            return sections.filter(s => s.visible).map(s => {
              // Audit has its own custom block (below); compliance_actions reserved.
              if (s.id === 'audit' || s.id === 'compliance_actions') return null;
              const rows = sectionFields(s).map(renderField).filter(Boolean);
              // 'additional' also catches any form-config field not placed elsewhere
              // (so newly-added form fields surface automatically).
              if (s.id === 'additional') {
                extraFields.filter(([k]) => !placed.has(k)).forEach(([k, v]) => rows.push(
                  <Row key={`extra:${k}`} label={k.replace(/_/g, ' ')} value={displayFieldValue(k, v)} />
                ));
              }
              if (rows.length === 0) return null;
              return <Section key={s.id} title={s.label || s.id}>{rows}</Section>;
            });
          })()}

          {/* The closer's card confirmation (mig 367). Compliance + superadmin
              only; the server refuses everyone else, and for them the hook is
              given no path so it does not even ask. */}
          {canSeeCard && payView && (
            <Section title="Payment confirmation">
              {payView.before.map(([l, val]) => <Row key={l} label={l} value={val} />)}
              {payView.secretLabel && (
                <Row label={payView.secretLabel} value={
                  <span className="inline-flex items-center gap-2 flex-wrap justify-end">
                    <span className="font-mono">{card.number || payView.masked}</span>
                    <button type="button" onClick={card.number ? card.hide : card.reveal} disabled={card.busy}
                      className="px-2 py-0.5 rounded-md text-xs font-semibold border disabled:opacity-50"
                      style={{ borderColor: 'var(--color-border)', color: 'var(--color-primary-600)' }}>
                      {card.number ? 'Hide' : card.busy ? 'Opening...' : 'Show number'}
                    </button>
                  </span>
                } />
              )}
              {payView.after.map(([l, val]) => <Row key={l} label={l} value={val} />)}
              {payView.secretLabel && (
                <p className="text-[11px] mt-2 mb-2" style={{ color: 'var(--color-text-tertiary)' }}>
                  Showing the full number is recorded with your name. It hides again after 30 seconds. The CVV is never stored.
                </p>
              )}
              {card.error && <p role="alert" className="text-xs mt-0 mb-2" style={{ color: 'var(--color-error-600)' }}>{card.error}</p>}
            </Section>
          )}
          {canSeeCard && !card.loading && !card.confirmation && !card.error && (
            <Section title="Payment confirmation">
              <p className="text-xs my-2" style={{ color: 'var(--color-text-tertiary)' }}>
                No payment confirmation on this sale. It was keyed while the confirmation was switched off or before it existed, or not through the sale form.
              </p>
            </Section>
          )}

          {/* Lifetime customer banner (G17 / G27). Visible only when the
              customer touched more than one company across the system —
              this is the cross-co dedup signal auto-warranty audit asks
              for. Single-company lifetime rolls into the chain section
              below, so we hide this banner when there's nothing new. */}
          {lifetime && Array.isArray(lifetime.companies) && Array.isArray(lifetime.sales) && lifetime.companies.length > 1 && (
            <div className="mb-4 rounded-xl p-3 flex items-start gap-2"
              style={{ backgroundColor: 'var(--color-info-50, color-mix(in srgb, var(--color-info-500) 14%, transparent))', border: '1px solid var(--color-info-200, color-mix(in srgb, var(--color-info-500) 30%, transparent))' }}>
              <span className="text-lg leading-none">🧬</span>
              <div className="flex-1 text-xs">
                <p className="font-bold" style={{ color: 'var(--color-info-700, var(--color-info-700))' }}>
                  Lifetime customer — {lifetime.sales.length} sale{lifetime.sales.length === 1 ? '' : 's'} across {lifetime.companies.length} companies
                </p>
                <p className="mt-0.5" style={{ color: 'var(--color-text-secondary)' }}>
                  Same phone has produced sales at multiple fronter / closer companies. Cross-co rollups in the lifetime endpoint show every term — visible to compliance and parent-co.
                </p>
              </div>
            </div>
          )}

          {/* FIX 4 — multi-vehicle bundle siblings: the other cars sold in the
              SAME submit (shared sale_group_id). Small list, alongside (not
              inside) the resell chain — a bundle is one deal, not a lineage. */}
          {groupSiblings.length > 0 && (
            <div className="mb-5">
              <p className="text-xs font-bold uppercase tracking-widest mb-2" style={{ color: 'var(--color-success-700)' }}>
                Multi-Vehicle Deal · {groupSiblings.length + 1} cars
              </p>
              <div className="space-y-1.5">
                {groupSiblings.map(g => (
                  <button key={g.id} type="button" onClick={() => openSibling(g.id)}
                    title="Open this sale"
                    className="w-full text-left rounded-xl p-2.5 flex items-center gap-2.5 flex-wrap transition-colors hover:bg-bg-secondary"
                    style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', cursor: 'pointer' }}>
                    <span className="text-[11px] font-bold" style={{ color: 'var(--color-primary-600)' }}>
                      {[g.car_year, g.car_make, g.car_model].filter(Boolean).join(' ') || 'Vehicle'}
                    </span>
                    <code className="text-[11px] font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                      {g.reference_no || g.id.slice(0, 8)}
                    </code>
                    {g.plan && <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>{g.plan}</span>}
                    <span className="text-[11px] sm:text-[10px] uppercase tracking-wide font-bold ml-auto" style={{ color: 'var(--color-text-secondary)' }}>
                      {(g.status || '').replace(/_/g, ' ')}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Post-date origin + every failed charge on it (mig 221). Renders on
              any sale that was EVER post-dated, including one already charged —
              that is the whole point of the P→S pill: compliance can see the
              money arrived late and why. Hidden entirely on a normal sale. */}
          {sale.post_dated_at && (
            <div className="mb-5">
              <p className="text-xs font-bold uppercase tracking-widest mt-0 mb-2" style={{ color: '#b45309' }}>
                Post-Date{chargeAttempts.length ? ` · ${chargeAttempts.length} failed attempt${chargeAttempts.length === 1 ? '' : 's'}` : ''}
              </p>
              <div className="rounded-xl px-3 sm:px-4 py-3"
                style={{ backgroundColor: 'color-mix(in srgb, #f59e0b 10%, transparent)', border: '1px solid color-mix(in srgb, #f59e0b 35%, transparent)' }}>
                <p className="m-0 text-xs font-semibold" style={{ color: 'var(--color-text)' }}>
                  {sale.post_date_converted_at
                    ? <>Post-dated {fmtInstant(sale.post_dated_at)} → <b>charged {fmtInstant(sale.post_date_converted_at)}</b></>
                    : <>Post-dated {fmtInstant(sale.post_dated_at)} — <b>card not charged yet</b>{sale.charge_at ? <>, next try {fmtInstant(sale.charge_at)}</> : null}</>}
                </p>
                {chargeAttempts.length > 0 && (
                  <div className="mt-2.5 space-y-1.5">
                    {chargeAttempts.map(a => (
                      <div key={a.id} className="rounded-lg px-2.5 py-1.5"
                        style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                        <p className="m-0 text-[11px] font-bold" style={{ color: '#dc2626' }}>
                          {postDateFailLabel(a.reason_key)}
                        </p>
                        <p className="m-0 text-[11px] mt-0.5" style={{ color: 'var(--color-text-secondary)' }}>
                          {fmtInstant(a.created_at)}
                          {a.next_charge_at ? ` · rescheduled to ${fmtInstant(a.next_charge_at)}` : ''}
                          {a.actor_name ? ` · ${a.actor_name}` : ''}
                        </p>
                        {a.note && (
                          <p className="m-0 text-[11px] mt-1" style={{ color: 'var(--color-text)' }}>“{a.note}”</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Resell chain timeline (G9) — only renders when the sale is
              part of a chain (it has an original_sale_id, or another row
              points at it). Lifetime customer view: each term as a node. */}
          {chain && chain.length > 1 && (
            <div className="mb-5">
              <p className="text-xs font-bold uppercase tracking-widest mb-2"
                style={{ color: 'var(--color-primary-600)' }}>
                Sale Chain · {chain.length} term{chain.length === 1 ? '' : 's'}
              </p>
              <div className="space-y-1.5">
                {chain.map((c, i) => {
                  const isCurrent = c.id === sale.id;
                  return (
                    <div key={c.id} className="rounded-xl p-2.5 flex items-center gap-2.5 flex-wrap"
                      style={{
                        backgroundColor: isCurrent ? 'var(--color-primary-50, #eef2ff)' : 'var(--color-bg-secondary)',
                        border: isCurrent ? '1px solid var(--color-primary-300, #c7d2fe)' : '1px solid var(--color-border)',
                      }}>
                      <span className="text-[11px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded"
                        style={{ backgroundColor: isCurrent ? 'var(--color-primary-200, #c7d2fe)' : 'var(--color-surface)', color: isCurrent ? 'var(--color-primary-700, #4338ca)' : 'var(--color-text-secondary)' }}>
                        #{i + 1}
                      </span>
                      <code className="text-xs font-mono font-bold" style={{ color: 'var(--color-text)' }}>
                        {c.reference_no || c.id.slice(0, 8)}
                      </code>
                      <span className="text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                        {c.sale_date || '—'}
                      </span>
                      {c.client_name && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded font-semibold"
                          style={{ backgroundColor: 'var(--color-surface)', color: 'var(--color-text)' }}>
                          {c.client_name}
                        </span>
                      )}
                      {c.plan && (
                        <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
                          {c.plan}
                        </span>
                      )}
                      <span className="text-[11px] sm:text-[10px] font-bold uppercase px-1.5 py-0.5 rounded"
                        style={{
                          backgroundColor: c.is_resell ? 'color-mix(in srgb, var(--color-primary) 16%, transparent)' : 'color-mix(in srgb, var(--color-success-500) 16%, transparent)',
                          color:           c.is_resell ? '#6d28d9' : '#166534',
                        }}>
                        {c.is_resell ? 'resell' : 'original'}
                      </span>
                      <span className="text-[11px] sm:text-[10px] uppercase tracking-wide font-bold ml-auto"
                        style={{ color: 'var(--color-text-secondary)' }}>
                        {(c.status || '').replace(/_/g, ' ')}
                      </span>
                      {c.cancellation_date && (
                        <span className="text-[11px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded"
                          style={{ backgroundColor: 'var(--color-error-50, color-mix(in srgb, var(--color-error-500) 14%, transparent))', color: 'var(--color-error-700, var(--color-error-700))' }}>
                          cancelled {c.cancellation_date}
                        </span>
                      )}
                      {(() => { const t = salePaidTenure(c); return t ? (
                        <span title={`Paid from ${c.sale_date} to ${c.cancellation_date}`}
                          className="text-[11px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded"
                          style={{ backgroundColor: 'color-mix(in srgb, var(--color-warning-500) 16%, transparent)', color: 'var(--color-warning-700)' }}>
                          paid {t.label}
                        </span>
                      ) : null; })()}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Unified lead → policy lifetime timeline (mig 085–088). Self-
              fetching by phone; role-scoped server-side. Renders nothing when
              the customer has no cross-record history. */}
          {sale.customer_phone && (
            <CustomerTimeline phone={sale.customer_phone} currentRef={sale.reference_no} />
          )}

          {/* Audit trail — gated by layout config + readonly_admin flag */}
          {sections.find(s => s.id === 'audit')?.visible && hist.length > 0 && roFlag('view_audit_history') && (
            <div className="mb-5">
              <p className="text-xs font-bold uppercase tracking-widest mb-2"
                style={{ color: 'var(--color-primary-600)' }}>Audit Trail</p>
              <div className="space-y-2">
                {hist.map((h, i) => {
                  const actionLabel = h.action === 'approved' ? '✓ Approved'
                    : h.action === 'returned' ? '↩ Returned'
                    : h.action ? h.action.replace(/_/g, ' ') : 'Updated';
                  const actionColor = h.action === 'approved' ? 'var(--color-success-600)'
                    : h.action === 'returned' ? 'var(--color-warning-600)'
                    : 'var(--color-text-secondary)';
                  // Entry vocabulary converged on edited_at, but older writers
                  // (reassign, the first cancel entries) used `at` — tolerate both
                  // so no historical row ever renders "Invalid Date".
                  const when = h.edited_at || h.at;
                  return (
                    <div key={i} className="p-3 rounded-xl text-xs"
                      style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                      <div className="flex justify-between mb-1">
                        <span className="font-bold capitalize" style={{ color: actionColor }}>{actionLabel}</span>
                        <span style={{ color: 'var(--color-text-tertiary)' }}>
                          {when ? new Date(when).toLocaleString() : '—'}
                        </span>
                      </div>
                      {h.previous_status && (
                        <p className="mb-1" style={{ color: 'var(--color-text-secondary)' }}>
                          {h.previous_status} → {h.new_status || h.action}
                        </p>
                      )}
                      {h.cancellation_reason_key && (
                        <p className="mb-1 font-semibold" style={{ color: 'var(--color-error-700, var(--color-error-700))' }}>
                          Reason: {reasonLabelOf(h.cancellation_reason_key)}
                        </p>
                      )}
                      {(h.note || h.reason) && (
                        <BalancedText
                          text={`"${h.note || h.reason}"`}
                          className="italic"
                          style={{ color: 'var(--color-text)' }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Superadmin-only ownership reassignment (renders nothing for others). */}
          <ReassignOwnership kind="sale" record={sale} onDone={onClose} />
      </DrawerShell>

      {/* Resell modal — gated by config + status; parent gets the new sale id
          via onResold callback so it can navigate or refresh the list.
          Rendered OUTSIDE DrawerShell: it owns its own overlay, and nesting it
          inside the drawer's scroll container would trap it there. */}
      <ResellModal
        isOpen={resellOpen}
        sale={sale}
        onClose={() => setResellOpen(false)}
        onSuccess={(newSale, oldSale) => { setResellOpen(false); onResold?.(newSale, oldSale); }}
      />
    </>
  );
}
