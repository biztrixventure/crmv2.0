// ============================================================================
// Delinquent -- policy CANCELLED and first monthly payment NOT received.
//
// The rule (2026-12-10, the operator's "0 0"): the policy is cancelled AND its
// 1st Monthly Status is a decline. An ACTIVE policy with a declined payment is
// a customer to call and lives on First Monthly -> Declined; once the policy
// is cancelled it leaves that call list and is recorded here.
//
// One source: the 1st Monthly Status. The client's Delinquent report is no
// longer uploaded or read. A row leaves when its status is changed to
// something that is not a decline, or when the policy is made active again.
// The status prints the day it was last changed.
//
// An agent sees their own clients' policies. Click the customer to open the
// policy; click the status to change it (canWork).
// ============================================================================
import { useState, useEffect, useCallback, useMemo } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import client from '../../api/client';
import { peekList, getList } from './listCache';
import { warm } from './policyCache';
import { PickTh, useClientSort, useColumnFilters } from './sxSort';
import ChartsButton from './SxCharts';
import { day, dayOfStamp, errText } from './supportFormat';
import { fmTone } from './fmTone';
import { todayET } from '../../utils/timezone';
import StepDialog from './StepDialog';
import SxDateRange from './SxDateRange';

const NO_ROWS = [];
const NO_RANGE = { from: '', to: '' };
const etDay = (v) => (v ? new Date(v).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '');
// A row with no such day drops out while that date filter is on.
const inRange = (d, r) => (!r.from && !r.to) || (!!d && (!r.from || d >= r.from) && (!r.to || d <= r.to));
const COLS = [
  ['policy', 'Policy #'], ['customer', 'Customer'], ['phone', 'CLI'], ['client', 'Client'], ['policy_date', 'Policy date'],
  ['cancelled', 'Cancelled on'], ['reason', 'Cancellation reason'], ['monthly', '1st Monthly date'],
  ['status', '1st Monthly Status'], ['days', 'Days late'], ['changed', 'Status changed on'], ['note', 'Notes'],
];
const monthlyOf = (r) => (r.sale?.monthly_date && r.sale.monthly_date !== '-' ? r.sale.monthly_date : '');
// How long the first monthly payment has been unpaid: the 1st monthly date to
// today (US Eastern). Every row here is an unpaid payment, so every row with a
// real date counts. null = no date to count from, or the date is still ahead.
const lateDays = (r, today) => {
  const m = monthlyOf(r);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m)) return null;
  const n = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${m}T00:00:00Z`)) / 86400000);
  return n > 0 ? n : null;
};
const lateText = (n) => (n == null ? '' : `${n} day${n === 1 ? '' : 's'} late`);

export default function Delinquent({ me, canWork = false, onOpenSale, onExport }) {
  const [edit, setEdit] = useState(null);
  // What was read before shows at once; it is re-read behind the screen.
  const [data, setData] = useState(() => peekList('support/delinquent') || null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Three date filters, each on the loaded list: the policy date, the day the
  // policy was cancelled, and the day the 1st Monthly Status was last changed.
  const [policyRange, setPolicyRange] = useState(NO_RANGE);
  const [cancelRange, setCancelRange] = useState(NO_RANGE);
  const [statusRange, setStatusRange] = useState(NO_RANGE);
  const dated = [policyRange, cancelRange, statusRange].some((r) => r.from || r.to);
  const base = useMemo(() => {
    const all = data?.rows || NO_ROWS;
    if (!dated) return all;
    return all.filter((r) => inRange(String(r.sale?.sale_date || '').slice(0, 10), policyRange)
      && inRange(String(r.sale?.cancellation_date || '').slice(0, 10), cancelRange)
      && inRange(etDay(r.final?.done_at), statusRange));
  }, [data, dated, policyRange, cancelRange, statusRange]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      setData(await getList('support/delinquent'));
    } catch (e) { if (!peekList('support/delinquent')) setData(null); setError(errText(e, 'Could not load the delinquent list.')); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const name = (r) => r.sale?.customer_name || r.customer_name || '(no name)';
  const changed = (r) => (r.final?.done_at ? dayOfStamp(r.final.done_at) : '');
  const today = todayET();
  const late = (r) => lateText(lateDays(r, today));
  const cols = useColumnFilters(base, {
    policy: (r) => r.policy_number, customer: name, phone: (r) => r.sale?.customer_phone, client: (r) => r.sale?.client_name,
    policy_date: (r) => [r.sale?.sale_date, day(r.sale?.sale_date)],
    cancelled: (r) => [r.sale?.cancellation_date, day(r.sale?.cancellation_date)],
    reason: (r) => r.cancel_reason,
    monthly: (r) => [monthlyOf(r), day(monthlyOf(r))],
    status: (r) => [r.final?.result, r.final?.result_label || ''],
    days: (r) => [late(r), late(r) || 'Nothing to count'],
    changed, note: (r) => r.final?.note,
  });
  const rows = useClientSort(cols.visible, {
    policy: (r) => r.policy_number, customer: name, phone: (r) => r.sale?.customer_phone, client: (r) => r.sale?.client_name,
    policy_date: (r) => r.sale?.sale_date, cancelled: (r) => r.sale?.cancellation_date, reason: (r) => r.cancel_reason,
    monthly: monthlyOf, status: (r) => r.final?.result_label, changed: (r) => r.final?.done_at, note: (r) => r.final?.note,
    days: (r) => lateDays(r, today),
  });
  const th = { sort: rows.sort, onSort: rows.setSort };

  const exportRows = () => onExport(
    'delinquent.csv',
    ['Policy #', 'Customer', 'CLI', 'Client', 'Policy date', 'Cancelled on', 'Cancellation reason', '1st Monthly date', '1st Monthly Status', 'Days late', 'Status changed on', 'Status from', 'Notes'],
    rows.sorted.map((r) => [r.policy_number, name(r), r.sale?.customer_phone || '', r.sale?.client_name || '', day(r.sale?.sale_date),
      day(r.sale?.cancellation_date), r.cancel_reason || '', day(monthlyOf(r)), r.final?.result_label || '', late(r), changed(r),
      r.final?.source === 'file' ? 'Uploaded report' : 'Agent', r.final?.note || '']),
  );

  return (
    <>
      <div className="sx-searchbar">
        <b>Delinquent{data ? ` (${dated ? `${base.length} of ${data.total}` : data.total})` : ''}</b>
        <span>Policy cancelled and first monthly payment not received, or 1st Monthly Status "Cancelled".</span>
        <SxDateRange value={policyRange} onChange={setPolicyRange} label="Policy date" emptyLabel="All dates" />
        <SxDateRange value={cancelRange} onChange={setCancelRange} label="Cancelled on" emptyLabel="All dates" />
        <SxDateRange value={statusRange} onChange={setStatusRange} label="Status date" emptyLabel="All dates" />
        {dated && (
          <button type="button" className="sx-btn" onClick={() => { setPolicyRange(NO_RANGE); setCancelRange(NO_RANGE); setStatusRange(NO_RANGE); }}>Clear dates</button>
        )}
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        <ChartsButton title="Delinquent" disabled={!rows.sorted.length} rows={cols.visible} cell={cols.cell}
          dims={[['status', '1st Monthly Status'], ['reason', 'Cancellation reason'], ['client', 'Client'], ['cancelled', 'Cancelled on'], ['changed', 'Status changed on']]} />
        {onExport && data && (
          <button type="button" className="sx-btn" disabled={!rows.sorted.length} onClick={exportRows}><Download size={14} /> Export</button>
        )}
      </div>
      <div className="sx-body" style={{ paddingTop: 8 }}>
        {error && <div className="sx-note bad">{error}</div>}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          Every cancelled policy whose 1st Monthly Status is a decline. It fills itself: no report file is uploaded.
          An active policy with a declined payment is not here; it is on First Monthly, Declined, where it is called.
          It moves here when the policy is cancelled. A policy whose 1st Monthly Status is "Cancelled" is here too, active or not.{canWork ? ' Click a status to change it.' : ''} Click any column name to filter or sort by it.
          {' '}<b>Days late</b> = from the 1st monthly date to today.
        </div>
        {cols.active.length > 0 && (
          <div className="sx-note" style={{ marginBottom: 6 }}>
            Filtered by {cols.active.map((k) => COLS.find(([c]) => c === k)?.[1] || k).join(', ')}: {cols.visible.length} of {base.length}.{' '}
            <button type="button" className="sx-link" onClick={cols.clear}>Clear all filters</button>
          </div>
        )}
        <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 300px)' }}>
          <table className="sx-grid">
            <thead>
              <tr>
                {COLS.map(([k, label]) => <PickTh key={k} label={label} k={k} {...th} {...cols.pick(k)} />)}
              </tr>
            </thead>
            <tbody>
              {!loading && rows.sorted.length === 0 && (
                <tr><td colSpan={COLS.length}><div className="sx-empty">
                  {cols.active.length || dated ? 'Nobody on the list matches the filters.' : 'No cancelled policy has a declined first monthly payment, and none has the status "Cancelled".'}
                </div></td></tr>
              )}
              {rows.sorted.map((r) => (
                <tr key={r.sale_id}>
                  <td className="nowrap">{r.policy_number}</td>
                  <td className="nowrap">
                    {onOpenSale && r.sale
                      ? <button type="button" className="sx-link" {...warm(r.sale.id)} onClick={() => onOpenSale(r.sale.id)}>{name(r)}</button>
                      : name(r)}
                  </td>
                  <td className="nowrap">{r.sale?.customer_phone || ''}</td>
                  <td className="nowrap">{r.sale?.client_name || ''}</td>
                  <td className="nowrap">{day(r.sale?.sale_date)}</td>
                  <td className="nowrap fm-declined">{day(r.sale?.cancellation_date)}</td>
                  <td>{r.cancel_reason}</td>
                  <td className="nowrap">{day(monthlyOf(r))}</td>
                  <td className={`nowrap ${fmTone(r.final?.result)}`}>
                    {canWork && r.sale
                      ? (
                        <button type="button" className="fm-btn" onClick={() => setEdit({
                          saleId: r.sale.id, step: 'final', stepLabel: '1st Monthly Status', customer: name(r), phone: r.sale.customer_phone,
                          policy: r.policy_number, monthlyDate: monthlyOf(r), result: r.final?.result, note: r.final?.note,
                        })}>{r.final?.result_label || 'Set status'}</button>
                      )
                      : (r.final?.result_label || '')}
                    {r.final?.source === 'file' && <span className="fm-file"> (file)</span>}
                  </td>
                  <td className={`nowrap ${late(r) ? 'fm-declined' : ''}`} title="From the 1st monthly date to today">{late(r)}</td>
                  <td className="nowrap">{changed(r)}</td>
                  <td className="story">{r.final?.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {edit && me && (
        <StepDialog target={edit} fmCfg={me.first_monthly || { results: [], statuses: [] }} onClose={() => setEdit(null)}
          onSaved={async () => { setEdit(null); await load(); }} />
      )}
    </>
  );
}
