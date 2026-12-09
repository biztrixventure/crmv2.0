// ============================================================================
// Delinquent -- ACTIVE policies whose payment is not received (mig 361).
//
// The rule: policy active AND payment not received. A cancelled policy is
// never here -- there is nothing left to collect, so nobody should call.
//
// A policy whose 1st Monthly Status is a DECLINE is listed without any report:
// the row is marked "status" and has no days / amounts. Changing that status
// to Approved (here, or on First Monthly) takes it off, and so does cancelling
// the policy. The status prints the day it was last changed.
//
// When the client's Delinquent report IS uploaded (Support Reports -> Report
// Files) its policies are listed too, matched by Policy Number, and it
// replaces the previous report's list.
//
// An agent sees their own clients' policies. Click the customer to open the
// policy and log the call; click the status to change it (canWork).
// ============================================================================
import { useState, useEffect, useCallback } from 'react';
import { RefreshCw, Download } from 'lucide-react';
import client from '../../api/client';
import { PickTh, useClientSort, useColumnFilters } from './sxSort';
import { day, dateTime, dayOfStamp, money, errText } from './supportFormat';
import { fmTone } from './fmTone';
import StepDialog from './StepDialog';

const NO_ROWS = [];
const COLS = [
  ['policy', 'Policy #'], ['customer', 'Customer'], ['phone', 'CLI'], ['client', 'Client'], ['days', 'Days late'],
  ['next_due', 'Next due'], ['due', 'Due now'], ['total', 'Total due'], ['made', 'Paid'], ['method', 'Method'],
  ['reason', 'Decline message'], ['admin', 'Administrator'], ['status', '1st Monthly Status'], ['from', 'From'],
];

export default function Delinquent({ me, canWork = false, onOpenSale, onExport }) {
  const [edit, setEdit] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await client.get('support/delinquent');
      setData(r.data);
    } catch (e) { setData(null); setError(errText(e, 'Could not load the delinquent list.')); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const nameOf = (r) => r.sale?.customer_name || r.customer_name;
  const cols = useColumnFilters(data?.rows || NO_ROWS, {
    policy: (r) => r.policy_number, customer: nameOf, phone: (r) => r.sale?.customer_phone, client: (r) => r.sale?.client_name,
    days: (r) => (r.days_delinquent != null ? [r.days_delinquent, String(r.days_delinquent)] : ''),
    next_due: (r) => [r.next_due_date, day(r.next_due_date)],
    due: (r) => (r.due_amount != null && r.due_amount !== '' ? [Number(r.due_amount), money(r.due_amount)] : ''),
    total: (r) => (r.total_due != null && r.total_due !== '' ? [Number(r.total_due), money(r.total_due)] : ''),
    made: (r) => (r.payments_made != null ? [r.payments_made, String(r.payments_made)] : ''),
    method: (r) => r.payment_method, reason: (r) => r.decline_message, admin: (r) => r.administrator,
    status: (r) => [r.final?.result, r.final?.result_label || 'No status yet'],
    from: (r) => (r.from === 'status' ? 'status' : 'report'),
  });
  const rows = useClientSort(cols.visible, {
    policy: (r) => r.policy_number, customer: (r) => r.sale?.customer_name || r.customer_name,
    phone: (r) => r.sale?.customer_phone, client: (r) => r.sale?.client_name,
    days: (r) => r.days_delinquent, next_due: (r) => r.next_due_date, due: (r) => Number(r.due_amount) || 0,
    total: (r) => Number(r.total_due) || 0, made: (r) => r.payments_made, method: (r) => r.payment_method,
    reason: (r) => r.decline_message, admin: (r) => r.administrator, status: (r) => r.final?.result_label,
    from: (r) => r.from,
  });
  const th = { sort: rows.sort, onSort: rows.setSort };
  const name = (r) => r.sale?.customer_name || r.customer_name || '(no name)';

  const exportRows = () => onExport(
    'delinquent.csv',
    ['Policy #', 'Customer', 'CLI', 'Client', 'Days delinquent', 'Next due date', 'Current due', 'Total due', 'Payments made', 'Payment method', 'Decline message', 'Administrator', '1st Monthly Status', 'Status changed on', 'Listed because'],
    rows.sorted.map((r) => [r.policy_number, name(r), r.sale?.customer_phone || '', r.sale?.client_name || '', r.days_delinquent ?? '', day(r.next_due_date),
      r.due_amount ?? '', r.total_due ?? '', r.payments_made ?? '', r.payment_method, r.decline_message, r.administrator, r.final?.result_label || '', dayOfStamp(r.final?.done_at), r.from === 'status' ? '1st Monthly Status is declined' : 'Delinquent report']),
  );

  return (
    <>
      <div className="sx-searchbar">
        <b>Delinquent{data ? ` (${data.total})` : ''}</b>
        <span>{data?.last_upload ? `Includes the report uploaded ${dateTime(data.last_upload.uploaded_at)}` : 'From the 1st Monthly Status. No delinquent report is uploaded.'}</span>
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        {onExport && data && (
          <button type="button" className="sx-btn" disabled={!rows.sorted.length} onClick={exportRows}><Download size={14} /> Export</button>
        )}
      </div>
      <div className="sx-body" style={{ paddingTop: 8 }}>
        {error && <div className="sx-note bad">{error}</div>}
        <div className="sx-hint" style={{ marginBottom: 6 }}>
          Active policies whose payment is not received: every active policy whose 1st Monthly Status is a decline (marked <b>status</b>),
          plus the client&apos;s Delinquent report when one is uploaded. A cancelled policy is never listed here.
          The date beside a status is the day it was last changed.{canWork ? ' Click a status to change it; Approved takes a status row off this list.' : ''}
        </div>
        {cols.active.length > 0 && (
          <div className="sx-note" style={{ marginBottom: 6 }}>
            Filtered by {cols.active.map((k) => COLS.find(([c]) => c === k)?.[1] || k).join(', ')}: {cols.visible.length} of {(data?.rows || []).length}.{' '}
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
                <tr><td colSpan={14}><div className="sx-empty">{cols.active.length ? 'Nobody on the list matches the filters.' : 'Nobody is on the delinquent list.'}</div></td></tr>
              )}
              {rows.sorted.map((r) => (
                <tr key={`${r.from}-${r.sale_id || r.policy_number}`}>
                  <td className="nowrap">{r.policy_number}</td>
                  <td className="nowrap">
                    {onOpenSale && r.sale
                      ? <button type="button" className="sx-link" onClick={() => onOpenSale(r.sale.id)}>{name(r)}</button>
                      : name(r)}
                    {!r.sale && <span className="fm-file"> (not in CRM)</span>}
                  </td>
                  <td className="nowrap">{r.sale?.customer_phone || ''}</td>
                  <td className="nowrap">{r.sale?.client_name || ''}</td>
                  <td className={`num ${r.days_delinquent != null ? 'fm-declined' : ''}`}><b>{r.days_delinquent ?? ''}</b></td>
                  <td className="nowrap">{day(r.next_due_date)}</td>
                  <td className="num">{money(r.due_amount)}</td>
                  <td className="num">{money(r.total_due)}</td>
                  <td className="num">{r.payments_made ?? ''}</td>
                  <td className="nowrap">{r.payment_method}</td>
                  <td className={r.decline_message ? 'fm-declined' : ''}>{r.decline_message}</td>
                  <td className="nowrap">{r.administrator}</td>
                  <td className={`nowrap ${fmTone(r.final?.result)}`}>
                    {canWork && r.sale
                      ? (
                        <button type="button" className="fm-btn" onClick={() => setEdit({
                          saleId: r.sale.id, step: 'final', stepLabel: '1st Monthly Status', customer: name(r), phone: r.sale.customer_phone,
                          policy: r.policy_number, monthlyDate: r.sale.monthly_date && r.sale.monthly_date !== '-' ? r.sale.monthly_date : '',
                          result: r.final?.result, note: r.final?.note,
                        })}>{r.final?.result_label || 'Set status'}</button>
                      )
                      : (r.final?.result_label || '')}
                    {r.final?.source === 'file' && <span className="fm-file"> (file)</span>}
                    {r.final?.done_at && <span className="fm-file" title="The day this status was last set or changed"> {dayOfStamp(r.final.done_at)}</span>}
                  </td>
                  <td className="nowrap">{r.from === 'status' ? 'status' : 'report'}</td>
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
