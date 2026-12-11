import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { toastError } from '../../../utils/toast';
import { transferPhone } from '../../../utils/phone';
import { useAuth } from '../../../contexts/AuthContext';
import { writeExport, logClientExport } from '../../../utils/exportSpec';
import { buildFilename } from '../../../utils/downloadFilename';
import { useExportColumns } from '../../../hooks/useExportColumns';
import ThemedSelect from '../../UI/Select';
import {
  ArrowLeft, Users, Shield, Send, DollarSign, Building2,
  Calendar, BarChart3, Search, RefreshCw, Settings, Download, Upload,
  PlusCircle, Trash2, CheckCircle, XCircle, Edit2, Hash, Phone,
  AlertCircle, ChevronUp, ChevronDown, ChevronsUpDown, LogIn, Copy, ExternalLink,
  AlertTriangle, TrendingUp, TrendingDown, Minus, Layers, Globe, Banknote, Clock, Link2, Activity,
} from 'lucide-react';
import { Card, Badge, Button } from '../../UI';
import SaleStatusBadge from '../../UI/SaleStatusBadge';
import { fmtSaleDate } from '../../../utils/timezone';
import Modal from '../../UI/Modal';
import RoleModal from '../RoleManagement/RoleModal';
import CreateUserModal from '../UserManagement/CreateUserModal';
import BulkUploadModal from '../UserManagement/BulkUploadModal';
import UserModal from '../UserManagement/UserModal';
import client from '../../../api/client';
import { WORLD_TIMEZONES } from '../../../utils/timezone';
import SaleDetailDrawer              from '../../Shared/SaleDetailDrawer';
import TransferDetailDrawer          from '../../Shared/TransferDetailDrawer';
import CallbackDetailDrawer          from '../../Shared/CallbackDetailDrawer';
import UserDetailDrawer              from '../../Shared/UserDetailDrawer';
import CallbackNumberDetailDrawer    from '../../Shared/CallbackNumberDetailDrawer';
import CallbackPhoneHistoryDrawer    from '../../Shared/CallbackPhoneHistoryDrawer';
import { Loading, TableScroll, PillTabs, KpiTile, Panel, SectionHeader, EmptyState, accent } from '../../UI/kit';

// ── constants ─────────────────────────────────────────────────────────────────
const SALE_BADGE     = { open:'info', sold:'success', cancelled:'error', follow_up:'warning', closed_won:'success', closed_lost:'error', compliance_cancelled:'error', dispute:'warning', chargeback:'error' };
const TRANSFER_BADGE = { pending:'warning', assigned:'info', completed:'success', cancelled:'error', rejected:'error' };
const LIMIT = 50;
const SALE_STATUSES     = ['open','sold','cancelled','follow_up','closed_won','closed_lost','compliance_cancelled','dispute','chargeback'];
const TRANSFER_STATUSES = ['pending','assigned','completed','cancelled','rejected'];
const CALLBACK_STATUSES = ['pending','completed','cancelled','no_answer','answering_machine'];

const PRIORITY_CFG = {
  High:   { dot: '#ef4444', bg: '#fef2f2', border: '#fecaca', text: '#dc2626' },
  Medium: { dot: '#f59e0b', bg: '#fffbeb', border: '#fde68a', text: '#d97706' },
  Low:    { dot: '#3b82f6', bg: '#eff6ff', border: '#bfdbfe', text: '#2563eb' },
};

const PriorityBadge = ({ priority }) => {
  if (!priority) return <span className="text-xs text-text-secondary">—</span>;
  const cfg = PRIORITY_CFG[priority] || PRIORITY_CFG.Medium;
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-px rounded text-xs font-semibold border"
      style={{ backgroundColor: cfg.bg, color: cfg.text, borderColor: cfg.border }}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: cfg.dot }} />
      {priority}
    </span>
  );
};

const SortTh = ({ col, sort, onSort, children }) => {
  const Icon = sort.col !== col ? ChevronsUpDown : sort.dir === 'asc' ? ChevronUp : ChevronDown;
  return (
    <th onClick={() => onSort(col)}
      className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase cursor-pointer select-none whitespace-nowrap hover:text-text transition-colors">
      <span className="inline-flex items-center gap-1">{children}<Icon size={10} className="opacity-50" /></span>
    </th>
  );
};

// Extra columns for the expanded (horizontal) view — superadmin + managers only.
const EXPAND_ROLES = ['superadmin', 'readonly_admin', 'company_admin', 'operations_manager', 'fronter_manager', 'closer_manager', 'manager', 'compliance_manager'];
const ExTh = ({ children }) => (
  <th className="px-3 py-2.5 text-left text-xs font-bold uppercase whitespace-nowrap"
    style={{ color: 'var(--color-text-tertiary)' }}>{children}</th>
);
const ExTd = ({ value, mono, truncate }) => (
  <td className={`px-3 py-2.5 text-xs text-text-secondary ${mono ? 'font-mono' : ''} ${truncate ? 'max-w-[220px] truncate' : 'whitespace-nowrap'}`}
    title={truncate && value ? String(value) : undefined}>{(value === 0 || value) ? value : '—'}</td>
);
const dt = (d) => d ? new Date(d).toLocaleString() : null;

// ── RecordsPanel ──────────────────────────────────────────────────────────────
const RecordsPanel = ({ companyId, type, companyType, companyName }) => {
  // null = unconfigured → each record type keeps its own default column set.
  const { allowedFor } = useExportColumns(['sales', 'transfers', 'callbacks']);
  const { user, hasPermission, canExport } = useAuth();
  const canExpand = EXPAND_ROLES.includes(user?.role);
  const canFin    = hasPermission('view_financial_data');
  const [expanded, setExpanded] = useState(canExpand); // on by default for superadmin/managers
  const isExpanded = canExpand && expanded;
  const [rows, setRows]               = useState([]);
  const [total, setTotal]             = useState(0);
  const [loading, setLoading]         = useState(false);
  const [search, setSearch]           = useState('');
  const [status, setStatus]           = useState('');
  const [priority, setPriority]       = useState('');
  const [userFilter, setUserFilter]   = useState('');
  const [companyUsers, setCompanyUsers] = useState([]);
  const [sort, setSort]               = useState({ col: type === 'callbacks' ? 'callback_at' : 'created_at', dir: 'asc' });
  const [page, setPage]               = useState(1);
  const [selected, setSelected]         = useState(null);
  const [phoneDrawer, setPhoneDrawer]   = useState(null);
  const [exportLoading, setExportLoading] = useState(false);

  const statuses = type === 'sales' ? SALE_STATUSES : type === 'transfers' ? TRANSFER_STATUSES : CALLBACK_STATUSES;

  // Fetch users for this company (for callbacks agent filter)
  useEffect(() => {
    if (type !== 'callbacks') return;
    client.get('users', { params: { company_id: companyId } })
      .then(r => setCompanyUsers(r.data.users || []))
      .catch(() => {});
  }, [companyId, type]);

  const load = useCallback(async (p = 1) => {
    setLoading(true);
    try {
      const params = {
        company_id: companyId,
        search: search || undefined,
        status: status || undefined,
        sort_by: sort.col, sort_dir: sort.dir,
        page: p, limit: LIMIT,
      };
      if (type === 'callbacks') {
        if (priority)   params.priority = priority;
        if (userFilter) params.user_id  = userFilter;
      }
      const res = await client.get(type, { params });
      setRows(res.data[type] || res.data.transfers || res.data.callbacks || []);
      setTotal(res.data.total || 0);
      setPage(p);
    } catch { } finally { setLoading(false); }
  }, [companyId, type, search, status, priority, userFilter, sort]);

  // Reload from page 1 on mount, type/company switch, or sort change (sort is
  // applied server-side across the whole dataset).
  useEffect(() => { load(1); }, [companyId, type, sort]);

  const handleExport = async () => {
    setExportLoading(true);
    try {
      const params = { company_id: companyId, status: status || undefined, limit: 5000, page: 1,
        __egress: 'csv_export', __dataset: type };   // server enforces + logs
      if (type === 'callbacks') {
        if (priority)   params.priority = priority;
        if (userFilter) params.user_id  = userFilter;
      }
      const res = await client.get(type, { params });
      const data = res.data[type] || res.data.transfers || res.data.callbacks || [];

      // Columns come from the shared catalog; unconfigured resolves to this
      // panel's own surface, so all three files are unchanged. companyType is
      // passed because callback rows from this endpoint can omit company_type
      // and the panel already knows which side of the link it is showing.
      writeExport({
        dataset: type,
        surface: { sales: 'company_sales', transfers: 'company_transfers', callbacks: 'company_callbacks' }[type],
        allowed: allowedFor(type), rows: data, ctx: { companyType },
        filename: buildFilename({ dataset: type, scope: companyName }),
      });
    } catch (err) {
      if (err?.response?.data?.code === 'EGRESS_LIMIT') window.alert(err.response.data.error || 'Export blocked by your limit.');
    } finally { setExportLoading(false); }
  };

  // Sorting is applied server-side across the whole dataset; reset to page 1.
  const toggleSort = (col) =>
    setSort(s => s.col === col ? { col, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'asc' });

  const sorted = rows;
  const displayRows = rows;

  return (
    <div className="space-y-3">
      {/* Filter bar */}
      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-48">
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--color-text-tertiary)' }} />
          <input value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => e.key === 'Enter' && load(1)}
            placeholder="Search…" className="input pl-9 text-sm" />
        </div>
        <ThemedSelect value={status} onChange={e => setStatus(e.target.value)} className="input text-sm w-40">
          <option value="">All statuses</option>
          {statuses.map(s => <option key={s} value={s}>{s.replace(/_/g,' ')}</option>)}
        </ThemedSelect>
        {type === 'callbacks' && <>
          <ThemedSelect value={priority} onChange={e => setPriority(e.target.value)} className="input text-sm w-36">
            <option value="">All priorities</option>
            <option value="High">🔴 High</option>
            <option value="Medium">🟡 Medium</option>
            <option value="Low">🔵 Low</option>
          </ThemedSelect>
          <ThemedSelect value={userFilter} onChange={e => setUserFilter(e.target.value)} className="input text-sm w-40">
            <option value="">All agents</option>
            {companyUsers.map(u => (
              <option key={u.id} value={u.user_id}>
                {[u.first_name, u.last_name].filter(Boolean).join(' ') || u.email}
              </option>
            ))}
          </ThemedSelect>
        </>}
        <button onClick={() => load(1)} className="px-4 py-2 rounded-xl text-sm font-semibold text-white" style={{ background: 'var(--gradient-sidebar)' }}>
          Search · {total}
        </button>
        {total > 0 && canExport(type) && (
          <button onClick={handleExport} disabled={exportLoading}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold text-white disabled:opacity-60"
            style={{ background: 'linear-gradient(135deg,#16a34a,#15803d)' }}>
            <Download size={13} />
            {exportLoading ? 'Exporting…' : 'Export CSV'}
          </button>
        )}
        {canExpand && (
          <button onClick={() => setExpanded(v => !v)}
            className="px-4 py-2 rounded-xl text-sm font-semibold transition-colors"
            style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', backgroundColor: 'var(--color-surface)' }}
            title="Toggle full detail columns">
            {isExpanded ? 'Compact view' : 'Expanded view'}
          </button>
        )}
      </div>

      {loading ? (
        <Loading variant="rows" rows={3} />
      ) : displayRows.length === 0 ? (
        <p className="text-center text-text-secondary py-8 text-sm">No records.</p>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            {type === 'sales' && (
              <table className="w-full text-sm">
                <thead><tr style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}>
                  <SortTh col="customer"        sort={sort} onSort={toggleSort}>Customer</SortTh>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">Phone</th>
                  <SortTh col="reference"       sort={sort} onSort={toggleSort}>Reference</SortTh>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">Vehicle</th>
                  <SortTh col="monthly_payment" sort={sort} onSort={toggleSort}>Monthly</SortTh>
                  <SortTh col="fronter"         sort={sort} onSort={toggleSort}>Fronter</SortTh>
                  <SortTh col="closer"          sort={sort} onSort={toggleSort}>Closer</SortTh>
                  <SortTh col="status"          sort={sort} onSort={toggleSort}>Status</SortTh>
                  <SortTh col="created_at"      sort={sort} onSort={toggleSort}>Date</SortTh>
                  {isExpanded && <>
                    <ExTh>Phone 2</ExTh><ExTh>Email</ExTh><ExTh>Address</ExTh><ExTh>Client</ExTh><ExTh>Plan</ExTh>
                    <ExTh>Miles</ExTh><ExTh>VIN</ExTh><ExTh>Disposition</ExTh>
                    {canFin && <><ExTh>Down</ExTh><ExTh>Due Note</ExTh></>}
                    <ExTh>Sale Date</ExTh><ExTh>Submitted</ExTh><ExTh>Reviewed</ExTh><ExTh>Updated</ExTh>
                  </>}
                </tr></thead>
                <tbody>
                  {displayRows.map(r => (
                    <tr key={r.id} onClick={() => setSelected(r)}
                      className="hover:bg-bg-secondary cursor-pointer transition-colors"
                      style={{ borderBottom: '1px solid var(--color-border)' }}>
                      <td className="px-3 py-2.5 font-semibold text-text whitespace-nowrap">{r.customer_name||'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{r.customer_phone||'—'}</td>
                      <td className="px-3 py-2.5 font-mono text-xs text-text-secondary">{r.reference_no||'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{[r.car_year,r.car_make,r.car_model].filter(Boolean).join(' ')||'—'}</td>
                      <td className="px-3 py-2.5 text-xs font-semibold text-success-600">{r.monthly_payment?`$${r.monthly_payment}`:'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{r.fronter_name||'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{r.closer_name||'—'}</td>
                      <td className="px-3 py-2.5"><SaleStatusBadge sale={r} size="sm" /></td>
                      <td className="px-3 py-2.5 text-xs text-text-tertiary whitespace-nowrap">{new Date(r.created_at).toLocaleDateString()}</td>
                      {isExpanded && <>
                        <ExTd value={r.customer_phone_2} /><ExTd value={r.customer_email} truncate /><ExTd value={r.customer_address} truncate />
                        <ExTd value={r.client_name} /><ExTd value={r.plan} />
                        <ExTd value={r.car_miles ? Number(r.car_miles).toLocaleString() : null} /><ExTd value={r.car_vin} mono />
                        <ExTd value={r.closer_disposition} />
                        {canFin && <><ExTd value={r.down_payment ? `$${r.down_payment}` : null} /><ExTd value={r.payment_due_note} truncate /></>}
                        <ExTd value={r.sale_date ? fmtSaleDate(r.sale_date) : null} />
                        <ExTd value={dt(r.submitted_for_review_at)} /><ExTd value={dt(r.compliance_reviewed_at)} /><ExTd value={dt(r.updated_at)} />
                      </>}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {type === 'transfers' && (
              <table className="w-full text-sm">
                <thead><tr style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}>
                  <SortTh col="customer"   sort={sort} onSort={toggleSort}>Customer</SortTh>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">Phone</th>
                  <SortTh col="fronter"    sort={sort} onSort={toggleSort}>Fronter</SortTh>
                  <SortTh col="closer"     sort={sort} onSort={toggleSort}>Closer</SortTh>
                  <SortTh col="status"     sort={sort} onSort={toggleSort}>Status</SortTh>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">Rejections</th>
                  <SortTh col="created_at" sort={sort} onSort={toggleSort}>Date</SortTh>
                  {isExpanded && <>
                    <ExTh>Phone 2</ExTh><ExTh>Email</ExTh><ExTh>Address</ExTh>
                    <ExTh>Year</ExTh><ExTh>Make</ExTh><ExTh>Model</ExTh><ExTh>Miles</ExTh><ExTh>VIN</ExTh>
                    <ExTh>Sale Status</ExTh><ExTh>Sale Ref</ExTh><ExTh>Updated</ExTh>
                  </>}
                </tr></thead>
                <tbody>
                  {displayRows.map(r => (
                    <tr key={r.id} onClick={() => setSelected(r)}
                      className="hover:bg-bg-secondary cursor-pointer transition-colors"
                      style={{ borderBottom: '1px solid var(--color-border)' }}>
                      <td className="px-3 py-2.5 font-semibold text-text whitespace-nowrap">
                        {r.form_data?.FirstName ? `${r.form_data.FirstName} ${r.form_data.LastName||''}`.trim() : r.form_data?.customer_name||'—'}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{transferPhone(r)||'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">{r.created_by_name||r.fronter_name||'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary whitespace-nowrap">
                        {r.assigned_closer_name || (r.closer ? `${r.closer.first_name||''} ${r.closer.last_name||''}`.trim() : '') || '—'}
                      </td>
                      <td className="px-3 py-2.5"><Badge variant={TRANSFER_BADGE[r.status]||'secondary'} size="sm">{r.status}</Badge></td>
                      <td className="px-3 py-2.5 text-xs text-text-secondary">{r.rejection_count>0?`${r.rejection_count}×`:'—'}</td>
                      <td className="px-3 py-2.5 text-xs text-text-tertiary whitespace-nowrap">{new Date(r.created_at).toLocaleDateString()}</td>
                      {isExpanded && (() => {
                        const fd = r.form_data || {};
                        const addr = [fd.Address, fd.City, fd.State, fd.Zip].filter(Boolean).join(', ') || fd.customer_address;
                        const miles = fd.CarMiles || fd.car_miles;
                        return <>
                          <ExTd value={fd.Phone2 || fd.customer_phone_2} /><ExTd value={fd.Email || fd.customer_email} truncate /><ExTd value={addr} truncate />
                          <ExTd value={fd.CarYear || fd.car_year} /><ExTd value={fd.CarMake || fd.car_make} /><ExTd value={fd.CarModel || fd.car_model} />
                          <ExTd value={miles ? Number(miles).toLocaleString() : null} /><ExTd value={fd.CarVin || fd.car_vin} mono />
                          <ExTd value={r.sale_status} /><ExTd value={r.sale_reference_no} mono /><ExTd value={dt(r.updated_at)} />
                        </>;
                      })()}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {type === 'callbacks' && (
              <table className="w-full text-sm">
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}>
                    <SortTh col="customer"    sort={sort} onSort={toggleSort}>Customer</SortTh>
                    <SortTh col="priority"    sort={sort} onSort={toggleSort}>Priority</SortTh>
                    <SortTh col="fronter"     sort={sort} onSort={toggleSort}>Fronter</SortTh>
                    <SortTh col="closer"      sort={sort} onSort={toggleSort}>Closer</SortTh>
                    <SortTh col="callback_at" sort={sort} onSort={toggleSort}>Scheduled</SortTh>
                    <SortTh col="status"      sort={sort} onSort={toggleSort}>Status</SortTh>
                    {isExpanded && <>
                      <ExTh>Timezone</ExTh><ExTh>Source</ExTh><ExTh>Notes</ExTh><ExTh>Created</ExTh>
                    </>}
                  </tr>
                </thead>
                <tbody>
                  {sorted.map(r => {
                    const isOverdue = r.status === 'pending' && r.callback_at && new Date(r.callback_at) < new Date();
                    return (
                      <tr key={r.id} onClick={() => setSelected(r)}
                        className="hover:bg-bg-secondary cursor-pointer transition-colors"
                        style={{ borderBottom: '1px solid var(--color-border)' }}>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-text text-sm">{r.customer_name||'—'}</p>
                          {r.customer_phone ? (
                            <button onClick={e => { e.stopPropagation(); setPhoneDrawer({ phone: r.customer_phone, customerName: r.customer_name }); }}
                              className="text-xs font-mono hover:underline"
                              style={{ color: 'var(--color-primary-600)' }}>
                              {r.customer_phone}
                            </button>
                          ) : null}
                        </td>
                        <td className="px-3 py-2.5"><PriorityBadge priority={r.priority} /></td>
                        <td className="px-3 py-2.5 text-xs text-text-secondary">
                          {(r.company_type||companyType) === 'fronter' ? (r.user_name||'—') : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-xs text-text-secondary">
                          {(r.company_type||companyType) === 'closer' ? (r.user_name||'—') : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-xs">
                          <div className="flex items-center gap-1" style={{ color: 'var(--color-text-secondary)' }}>
                            {new Date(r.callback_at).toLocaleString()}
                            {isOverdue && (
                              <span title="Overdue" className="inline-flex items-center gap-0.5 px-1 py-px rounded text-[11px] sm:text-[10px] font-semibold"
                                style={{ backgroundColor: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca' }}>
                                <AlertCircle size={9} /> OD
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge variant={r.status==='pending'?'warning':r.status==='completed'?'success':'error'} size="sm">
                            {r.status?.replace(/_/g,' ')}
                          </Badge>
                        </td>
                        {isExpanded && <>
                          <ExTd value={r.user_timezone} /><ExTd value={r.source} /><ExTd value={r.notes} truncate />
                          <ExTd value={dt(r.created_at)} />
                        </>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
          {total > LIMIT && (
            <div className="flex items-center justify-between px-4 py-3" style={{ borderTop: '1px solid var(--color-border)' }}>
              <span className="text-xs text-text-secondary">{(page-1)*LIMIT+1}–{Math.min(page*LIMIT,total)} of {total}</span>
              <div className="flex gap-2">
                <button disabled={page===1} onClick={()=>load(page-1)} className="px-3 py-1 rounded text-xs font-semibold disabled:opacity-40" style={{color:'var(--color-text-secondary)'}}>Prev</button>
                <button disabled={page*LIMIT>=total} onClick={()=>load(page+1)} className="px-3 py-1 rounded text-xs font-semibold disabled:opacity-40" style={{color:'var(--color-text-secondary)'}}>Next</button>
              </div>
            </div>
          )}
        </Card>
      )}

      {/* Detail drawers */}
      {type === 'sales'     && <SaleDetailDrawer     sale={selected}     onClose={() => setSelected(null)} />}
      {type === 'transfers' && <TransferDetailDrawer transfer={selected} onClose={() => setSelected(null)} />}
      {type === 'callbacks' && <CallbackDetailDrawer callback={selected} onClose={() => setSelected(null)} />}
      {phoneDrawer && (
        <CallbackPhoneHistoryDrawer
          phone={phoneDrawer.phone}
          customerName={phoneDrawer.customerName}
          onClose={() => setPhoneDrawer(null)}
        />
      )}
    </div>
  );
};

// ── OverviewPanel ─────────────────────────────────────────────────────────────
// One request (GET /companies/:id/overview) → a readable picture of the company:
// a KPI strip with month-over-month movement, the transfer and sale pipelines
// as proportional bars, the callback queue, and the profile with link partners.
//
// Replaces four limit=1 list calls that could only ever surface four raw totals
// — and used template-built Tailwind classes (`text-${c.color}-600`) that the
// compiler never generates, which is why "Conversion" rendered in plain black
// and the tint chips vanished in dark mode. Everything below is kit + CSS vars.
const fmtN = (n) => Number(n || 0).toLocaleString();
const fmtMoney = (n, cur) => {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }).format(n || 0); }
  catch { return `${cur || ''} ${Math.round(n || 0).toLocaleString()}`.trim(); }
};
const relTime = (iso) => {
  if (!iso) return 'no activity yet';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60)      return 'just now';
  if (s < 3600)    return `${Math.floor(s / 60)} min ago`;
  if (s < 86400)   return `${Math.floor(s / 3600)} h ago`;
  if (s < 2592000) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};
const zonedNow = (tz) => {
  try { return new Date().toLocaleTimeString(undefined, { timeZone: tz, hour: '2-digit', minute: '2-digit' }); }
  catch { return null; }
};

// Month-over-month — a signed % when last month gives a baseline, a plain
// count when it doesn't (a brand-new company has nothing to compare against).
const Delta = ({ now, prev }) => {
  if (!prev) return <>{now ? `${fmtN(now)} this month` : 'none this month'}</>;
  const pct  = Math.round(((now - prev) / prev) * 100);
  const flat = pct === 0, up = pct > 0;
  const Icon = flat ? Minus : up ? TrendingUp : TrendingDown;
  return (
    <span className="inline-flex items-center gap-1"
      style={{ color: flat ? 'var(--color-text-tertiary)' : up ? 'var(--color-success-600)' : 'var(--color-error-600)' }}>
      <Icon size={11} />{up ? '+' : ''}{pct}% vs last month
    </span>
  );
};

const STATUS_META = {
  pending:        { label: 'Pending',        tone: 'warn'    },
  assigned:       { label: 'Assigned',       tone: 'info'    },
  completed:      { label: 'Completed',      tone: 'success' },
  rejected:       { label: 'Rejected',       tone: 'danger'  },
  cancelled:      { label: 'Cancelled',      tone: 'muted'   },
  open:           { label: 'Open',           tone: 'info'    },
  pending_review: { label: 'Pending review', tone: 'warn'    },
  closed_won:     { label: 'Approved',       tone: 'success' },
};

// A proportional bar + legend. A zero stage still gets its legend line (so the
// reader learns the stage exists) but no bar segment.
const Pipeline = ({ icon, title, total, byStatus, order, footer }) => {
  const rows  = order.map(k => ({ key: k, n: byStatus?.[k] || 0, ...(STATUS_META[k] || { label: k, tone: 'muted' }) }));
  const denom = rows.reduce((a, r) => a + r.n, 0) || 1;
  return (
    <Panel pad="md" radius="xl" className="flex flex-col">
      <SectionHeader level="sub" icon={icon} title={title}
        actions={<span className="text-sm font-bold tabular-nums" style={{ color: 'var(--color-text)' }}>{fmtN(total)}</span>} />
      <div className="flex h-2 rounded-full overflow-hidden" style={{ background: 'var(--color-bg-secondary)' }}
        role="img" aria-label={rows.map(r => `${r.label} ${r.n}`).join(', ')}>
        {rows.filter(r => r.n > 0).map(r => (
          <span key={r.key} title={`${r.label}: ${fmtN(r.n)}`}
            style={{ width: `${(r.n / denom) * 100}%`, background: accent(r.tone).fg, minWidth: 2 }} />
        ))}
      </div>
      <ul className="m-0 mt-3 p-0 list-none space-y-1.5 flex-1">
        {rows.map(r => (
          <li key={r.key} className="flex items-center justify-between gap-3 text-xs">
            <span className="inline-flex items-center gap-2 min-w-0" style={{ color: 'var(--color-text-secondary)' }}>
              <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: accent(r.tone).fg, opacity: r.n ? 1 : 0.35 }} />
              <span className="truncate">{r.label}</span>
            </span>
            <span className="tabular-nums font-semibold whitespace-nowrap"
              style={{ color: r.n ? 'var(--color-text)' : 'var(--color-text-tertiary)' }}>
              {fmtN(r.n)}
              <span className="font-normal ml-1.5" style={{ color: 'var(--color-text-tertiary)' }}>{Math.round((r.n / denom) * 100)}%</span>
            </span>
          </li>
        ))}
      </ul>
      {footer && (
        <p className="m-0 mt-3 pt-3 text-[11px] leading-snug"
          style={{ color: 'var(--color-text-tertiary)', borderTop: '1px solid var(--color-border)' }}>{footer}</p>
      )}
    </Panel>
  );
};

const ProfileRow = ({ icon: Icon, label, children }) => (
  <div className="flex items-start gap-2.5 text-xs">
    <Icon size={13} className="flex-shrink-0 mt-px" style={{ color: 'var(--color-text-tertiary)' }} />
    <span className="w-20 flex-shrink-0" style={{ color: 'var(--color-text-secondary)' }}>{label}</span>
    <span className="min-w-0 flex-1 font-medium" style={{ color: 'var(--color-text)' }}>{children}</span>
  </div>
);

const PartnerChip = ({ partner }) => {
  const a = accent(partner.company_type === 'fronter' ? 'success' : 'primary');
  return (
    <span className="inline-flex items-center px-1.5 py-px rounded-md text-[11px] font-semibold"
      title={`${partner.company_type || 'company'}${partner.is_active ? '' : ' · inactive'}`}
      style={{ background: a.soft, color: a.fg, opacity: partner.is_active ? 1 : 0.6 }}>
      {partner.name}
    </span>
  );
};

const OverviewPanel = ({ companyId }) => {
  const [data, setData]       = useState(null);
  const [error, setError]     = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await client.get(`companies/${companyId}/overview`);
      setData(res.data);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not load the overview.');
    } finally { setLoading(false); }
  }, [companyId]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <Loading variant="rows" rows={4} />;
  if (error || !data) {
    return (
      <EmptyState icon={AlertTriangle} tone="warn" title="Overview unavailable" hint={error}
        action={<Button variant="secondary" size="sm" onClick={load}>Try again</Button>} />
    );
  }

  const { company, transfers: t, sales: s, callbacks: c, members: m, roles, partners = [], conversion, period } = data;
  const isFronter = data.scope === 'fronter';
  const tz        = period?.timezone;
  const localNow  = tz ? zonedNow(tz) : null;
  const levels    = Object.entries(m.byLevel || {}).sort((a, b) => b[1] - a[1]);
  const monthLabel = period?.monthStart
    ? new Date(period.monthStart).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: tz || undefined })
    : 'This month';

  return (
    <div className="space-y-4">
      {/* ── KPI strip: the number, then how it moved ───────────────────── */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        <KpiTile icon={Send}       label="Transfers"  value={fmtN(t.total)} tone="info"    sub={<Delta now={t.month} prev={t.prevMonth} />} />
        <KpiTile icon={DollarSign} label="Sales"      value={fmtN(s.total)} tone="success" sub={<Delta now={s.month} prev={s.prevMonth} />} />
        <KpiTile icon={BarChart3}  label="Conversion" value={`${conversion}%`} tone="primary" sub="sales ÷ transfers, all time" />
        <KpiTile icon={Calendar}   label="Callbacks"  value={fmtN(c.total)} tone={c.overdue ? 'warn' : 'muted'}
          sub={c.overdue ? `${fmtN(c.overdue)} overdue · ${fmtN(c.pending)} pending` : `${fmtN(c.pending)} pending`} />
        <KpiTile icon={Users}      label="Members"    value={fmtN(m.active)} tone="primary"
          sub={`${fmtN(m.inactive)} inactive · ${fmtN(roles)} role${roles === 1 ? '' : 's'}`} />
      </div>

      {/* ── pipelines + profile ────────────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Pipeline icon={Send} title="Transfer pipeline" total={t.total} byStatus={t.byStatus}
          order={['pending', 'assigned', 'completed', 'rejected', 'cancelled']}
          footer={`Last transfer ${relTime(t.lastAt)}${isFronter ? '' : " · matched through this company's closers"}`} />
        <Pipeline icon={DollarSign} title="Sales pipeline" total={s.total} byStatus={s.byStatus}
          order={['open', 'pending_review', 'closed_won', 'cancelled']}
          footer={[
            `Last sale ${relTime(s.lastAt)}`,
            s.postDates ? `${fmtN(s.postDates)} post-dated reminder${s.postDates === 1 ? '' : 's'} not counted` : null,
          ].filter(Boolean).join(' · ')} />

        <Panel pad="md" radius="xl">
          <SectionHeader level="sub" icon={Building2} title="Profile" />
          <div className="space-y-2.5">
            <ProfileRow icon={Layers} label="Type">
              <Badge variant={isFronter ? 'success' : 'primary'} size="sm">{isFronter ? 'Fronter' : 'Closer'}</Badge>
              <span className="ml-2 font-normal" style={{ color: 'var(--color-text-secondary)' }}>
                {isFronter ? 'generates leads → transfers' : 'works transfers → sales'}
              </span>
            </ProfileRow>
            {company.slug && <ProfileRow icon={Hash} label="Slug"><span className="font-mono">{company.slug}</span></ProfileRow>}
            <ProfileRow icon={Globe} label="Timezone">
              {tz || '—'}
              {localNow && <span className="ml-2 font-normal tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>{localNow} now</span>}
            </ProfileRow>
            <ProfileRow icon={Banknote} label="Currency">{company.currency || '—'}</ProfileRow>
            <ProfileRow icon={Clock} label="Since">
              {company.created_at ? new Date(company.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—'}
            </ProfileRow>
            <ProfileRow icon={Users} label="Team">
              {levels.length ? (
                <span className="flex flex-wrap gap-1">
                  {levels.map(([lvl, n]) => (
                    <span key={lvl} className="px-1.5 py-px rounded-md text-[11px] font-semibold capitalize"
                      style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
                      {n} {lvl.replace(/_/g, ' ')}
                    </span>
                  ))}
                </span>
              ) : <span className="font-normal" style={{ color: 'var(--color-text-tertiary)' }}>no active members</span>}
            </ProfileRow>
            <ProfileRow icon={Link2} label="Partners">
              {partners.length ? (
                <span className="flex flex-wrap gap-1">{partners.map(p => <PartnerChip key={p.id} partner={p} />)}</span>
              ) : (
                <span className="font-normal" style={{ color: 'var(--color-text-tertiary)' }}>
                  {isFronter ? 'no closer company linked' : 'no fronter company linked'}
                </span>
              )}
            </ProfileRow>
          </div>
        </Panel>
      </div>

      {/* ── this month, on the company's own clock ─────────────────────── */}
      <Panel pad="md" radius="xl">
        <SectionHeader level="sub" icon={Activity} title={monthLabel}
          actions={tz ? <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>{tz}</span> : null} />
        <div className={`grid grid-cols-2 ${s.monthRevenue !== undefined ? 'md:grid-cols-4' : 'md:grid-cols-3'} gap-3`}>
          {[
            { label: 'Transfers', value: fmtN(t.month), prev: t.prevMonth, tone: 'info' },
            { label: 'Sales',     value: fmtN(s.month), prev: s.prevMonth, tone: 'success' },
            { label: 'Callbacks', value: fmtN(c.month), tone: 'muted' },
            ...(s.monthRevenue !== undefined
              ? [{ label: 'Monthly premium', value: fmtMoney(s.monthRevenue, company.currency), hint: 'from approved sales', tone: 'primary' }]
              : []),
          ].map(x => (
            <div key={x.label} className="rounded-lg px-3 py-2.5"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
              <p className="m-0 text-[11px] font-bold uppercase tracking-wider leading-none" style={{ color: 'var(--color-text-secondary)' }}>{x.label}</p>
              <p className="m-0 mt-1.5 text-lg font-bold leading-none tabular-nums" style={{ color: accent(x.tone).fg }}>{x.value}</p>
              <p className="m-0 mt-1.5 text-[11px] leading-none" style={{ color: 'var(--color-text-tertiary)' }}>
                {x.hint || (x.prev !== undefined ? `${fmtN(x.prev)} last month` : 'created this month')}
              </p>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
};

// ── ImpersonateModal ──────────────────────────────────────────────────────────
const ImpersonateModal = ({ data, onClose }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(data.link);
    } catch {
      const el = document.getElementById('imp-link-input');
      if (el) { el.select(); document.execCommand('copy'); }
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <>
      <div className="fixed inset-0 z-50" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
        <div className="rounded-2xl shadow-2xl pointer-events-auto w-full max-w-lg"
          style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>

          <div className="flex items-center justify-between px-5 py-4 rounded-t-2xl"
            style={{ background: 'var(--gradient-sidebar)' }}>
            <div className="flex items-center gap-2">
              <LogIn size={17} className="text-white" />
              <div>
                <p className="text-sm font-bold text-white">Login as User</p>
                <p className="text-xs text-white/70">{data.email}</p>
              </div>
            </div>
            <button onClick={onClose}
              className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30 transition-colors">
              <XCircle size={15} className="text-white" />
            </button>
          </div>

          <div className="px-5 py-4 space-y-4">
            <div className="flex items-start gap-2 p-3 rounded-xl"
              style={{ backgroundColor: 'var(--color-warning-50)', border: '1px solid var(--color-warning-200)' }}>
              <AlertCircle size={14} className="flex-shrink-0 mt-0.5" style={{ color: 'var(--color-warning-600)' }} />
              <p className="text-xs" style={{ color: 'var(--color-warning-700)' }}>
                <strong>Single-use link.</strong> Expires after one click. Open in a private/incognito window to avoid conflicting with your superadmin session.
              </p>
            </div>

            <div>
              <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--color-text-secondary)' }}>One-time login link</p>
              <input
                id="imp-link-input"
                readOnly
                value={data.link}
                className="w-full text-xs rounded-lg px-3 py-2 font-mono"
                style={{
                  backgroundColor: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text-secondary)',
                  outline: 'none',
                }}
              />
            </div>

            <div className="flex gap-2">
              <button onClick={handleCopy}
                className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold transition-all"
                style={{
                  backgroundColor: copied ? 'var(--color-success-50)' : 'var(--color-bg-secondary)',
                  color: copied ? 'var(--color-success-700)' : 'var(--color-text)',
                  border: `1px solid ${copied ? 'var(--color-success-200)' : 'var(--color-border)'}`,
                }}>
                {copied ? <CheckCircle size={14} /> : <Copy size={14} />}
                {copied ? 'Copied!' : 'Copy Link'}
              </button>
              <a href={data.link} target="_blank" rel="noopener noreferrer" onClick={onClose}
                className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90"
                style={{ background: 'var(--gradient-sidebar)' }}>
                <ExternalLink size={14} />
                Open in New Tab
              </a>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

// ── MembersPanel ──────────────────────────────────────────────────────────────
const MembersPanel = ({ companyId, companyName }) => {
  // null = unconfigured → the members CSV keeps its own default column set.
  const { allowedFor } = useExportColumns(['company_members']);
  const { hasPermission, user: authUser, canExport, roControlAllowed } = useAuth();
  const isSuperAdmin = authUser?.role === 'superadmin';
  const [users, setUsers]           = useState([]);
  const [loading, setLoading]       = useState(false);
  const [showCreate, setShowCreate]   = useState(false);
  const [showBulk,   setShowBulk]     = useState(false);
  const [editUser, setEditUser]       = useState(null);
  const [viewUser, setViewUser]       = useState(null);
  const [actionErr, setActionErr]     = useState('');
  const [confirm, setConfirm]         = useState(null); // { id, name, action: 'delete'|'deactivate' }
  const [exportLoading, setExportLoading] = useState(false);
  const [impersonateData,    setImpersonateData]    = useState(null);
  const [impersonateLoading, setImpersonateLoading] = useState(null);
  const [sort, setSort] = useState({ col: 'name', dir: 'asc' });
  // Active/Inactive/All — the roster is loaded once with include_inactive:true
  // (below), so this is a pure client-side split, not a re-fetch.
  const [statusFilter, setStatusFilter] = useState('active');

  // Click a header to sort; click again to flip direction. Client-side — the
  // whole member list is already loaded, no pagination.
  const onSort = (col) => setSort(s => s.col === col ? { col, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'asc' });
  const sortVal = (u, col) => {
    switch (col) {
      case 'name':   return `${u.first_name || ''} ${u.last_name || ''}`.trim().toLowerCase();
      case 'email':  return (u.email || '').toLowerCase();
      case 'role':   return (u.role || '').toLowerCase();
      case 'level':  return (u.role_level || '').toLowerCase();
      case 'status': return u.is_active ? 0 : 1;   // Active first on ascending
      default:       return '';
    }
  };
  const sorted = useMemo(() => {
    const arr = [...users];
    arr.sort((a, b) => {
      const av = sortVal(a, sort.col), bv = sortVal(b, sort.col);
      const cmp = (typeof av === 'number' && typeof bv === 'number') ? av - bv : String(av).localeCompare(String(bv));
      return sort.dir === 'asc' ? cmp : -cmp;
    });
    return arr;
  }, [users, sort]);

  const activeCount = users.filter(u => u.is_active).length;
  const inactiveCount = users.length - activeCount;
  const filtered = statusFilter === 'active' ? sorted.filter(u => u.is_active)
    : statusFilter === 'inactive' ? sorted.filter(u => !u.is_active)
    : sorted;
  const statusTabs = [
    { key: 'active',   label: 'Active',   count: activeCount },
    { key: 'inactive', label: 'Inactive', count: inactiveCount },
    { key: 'all',      label: 'All',      count: users.length },
  ];

  const handleImpersonate = async (u) => {
    setImpersonateLoading(u.user_id);
    try {
      const res = await client.post(`users/${u.user_id}/impersonate`);
      setImpersonateData({ link: res.data.link, email: res.data.email });
    } catch (err) {
      toastError(err, 'Failed to generate login link');
    } finally {
      setImpersonateLoading(null);
    }
  };

  const load = useCallback(() => {
    setLoading(true);
    client.get('users', { params: { company_id: companyId, include_inactive: true } })
      .then(r => setUsers(r.data.users || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [companyId]);

  useEffect(() => { load(); }, [companyId]);

  const toggleActive = async (u) => {
    setActionErr('');
    try {
      await client.put(`users/${u.id}`, { is_active: !u.is_active });
      load();
    } catch (err) {
      setActionErr(err.response?.data?.error || 'Action failed');
    }
  };

  const handleSaveUser = async (formData) => {
    // Password is NOT handled by PUT /users/:id (it only updates name/role) — it
    // must go to the dedicated endpoint that calls Supabase auth.admin
    // updateUserById. Sending it in the profile body silently dropped it, so the
    // new password never took effect. Mirror the useUsers hook: split them.
    const { password, ...profile } = formData;
    // Run details + password independently so a details error can't silently
    // block the password reset. Attribute each failure clearly.
    let detailsErr = null, passwordErr = null;
    try { await client.put(`users/${editUser.id}`, profile); }
    catch (e) { detailsErr = e.response?.data?.error || 'Failed to update user details'; }
    if (password && String(password).trim()) {
      try { await client.put(`users/${editUser.id}/password`, { password: String(password).trim() }); }
      catch (e) { passwordErr = e.response?.data?.error || 'Failed to update password'; }
    }
    load();
    if (detailsErr || passwordErr) {
      throw new Error([detailsErr && `Details: ${detailsErr}`, passwordErr && `Password: ${passwordErr}`].filter(Boolean).join(' · '));
    }
  };

  const deleteUser = async (id) => {
    setActionErr('');
    try {
      await client.delete(`users/${id}`);
      load();
    } catch (err) {
      setActionErr(err.response?.data?.error || 'Delete failed');
    }
    setConfirm(null);
  };

  const handleExportMembers = async () => {
    if (!filtered.length) return;
    setExportLoading(true);
    try {
      // The member rows are already loaded, so there is no list request left for
      // egressAudit to intercept — this soft log was missing entirely, making
      // the members CSV the last unlogged export in the admin shell. Exports
      // whatever the Active/Inactive/All tab currently shows, not the full roster.
      if (!await logClientExport('company_members', filtered.length, { company_id: companyId })) {
        window.alert('Export blocked by your daily limit.');
        return;
      }
      writeExport({
        dataset: 'company_members', surface: 'company_members',
        allowed: allowedFor('company_members'), rows: filtered,
        filename: buildFilename({ dataset: `members-${statusFilter}`, scope: companyName }),
      });
    } finally { setExportLoading(false); }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <PillTabs items={statusTabs} value={statusFilter} onChange={setStatusFilter} />
        <div className="flex items-center gap-2">
          {filtered.length > 0 && canExport('company_data') && (
            <button onClick={handleExportMembers} disabled={exportLoading}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-white disabled:opacity-60"
              style={{ background: 'linear-gradient(135deg,#16a34a,#15803d)' }}>
              <Download size={12} />
              {exportLoading ? 'Exporting…' : 'Export CSV'}
            </button>
          )}
          {hasPermission('create_user') && (
          <button onClick={() => setShowBulk(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors"
            style={{
              border: '1px solid var(--color-border)',
              backgroundColor: 'var(--color-surface)',
              color: 'var(--color-text-secondary)',
            }}>
            <Upload size={13} /> Bulk Upload
          </button>
          )}
          {hasPermission('create_user') && (
          <Button variant="primary" size="sm" onClick={() => setShowCreate(true)} className="flex items-center gap-1.5">
            <PlusCircle size={15} /> Add Member
          </Button>
          )}
        </div>
      </div>

      {actionErr && <p className="text-sm text-error-600">{actionErr}</p>}

      {loading ? (
        <Loading variant="rows" rows={3} />
      ) : users.length === 0 ? (
        <Card className="p-10 text-center">
          <Users size={40} className="mx-auto mb-3 text-text-tertiary" />
          <p className="text-text-secondary text-sm">No members yet. Add the first one.</p>
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="p-10 text-center">
          <Users size={40} className="mx-auto mb-3 text-text-tertiary" />
          <p className="text-text-secondary text-sm">No {statusFilter === 'all' ? '' : `${statusFilter} `}members{statusFilter !== 'all' ? '.' : ' yet.'}</p>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <TableScroll stickyFirst label="Company records">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}>
                  <SortTh col="name"   sort={sort} onSort={onSort}>Name</SortTh>
                  <SortTh col="email"  sort={sort} onSort={onSort}>Email</SortTh>
                  <SortTh col="role"   sort={sort} onSort={onSort}>Role</SortTh>
                  <SortTh col="level"  sort={sort} onSort={onSort}>Level</SortTh>
                  <SortTh col="status" sort={sort} onSort={onSort}>Status</SortTh>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(u => (
                  <tr key={u.id} onClick={() => setViewUser(u)}
                    className="hover:bg-bg-secondary cursor-pointer transition-colors"
                    style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td className="px-3 py-2.5 font-semibold text-text">
                      {[u.first_name, u.last_name].filter(Boolean).join(' ') || '—'}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-text-secondary">{u.email || '—'}</td>
                    <td className="px-3 py-2.5 text-xs text-text-secondary">{u.role || '—'}</td>
                    <td className="px-3 py-2.5 text-xs text-text-secondary capitalize">{u.role_level?.replace(/_/g,' ') || '—'}</td>
                    <td className="px-3 py-2.5">
                      <Badge variant={u.is_active ? 'success' : 'secondary'} size="sm">
                        {u.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center gap-2">
                        {hasPermission('edit_user') && (
                        <button
                          onClick={() => setEditUser(u)}
                          title="Edit user"
                          className="p-1 rounded hover:bg-bg-secondary transition-colors"
                        >
                          <Edit2 size={15} style={{ color: 'var(--color-primary-500)' }} />
                        </button>
                        )}
                        {hasPermission('edit_user') && (
                        <button
                          onClick={() => toggleActive(u)}
                          title={u.is_active ? 'Deactivate' : 'Activate'}
                          className="p-1 rounded hover:bg-bg-secondary transition-colors"
                        >
                          {u.is_active
                            ? <XCircle size={15} className="text-warning-500" />
                            : <CheckCircle size={15} className="text-success-500" />}
                        </button>
                        )}
                        {isSuperAdmin && (
                        <button
                          onClick={() => handleImpersonate(u)}
                          title="Login as this user"
                          disabled={impersonateLoading === u.user_id}
                          className="p-1 rounded hover:bg-primary-50 transition-colors disabled:opacity-50"
                        >
                          {impersonateLoading === u.user_id
                            ? <RefreshCw size={15} className="animate-spin" style={{ color: 'var(--color-primary-500)' }} />
                            : <LogIn size={15} style={{ color: 'var(--color-primary-500)' }} />}
                        </button>
                        )}
                        {hasPermission('delete_user') && roControlAllowed('companies.member_delete') && (
                        <button
                          onClick={() => setConfirm({ id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email })}
                          title="Delete"
                          className="p-1 rounded hover:bg-error-50 dark:hover:bg-error-900 transition-colors"
                        >
                          <Trash2 size={15} className="text-error-500" />
                        </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      )}

      <CreateUserModal
        isOpen={showCreate}
        onClose={() => setShowCreate(false)}
        companyId={companyId}
        onCreated={() => load()}
      />

      <BulkUploadModal
        isOpen={showBulk}
        onClose={() => setShowBulk(false)}
        companyId={companyId}
        onDone={() => load()}
      />

      {editUser && (
        <UserModal
          user={editUser}
          onClose={() => setEditUser(null)}
          onSave={handleSaveUser}
        />
      )}

      {/* Delete confirm modal */}
      {confirm && (
        <Modal isOpen title="Delete Member" onClose={() => setConfirm(null)} size="sm">
          <p className="text-text-secondary text-sm mb-6">
            Permanently delete <strong>{confirm.name}</strong>? This removes them from auth and cannot be undone.
          </p>
          <div className="flex gap-3">
            <Button variant="secondary" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => deleteUser(confirm.id)}>Delete</Button>
          </div>
        </Modal>
      )}

      <UserDetailDrawer user={viewUser} onClose={() => setViewUser(null)} />

      {impersonateData && (
        <ImpersonateModal data={impersonateData} onClose={() => setImpersonateData(null)} />
      )}
    </div>
  );
};

// ── RolesPanel ─────────────────────────────────────────────────────────────────
const RolesPanel = ({ companyId }) => {
  const { hasPermission } = useAuth();
  const [roles, setRoles]           = useState([]);
  const [loading, setLoading]       = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [editRole, setEditRole]     = useState(null);
  const [seeding, setSeeding]       = useState(false);
  const [actionErr, setActionErr]   = useState('');

  const load = useCallback(() => {
    setLoading(true);
    client.get('roles', { params: { company_id: companyId } })
      .then(r => setRoles(r.data.roles || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [companyId]);

  useEffect(() => { load(); }, [companyId]);

  const seedDefaults = async () => {
    setSeeding(true);
    setActionErr('');
    try {
      await client.post('roles/seed-defaults', { company_id: companyId });
      load();
    } catch (err) {
      setActionErr(err.response?.data?.error || 'Seeding failed');
    } finally {
      setSeeding(false);
    }
  };

  const handleCreateRole = async (formData) => {
    await client.post('roles', { ...formData, company_id: companyId });
    load();
    setShowCreate(false);
  };

  const handleEditRole = async (formData) => {
    await client.put(`roles/${editRole.id}`, { description: formData.description, permissions: formData.permissions });
    load();
    setEditRole(null);
  };

  const deleteRole = async (id) => {
    setActionErr('');
    try {
      await client.delete(`roles/${id}`);
      load();
    } catch (err) {
      setActionErr(err.response?.data?.error || 'Delete failed');
    }
  };

  const LEVEL_COLORS = {
    fronter: 'success', closer: 'info', manager: 'warning',
    closer_manager: 'primary', operations_manager: 'info', company_admin: 'error',
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 justify-between flex-wrap">
        <p className="text-sm text-text-secondary">{roles.length} role{roles.length !== 1 ? 's' : ''}</p>
        {hasPermission('manage_roles') && (
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={seedDefaults} loading={seeding} disabled={seeding}>
            Seed Defaults
          </Button>
          <Button variant="primary" size="sm" onClick={() => setShowCreate(true)} className="flex items-center gap-1.5">
            <PlusCircle size={15} /> Add Role
          </Button>
        </div>
        )}
      </div>

      {actionErr && <p className="text-sm text-error-600">{actionErr}</p>}

      {loading ? (
        <Loading variant="rows" rows={3} />
      ) : roles.length === 0 ? (
        <Card className="p-10 text-center">
          <Shield size={40} className="mx-auto mb-3 text-text-tertiary" />
          <p className="text-text-secondary text-sm mb-4">No roles. Seed defaults or add one manually.</p>
          <Button variant="primary" size="sm" onClick={seedDefaults} loading={seeding}>Seed Defaults</Button>
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {roles.map(r => (
            <Card key={r.id} className="p-4">
              <div className="flex items-start justify-between mb-2">
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-text truncate">{r.name}</p>
                  <div className="mt-1">
                    <Badge variant={LEVEL_COLORS[r.level] || 'secondary'} size="sm">
                      {r.level?.replace(/_/g,' ')}
                    </Badge>
                  </div>
                </div>
                {hasPermission('manage_roles') && (
                <div className="flex items-center gap-1 ml-2 flex-shrink-0">
                  <button onClick={() => setEditRole(r)} className="p-1 rounded hover:bg-bg-secondary transition-colors" title="Edit role">
                    <Edit2 size={14} style={{ color: 'var(--color-primary-500)' }} />
                  </button>
                  <button onClick={() => deleteRole(r.id)} className="p-1 rounded hover:bg-error-50 dark:hover:bg-error-900 transition-colors" title="Delete role">
                    <Trash2 size={14} className="text-error-500" />
                  </button>
                </div>
                )}
              </div>
              {r.description && <p className="text-xs text-text-secondary mb-2">{r.description}</p>}
              <p className="text-xs text-text-tertiary">{(r.permissions||[]).length} permissions</p>
            </Card>
          ))}
        </div>
      )}

      {showCreate && (
        <RoleModal
          role={null}
          onClose={() => setShowCreate(false)}
          onSave={handleCreateRole}
        />
      )}

      {editRole && (
        <RoleModal
          role={editRole}
          onClose={() => setEditRole(null)}
          onSave={handleEditRole}
        />
      )}
    </div>
  );
};

// ── SettingsPanel ─────────────────────────────────────────────────────────────
const SettingsPanel = ({ company, onCompanyUpdated }) => {
  const { hasPermission } = useAuth();
  const [name, setName]               = useState(company.name || '');
  const [companyType, setCompanyType] = useState(company.company_type || 'fronter');
  const [internalTz, setInternalTz]   = useState(company.internal_timezone || 'Asia/Karachi');
  const [currency, setCurrency]       = useState(company.currency || DEFAULT_CURRENCY);
  const [saving, setSaving]           = useState(false);
  const [saveErr, setSaveErr]         = useState('');
  const [saveOk, setSaveOk]           = useState(false);


  const saveSettings = async (e) => {
    e.preventDefault();
    setSaving(true); setSaveErr(''); setSaveOk(false);
    try {
      await client.put(`companies/${company.id}`, { name, company_type: companyType, internal_timezone: internalTz, currency });
      setSaveOk(true);
      onCompanyUpdated?.({ ...company, name, company_type: companyType, internal_timezone: internalTz, currency });
      setTimeout(() => setSaveOk(false), 3000);
    } catch (err) {
      setSaveErr(err.response?.data?.error || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      {/* Basic info */}
      <Card className="p-6">
        <h3 className="text-lg font-bold text-text mb-4 flex items-center gap-2"><Settings size={18} /> Company Settings</h3>
        <form onSubmit={saveSettings} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-text-secondary mb-1">Company Name</label>
            <input className="input" value={name} onChange={e => setName(e.target.value)} required />
          </div>

          <div>
            <label className="block text-sm font-medium text-text-secondary mb-2">Company Type</label>
            <div className="flex gap-3">
              {[{ value: 'fronter', label: 'Fronter Company', desc: 'Has fronters who create leads and transfer calls', color: 'success' },
                { value: 'closer', label: 'Closer Company', desc: 'Has closers who receive transfers and close deals', color: 'primary' }
              ].map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setCompanyType(opt.value)}
                  className="flex-1 p-4 rounded-xl border-2 text-left transition-all"
                  style={{
                    borderColor: companyType === opt.value ? `var(--color-${opt.color}-500)` : 'var(--color-border)',
                    background:  companyType === opt.value ? `var(--color-${opt.color}-50)`  : 'transparent',
                  }}
                >
                  <p className="font-semibold text-sm mb-1" style={{ color: `var(--color-${opt.color}-700)` }}>{opt.label}</p>
                  <p className="text-xs text-text-secondary leading-relaxed">{opt.desc}</p>
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-text-secondary mb-1">
              Internal Timezone
              <span className="ml-1.5 text-xs text-text-tertiary">(agent notifications use this time)</span>
            </label>
            <ThemedSelect className="input" value={internalTz} onChange={e => setInternalTz(e.target.value)}>
              {WORLD_TIMEZONES.map(tz => (
                <option key={tz.value} value={tz.value}>{tz.label}</option>
              ))}
            </ThemedSelect>
          </div>

          {/* Sibling of the timezone: both say how this company's own numbers
              are read. The accounting reports and every money default derive
              from this (mig 295) instead of assuming dollars. */}
          <div>
            <label className="block text-sm font-medium text-text-secondary mb-1">
              Currency
              <span className="ml-1.5 text-xs text-text-tertiary">(accounting, payroll, invoices and expenses use this)</span>
            </label>
            <ThemedSelect className="input" value={currency} onChange={e => setCurrency(e.target.value)}>
              {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
            </ThemedSelect>
          </div>

          {saveErr && <p className="text-sm text-error-600">{saveErr}</p>}
          {saveOk  && <p className="text-sm text-success-600">Settings saved.</p>}

          {hasPermission('edit_company') && (
          <div className="pt-2">
            <Button type="submit" variant="primary" loading={saving} disabled={saving}>Save Settings</Button>
          </div>
          )}
        </form>
      </Card>

    </div>
  );
};

// ── NumbersPanel ──────────────────────────────────────────────────────────────
const NUM_STATUS_BADGE = { active: 'success', claimable: 'warning', released: 'secondary' };

const NumbersPanel = ({ companyId }) => {
  const [rows, setRows]         = useState([]);
  const [total, setTotal]       = useState(0);
  const [loading, setLoading]   = useState(false);
  const [search, setSearch]     = useState('');
  const [status, setStatus]     = useState('');
  const [page, setPage]         = useState(1);
  const [selected, setSelected] = useState(null);
  const LIMIT = 50;

  const load = useCallback(async (p = 1) => {
    setLoading(true);
    try {
      const res = await client.get('compliance/callback-numbers', {
        params: { company_id: companyId, search: search || undefined, status: status || undefined, page: p, limit: LIMIT },
      });
      setRows(res.data.numbers || []);
      setTotal(res.data.total || 0);
      setPage(p);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [companyId, search, status]);

  useEffect(() => { load(1); }, [companyId]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-48">
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--color-text-tertiary)' }} />
          <input value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => e.key === 'Enter' && load(1)}
            placeholder="Search phone…" className="input pl-9 text-sm" />
        </div>
        <ThemedSelect value={status} onChange={e => setStatus(e.target.value)} className="input text-sm w-40">
          <option value="">All statuses</option>
          {['active','claimable','released'].map(s => <option key={s} value={s}>{s.charAt(0).toUpperCase()+s.slice(1)}</option>)}
        </ThemedSelect>
        <button onClick={() => load(1)} className="px-4 py-2 rounded-xl text-sm font-semibold text-white" style={{ background: 'var(--gradient-sidebar)' }}>
          Search · {total}
        </button>
      </div>

      {loading ? (
        <Loading variant="rows" rows={3} />
      ) : rows.length === 0 ? (
        <p className="text-center text-text-secondary py-8 text-sm">No callback numbers.</p>
      ) : (
        <Card className="overflow-hidden">
          <TableScroll stickyFirst label="Company records">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}>
                  {['Phone Number','Owner','Status','Attempts','Last Outcome'].map(h => (
                    <th key={h} className="px-3 py-2.5 text-left text-xs font-bold text-text-secondary uppercase">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} onClick={() => setSelected(r)}
                    className="hover:bg-bg-secondary cursor-pointer transition-colors"
                    style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <Hash size={11} style={{ color: 'var(--color-primary-500)', flexShrink: 0 }} />
                        <span className="font-mono font-semibold text-text">{r.phone_number}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-text-secondary">{r.owner_name || <span className="italic opacity-60">Unowned</span>}</td>
                    <td className="px-3 py-2.5">
                      <Badge variant={NUM_STATUS_BADGE[r.status] || 'secondary'} size="sm">
                        {r.status?.charAt(0).toUpperCase()+r.status?.slice(1)}
                      </Badge>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-center text-text-secondary">{r.attempt_count ?? 0}</td>
                    <td className="px-3 py-2.5 text-xs text-text-secondary capitalize">{r.last_outcome?.replace(/_/g,' ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
          {total > LIMIT && (
            <div className="flex items-center justify-between px-4 py-3" style={{ borderTop: '1px solid var(--color-border)' }}>
              <span className="text-xs text-text-secondary">{(page-1)*LIMIT+1}–{Math.min(page*LIMIT,total)} of {total}</span>
              <div className="flex gap-2">
                <button disabled={page===1} onClick={() => load(page-1)} className="px-3 py-1 rounded text-xs font-semibold disabled:opacity-40" style={{color:'var(--color-text-secondary)'}}>Prev</button>
                <button disabled={page*LIMIT>=total} onClick={() => load(page+1)} className="px-3 py-1 rounded text-xs font-semibold disabled:opacity-40" style={{color:'var(--color-text-secondary)'}}>Next</button>
              </div>
            </div>
          )}
        </Card>
      )}

      {selected && (
        <CallbackNumberDetailDrawer
          numberId={selected.id}
          numberRow={selected}
          onClose={() => setSelected(null)}
          apiBase="compliance/callback-numbers"
        />
      )}
    </div>
  );
};

// ── main CompanyDetail ────────────────────────────────────────────────────────
const CompanyDetail = ({ company: initialCompany, onBack, onUpdate }) => {
  const { hasPermission } = useAuth();
  const [activeTab, setActiveTab] = useState('overview');
  const [refresh, setRefresh]     = useState(0);
  const [company, setCompany]     = useState(initialCompany);
  const prevId = useRef(initialCompany.id);

  // Reset panel when a different company is selected (guards against missing key prop)
  useEffect(() => {
    if (initialCompany.id !== prevId.current) {
      prevId.current = initialCompany.id;
      setActiveTab('overview');
      setRefresh(0);
    }
    setCompany(initialCompany);
  }, [initialCompany]);

  const TABS = [
    { key: 'overview',   label: 'Overview',  icon: BarChart3  },
    ...(hasPermission('view_company_members') ? [{ key: 'members',   label: 'Members',   icon: Users      }] : []),
    ...(hasPermission('manage_roles')         ? [{ key: 'roles',     label: 'Roles',     icon: Shield     }] : []),
    ...(hasPermission('edit_company')         ? [{ key: 'settings',  label: 'Settings',  icon: Settings   }] : []),
    { key: 'transfers',  label: 'Transfers',    icon: Send       },
    { key: 'sales',      label: 'Sales',        icon: DollarSign },
    { key: 'callbacks',  label: 'Callbacks',    icon: Calendar   },
    { key: 'numbers',    label: 'Call Numbers', icon: Hash       },
  ];

  const handleCompanyUpdated = (updated) => {
    setCompany(updated);
    onUpdate?.(updated);
  };

  return (
    <div>
      {/* ── header ─────────────────────────────────────────────────────── */}
      <div className="flex items-center gap-3 mb-4 pb-4"
        style={{ borderBottom: '1px solid var(--color-border)' }}>

        {/* logo or icon */}
        <div className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 overflow-hidden"
          style={{
            background: company.logo_url ? 'transparent' : 'var(--gradient-sidebar)',
            border: `1px solid var(--color-border)`,
          }}>
          {company.logo_url
            ? <img src={company.logo_url} alt="" className="w-full h-full object-cover"
                onError={e => { e.target.style.display = 'none'; }} />
            : <Building2 size={16} className="text-white" />
          }
        </div>

        {/* name + meta */}
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-bold text-text leading-tight truncate">{company.name}</h2>
          <div className="flex items-center gap-2 mt-0.5 flex-wrap">
            {company.slug && (
              <span className="text-[11px] font-mono text-text-secondary">{company.slug}</span>
            )}
            <Badge variant={company.is_active ? 'success' : 'secondary'} size="sm">
              {company.is_active ? 'Active' : 'Inactive'}
            </Badge>
            {company.company_type && (
              <Badge variant={company.company_type === 'fronter' ? 'success' : 'primary'} size="sm">
                {company.company_type === 'fronter' ? 'Fronter' : 'Closer'}
              </Badge>
            )}
            {company.created_at && (
              <span className="text-[11px] text-text-secondary hidden sm:inline">
                Since {new Date(company.created_at).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}
              </span>
            )}
          </div>
        </div>

        {/* actions */}
        <div className="flex items-center gap-1 flex-shrink-0">
          <button onClick={() => setRefresh(r => r + 1)}
            className="p-2 rounded-lg hover:bg-bg-secondary transition-colors" title="Refresh data">
            <RefreshCw size={14} style={{ color: 'var(--color-text-secondary)' }} />
          </button>
          {onBack && (
            <button onClick={onBack}
              className="p-2 rounded-lg hover:bg-bg-secondary transition-colors" title="Deselect company">
              <ArrowLeft size={14} style={{ color: 'var(--color-text-secondary)' }} />
            </button>
          )}
        </div>
      </div>

      {/* ── tabs ───────────────────────────────────────────────────────── */}
      <div className="flex gap-0.5 mb-5 p-1 rounded-xl overflow-x-auto"
        style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
        {TABS.map(t => (
          <button key={t.key} onClick={() => setActiveTab(t.key)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 whitespace-nowrap flex-shrink-0"
            style={{
              backgroundColor: activeTab === t.key ? 'var(--color-surface)' : 'transparent',
              color:            activeTab === t.key ? 'var(--color-primary-600)' : 'var(--color-text-secondary)',
              boxShadow:        activeTab === t.key ? 'var(--shadow-sm)' : 'none',
            }}>
            <t.icon size={13} />
            {t.label}
          </button>
        ))}
      </div>

      {/* panels */}
      {activeTab === 'overview'   && <OverviewPanel  key={`ov-${refresh}`} companyId={company.id} />}
      {activeTab === 'members'    && <MembersPanel   key={`mb-${refresh}`} companyId={company.id} companyName={company.name} />}
      {activeTab === 'roles'      && <RolesPanel     key={`ro-${refresh}`} companyId={company.id} />}
      {activeTab === 'settings'   && <SettingsPanel  key={`st-${refresh}`} company={company} onCompanyUpdated={handleCompanyUpdated} />}
      {activeTab === 'transfers'  && <RecordsPanel   key={`tr-${refresh}`} companyId={company.id} type="transfers" companyName={company.name} />}
      {activeTab === 'sales'      && <RecordsPanel   key={`sa-${refresh}`} companyId={company.id} type="sales" companyName={company.name} />}
      {activeTab === 'callbacks'  && <RecordsPanel   key={`cb-${refresh}`} companyId={company.id} type="callbacks" companyType={company.company_type} companyName={company.name} />}
      {activeTab === 'numbers'    && <NumbersPanel   key={`nb-${refresh}`} companyId={company.id} />}
    </div>
  );
};

export default CompanyDetail;
