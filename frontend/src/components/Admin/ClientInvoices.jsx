// Client Invoices (mig 374). Superadmin only.
//
// The list is every policy whose 1st Monthly Status is Approved AND whose
// payment support marked as charged. "Charged date" is the day that status
// became Approved. The server sends every row; filters, sort and the export
// work on what is loaded, so the file is always exactly what is on screen.
//
// The only thing saved here is the invoice mark (sent or not + its date), for
// one policy or for every ticked policy at once.
import { useState, useEffect, useCallback, useMemo } from 'react';
import { FileText, Download, RefreshCw, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import client from '../../api/client';
import { Alert } from '../UI';
import { auditedCSV } from '../../utils/moduleExport';

const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const money = (n) => (n === null || n === undefined ? '' : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

// ONE catalog: the table, the sort and the CSV all read it.
const COLS = [
  { key: 'policy_date',   label: 'Policy Date',   show: (r) => day(r.policy_date),   csv: (r) => r.policy_date || '' },
  { key: 'charged_date',  label: 'Charged Date',  show: (r) => day(r.charged_date),  csv: (r) => r.charged_date || '' },
  { key: 'cli',           label: 'CLI',           show: (r) => r.cli,                csv: (r) => r.cli },
  { key: 'customer_name', label: 'CX Name',       show: (r) => r.customer_name,      csv: (r) => r.customer_name },
  { key: 'client_name',   label: 'Client Name',   show: (r) => r.client_name,        csv: (r) => r.client_name },
  { key: 'dp_amount',     label: 'DP Amount',     show: (r) => money(r.dp_amount),   csv: (r) => r.dp_amount ?? '', num: true },
  { key: 'discount',      label: 'Discount',      show: (r) => money(r.discount),    csv: (r) => r.discount ?? '', num: true },
  { key: 'fronter_name',  label: 'Fronter',       show: (r) => r.fronter_name,       csv: (r) => r.fronter_name },
  { key: 'closer_name',   label: 'Closer',        show: (r) => r.closer_name,        csv: (r) => r.closer_name },
  { key: 'company_name',  label: 'Company',       show: (r) => r.company_name,       csv: (r) => r.company_name },
  { key: 'policy_number', label: 'Policy Number', show: (r) => r.policy_number,      csv: (r) => r.policy_number },
  { key: 'reference_no',  label: 'Reference #',   show: (r) => r.reference_no,       csv: (r) => r.reference_no },
];
const PICKS = [
  ['client_name', 'All clients'], ['company_name', 'All companies'],
  ['closer_name', 'All closers'], ['fronter_name', 'All fronters'],
];
const EMPTY = { q: '', client_name: '', company_name: '', closer_name: '', fronter_name: '', invoice: '', cFrom: '', cTo: '', pFrom: '', pTo: '', iFrom: '', iTo: '' };

const inputStyle = { backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-text)' };
const inputCls = 'px-2 py-1.5 rounded-lg text-sm';
const inRange = (d, from, to) => (!from || (d && d >= from)) && (!to || (d && d <= to));

function Range({ label, from, to, onFrom, onTo }) {
  return (
    <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
      <span className="font-semibold whitespace-nowrap">{label}</span>
      <input type="date" value={from} onChange={(e) => onFrom(e.target.value)} className={inputCls} style={inputStyle} aria-label={`${label} from`} />
      <span>to</span>
      <input type="date" value={to} onChange={(e) => onTo(e.target.value)} className={inputCls} style={inputStyle} aria-label={`${label} to`} />
    </label>
  );
}

export default function ClientInvoices() {
  const [rows, setRows]       = useState(null);
  const [error, setError]     = useState('');
  const [f, setF]             = useState(EMPTY);
  const [sort, setSort]       = useState({ key: 'charged_date', dir: 'desc' });
  const [picked, setPicked]   = useState(() => new Set());
  const [bulkDate, setBulkDate] = useState(todayET);
  const [busy, setBusy]       = useState(false);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await client.get('client-invoices');
      setRows(r.data.rows || []); setError('');
    } catch (e) {
      setRows([]);
      setError(e.response?.data?.error || 'Could not load the invoice report.');
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));
  const options = useMemo(() => {
    const out = {};
    PICKS.forEach(([k]) => { out[k] = [...new Set((rows || []).map((r) => r[k]).filter(Boolean))].sort((a, b) => a.localeCompare(b)); });
    return out;
  }, [rows]);

  const shown = useMemo(() => {
    const q = f.q.trim().toLowerCase();
    const list = (rows || []).filter((r) => {
      if (PICKS.some(([k]) => f[k] && r[k] !== f[k])) return false;
      if (f.invoice === 'sent' && !r.invoice_sent) return false;
      if (f.invoice === 'not_sent' && r.invoice_sent) return false;
      if (!inRange(r.charged_date, f.cFrom, f.cTo)) return false;
      if (!inRange(r.policy_date, f.pFrom, f.pTo)) return false;
      if ((f.iFrom || f.iTo) && !inRange(r.invoice_date, f.iFrom, f.iTo)) return false;
      if (q && ![r.customer_name, r.cli, r.policy_number, r.reference_no, r.client_name, r.closer_name, r.fronter_name, r.company_name]
        .some((v) => String(v || '').toLowerCase().includes(q))) return false;
      return true;
    });
    const col = COLS.find((c) => c.key === sort.key);
    const val = (r) => (sort.key === 'invoice' ? `${r.invoice_sent ? 1 : 0}${r.invoice_date || ''}` : r[sort.key]);
    const mul = sort.dir === 'asc' ? 1 : -1;
    return list.sort((a, b) => {
      const x = val(a); const y = val(b);
      const blankX = x === null || x === undefined || x === ''; const blankY = y === null || y === undefined || y === '';
      if (blankX || blankY) return blankX === blankY ? 0 : (blankX ? 1 : -1);   // blanks last, either way
      return (col?.num ? x - y : String(x).localeCompare(String(y))) * mul;
    });
  }, [rows, f, sort]);

  const totals = useMemo(() => ({
    dp: shown.reduce((s, r) => s + (r.dp_amount || 0), 0),
    discount: shown.reduce((s, r) => s + (r.discount || 0), 0),
    sent: shown.filter((r) => r.invoice_sent).length,
  }), [shown]);

  // The ticks that are still on screen: a filter must not leave hidden rows ticked.
  const pickedShown = useMemo(() => shown.filter((r) => picked.has(r.sale_id)).map((r) => r.sale_id), [shown, picked]);
  const allTicked = shown.length > 0 && pickedShown.length === shown.length;
  const toggleAll = () => setPicked(allTicked ? new Set() : new Set(shown.map((r) => r.sale_id)));
  const toggle = (id) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const mark = async (ids, sent, date) => {
    if (!ids.length || busy) return;
    if (sent && !date) { toast.error('Pick the invoice date first.'); return; }
    setBusy(true);
    try {
      const r = await client.post('client-invoices/mark', { sale_ids: ids, invoice_sent: sent, invoice_date: sent ? date : null });
      const done = new Set(ids);
      setRows((prev) => (prev || []).map((x) => (done.has(x.sale_id)
        ? { ...x, invoice_sent: r.data.invoice_sent, invoice_date: r.data.invoice_date } : x)));
      if (ids.length > 1) { toast.success(`${r.data.updated} ${r.data.updated === 1 ? 'policy' : 'policies'} marked ${sent ? 'sent' : 'not sent'}.`); setPicked(new Set()); }
    } catch (e) {
      toast.error(e.response?.data?.error || 'That did not save. Try again.');
    } finally { setBusy(false); }
  };

  const exportCsv = async () => {
    if (exporting || !shown.length) return;
    setExporting(true);
    try {
      const headers = [...COLS.map((c) => c.label), 'Invoice Sent', 'Invoice Date'];
      const data = shown.map((r) => [...COLS.map((c) => c.csv(r)), r.invoice_sent ? 'Yes' : 'No', r.invoice_date || '']);
      const res = await auditedCSV('client_invoices', data, headers, `client-invoices-${todayET()}.csv`, f);
      if (!res.ok) toast.error(res.error);
    } finally { setExporting(false); }
  };

  const sortBy = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  const arrow = (key) => (sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '');
  const filtered = Object.keys(EMPTY).some((k) => f[k]);
  const th = 'px-3 py-2 text-left text-xs font-semibold whitespace-nowrap select-none cursor-pointer';
  const td = 'px-3 py-2 whitespace-nowrap';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <FileText size={18} style={{ color: 'var(--color-primary-600)' }} />
        <div className="mr-auto">
          <p className="font-bold" style={{ color: 'var(--color-text)' }}>Client Invoices</p>
          <p className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            Policies with 1st Monthly Status Approved and payment charged by support. Charged date is the day the status became Approved.
          </p>
        </div>
        <button type="button" onClick={load} className="px-3 py-1.5 rounded-lg text-sm flex items-center gap-1" style={inputStyle}>
          <RefreshCw size={14} /> Refresh
        </button>
        <button type="button" onClick={exportCsv} disabled={exporting || !shown.length}
          className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white flex items-center gap-1 disabled:opacity-50"
          style={{ backgroundColor: 'var(--color-primary-600)' }}>
          <Download size={14} /> {exporting ? 'Exporting…' : `Export (${shown.length.toLocaleString()})`}
        </button>
      </div>

      {error && <Alert variant="error">{error}</Alert>}

      <div className="rounded-2xl p-3 space-y-2" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2" style={{ color: 'var(--color-text-tertiary)' }} />
            <input value={f.q} onChange={(e) => set('q')(e.target.value)} placeholder="Name, CLI, policy or reference #"
              className={`${inputCls} pl-7 w-64`} style={inputStyle} aria-label="Search" />
          </div>
          {PICKS.map(([k, all]) => (
            <select key={k} value={f[k]} onChange={(e) => set(k)(e.target.value)} className={inputCls} style={inputStyle} aria-label={all}>
              <option value="">{all}</option>
              {options[k].map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          ))}
          <select value={f.invoice} onChange={(e) => set('invoice')(e.target.value)} className={inputCls} style={inputStyle} aria-label="Invoice status">
            <option value="">Invoice: all</option>
            <option value="sent">Invoice sent</option>
            <option value="not_sent">Invoice not sent</option>
          </select>
          {filtered && (
            <button type="button" onClick={() => setF(EMPTY)} className="px-2 py-1.5 text-xs font-semibold flex items-center gap-1" style={{ color: 'var(--color-primary-600)' }}>
              <X size={13} /> Clear all
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Range label="Charged date" from={f.cFrom} to={f.cTo} onFrom={set('cFrom')} onTo={set('cTo')} />
          <Range label="Policy date" from={f.pFrom} to={f.pTo} onFrom={set('pFrom')} onTo={set('pTo')} />
          <Range label="Invoice date" from={f.iFrom} to={f.iTo} onFrom={set('iFrom')} onTo={set('iTo')} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm" style={{ color: 'var(--color-text)' }}>
        <span><b>{shown.length.toLocaleString()}</b> policies</span>
        <span>Invoice sent: <b>{totals.sent.toLocaleString()}</b></span>
        <span>Not sent: <b>{(shown.length - totals.sent).toLocaleString()}</b></span>
        <span>DP total: <b>{money(totals.dp)}</b></span>
        <span>Discount total: <b>{money(totals.discount)}</b></span>
      </div>

      {pickedShown.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-2" style={{ backgroundColor: 'var(--color-primary-50, #eff6ff)', border: '1px solid var(--color-border)' }}>
          <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>{pickedShown.length.toLocaleString()} ticked</span>
          <label className="text-xs flex items-center gap-1" style={{ color: 'var(--color-text-secondary)' }}>
            Invoice date
            <input type="date" value={bulkDate} onChange={(e) => setBulkDate(e.target.value)} className={inputCls} style={inputStyle} />
          </label>
          <button type="button" disabled={busy} onClick={() => mark(pickedShown, true, bulkDate)}
            className="px-3 py-1.5 rounded-lg text-xs font-bold text-white disabled:opacity-50" style={{ backgroundColor: '#15803d' }}>
            Mark invoice sent
          </button>
          <button type="button" disabled={busy} onClick={() => mark(pickedShown, false)}
            className="px-3 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50" style={inputStyle}>
            Mark not sent
          </button>
          <button type="button" onClick={() => setPicked(new Set())} className="text-xs font-semibold" style={{ color: 'var(--color-text-secondary)' }}>Untick all</button>
        </div>
      )}

      <div className="rounded-2xl overflow-x-auto" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
        <table className="w-full text-sm">
          <thead>
            <tr style={{ borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
              <th className="px-3 py-2 w-8">
                <input type="checkbox" checked={allTicked} onChange={toggleAll} aria-label="Tick every policy shown" />
              </th>
              {COLS.map((c) => (
                <th key={c.key} className={th} onClick={() => sortBy(c.key)}>{c.label}{arrow(c.key)}</th>
              ))}
              <th className={th} onClick={() => sortBy('invoice')}>Invoice Sent{arrow('invoice')}</th>
            </tr>
          </thead>
          <tbody>
            {rows === null ? (
              <tr><td colSpan={COLS.length + 2} className="px-3 py-8 text-center" style={{ color: 'var(--color-text-secondary)' }}>Loading…</td></tr>
            ) : shown.length === 0 ? (
              <tr><td colSpan={COLS.length + 2} className="px-3 py-8 text-center" style={{ color: 'var(--color-text-secondary)' }}>
                {filtered ? 'No policy matches these filters.' : 'No policy has an approved 1st monthly payment charged by support yet.'}
              </td></tr>
            ) : shown.map((r) => (
              <tr key={r.sale_id} style={{ borderBottom: '1px solid var(--color-border)', color: 'var(--color-text)' }}>
                <td className="px-3 py-2">
                  <input type="checkbox" checked={picked.has(r.sale_id)} onChange={() => toggle(r.sale_id)} aria-label={`Tick ${r.customer_name}`} />
                </td>
                {COLS.map((c) => (
                  <td key={c.key} className={td} style={c.num ? { textAlign: 'right', fontVariantNumeric: 'tabular-nums' } : undefined}>{c.show(r) || '—'}</td>
                ))}
                <td className={td}>
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1 text-xs font-semibold" style={{ color: r.invoice_sent ? '#15803d' : 'var(--color-text-secondary)' }}>
                      <input type="checkbox" checked={r.invoice_sent} disabled={busy}
                        onChange={(e) => mark([r.sale_id], e.target.checked, r.invoice_date || todayET())} />
                      {r.invoice_sent ? 'Sent' : 'Not sent'}
                    </label>
                    {r.invoice_sent && (
                      <input type="date" value={r.invoice_date || ''} disabled={busy} className={inputCls} style={inputStyle}
                        aria-label="Invoice date"
                        onChange={(e) => { if (e.target.value) mark([r.sale_id], true, e.target.value); }} />
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
