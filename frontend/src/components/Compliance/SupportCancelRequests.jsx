// Support's cancellation requests (mig 373), shown at the top of the Review
// Queue. A support agent no longer cancels a policy: they ask, and compliance
// approves or rejects here. Approving runs compliance's own sale update in the
// reviewer's name, so the sale's history names the compliance person.
//
// The three tiles are the KPI ("support's decisions") and also the filter:
// click one to list that status.
import { useState, useCallback, useEffect } from 'react';
import { Clock, CheckCircle, XCircle, Ban, Headset } from 'lucide-react';
import { Alert } from '../UI';
import client from '../../api/client';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import { fmtDate, timeAgo, Overlay, ModalBox, ModalHeader } from './shared';

const LIVE = ['support_cancel_request', 'support_cancel_decided'];
const TILES = [
  { key: 'pending',  label: 'Waiting for you', icon: Clock,       bg: '#fef3c7', fg: '#b45309' },
  { key: 'approved', label: 'Approved',        icon: CheckCircle, bg: '#d1fae5', fg: '#047857' },
  { key: 'rejected', label: 'Rejected',        icon: XCircle,     bg: '#fee2e2', fg: '#b91c1c' },
];
const day = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—');

export default function SupportCancelRequests({ onDecided, onOpenSale }) {
  const [status, setStatus] = useState('pending');
  const [data, setData]     = useState(null);
  const [msg, setMsg]       = useState('');
  const [target, setTarget] = useState(null);          // { request, decision }
  const [note, setNote]     = useState('');
  const [busy, setBusy]     = useState(false);
  const [dlgMsg, setDlgMsg] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await client.get('support/cancel-requests', { params: { status } });
      setData(r.data); setMsg('');
    } catch (e) {
      // The desk is closed for this role, or the backend is older: show nothing.
      if (e.response?.status === 403 || e.response?.status === 404) setData(null);
      else setMsg(e.response?.data?.error || 'Could not load the support requests.');
    }
  }, [status]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(LIVE, load, { enabled: !target });

  const open = (request, decision) => { setTarget({ request, decision }); setNote(''); setDlgMsg(''); };
  const decide = async () => {
    if (target.decision === 'reject' && note.trim().length < 3) { setDlgMsg('Write why it is rejected.'); return; }
    setBusy(true); setDlgMsg('');
    try {
      await client.post(`support/cancel-requests/${target.request.id}/decide`, { decision: target.decision, note: note.trim() });
      setTarget(null);
      await load();
      onDecided?.();
    } catch (e) {
      setDlgMsg(e.response?.data?.error || 'That did not save. Try again.');
    } finally { setBusy(false); }
  };

  if (!data) return msg ? <Alert variant="error" className="mb-4">{msg}</Alert> : null;
  const counts = data.counts || {};
  const rows = data.requests || [];
  // Nothing ever asked: keep the queue clean.
  if (!counts.pending && !counts.approved && !counts.rejected) return null;

  return (
    <div className="mb-6 rounded-2xl p-4" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
      <div className="flex items-center gap-2 mb-3">
        <Headset size={16} style={{ color: 'var(--color-primary-600)' }} />
        <p className="font-bold" style={{ color: 'var(--color-text)' }}>Support requests</p>
        <p className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
          Support asks to cancel a policy; nothing changes until you approve.
        </p>
      </div>

      <div className="grid grid-cols-3 gap-3 mb-3">
        {TILES.map((t) => {
          const Icon = t.icon;
          const on = status === t.key;
          return (
            <button key={t.key} type="button" onClick={() => setStatus(t.key)} aria-pressed={on}
              className="rounded-xl p-3 text-left transition-shadow hover:shadow-sm"
              style={{ backgroundColor: t.bg, border: on ? `2px solid ${t.fg}` : '2px solid transparent' }}>
              <div className="flex items-center gap-2">
                <Icon size={15} style={{ color: t.fg }} />
                <span className="text-xs font-semibold" style={{ color: t.fg }}>{t.label}</span>
              </div>
              <p className="text-2xl font-extrabold mt-1" style={{ color: t.fg }}>{(counts[t.key] || 0).toLocaleString()}</p>
            </button>
          );
        })}
      </div>

      {msg && <Alert variant="error" className="mb-3">{msg}</Alert>}

      {rows.length === 0 ? (
        <p className="text-sm py-3 text-center" style={{ color: 'var(--color-text-secondary)' }}>
          {status === 'pending' ? 'No request is waiting.' : `No ${status} request.`}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr style={{ borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
                {['Customer', 'Client', 'Asked by', 'Cancel date', 'Reason', 'Support note',
                  status === 'pending' ? 'Decision' : 'Decided by'].map((h) => (
                  <th key={h} className="px-3 py-2 text-left text-xs font-semibold whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                  <td className="px-3 py-2">
                    {r.sale_id && onOpenSale
                      ? <button type="button" className="font-semibold underline" style={{ color: 'var(--color-primary-600)' }} onClick={() => onOpenSale({ id: r.sale_id, customer_name: r.customer_name })}>{r.customer_name || '—'}</button>
                      : <span className="font-semibold" style={{ color: 'var(--color-text)' }}>{r.customer_name || '—'}</span>}
                    <p className="text-xs font-mono" style={{ color: 'var(--color-text-tertiary)' }}>{r.reference_no ? `#${r.reference_no}` : ''}</p>
                    {r.sale && r.sale.status !== 'closed_won' && r.status === 'pending' && (
                      <p className="text-xs font-semibold" style={{ color: '#b91c1c' }}>Policy is no longer active</p>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap" style={{ color: 'var(--color-text)' }}>{r.client_name || '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap" style={{ color: 'var(--color-text)' }}>
                    {r.requested_by_name || 'Support'}
                    <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }} title={fmtDate(r.requested_at)}>{timeAgo(r.requested_at)}</p>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap" style={{ color: 'var(--color-text)' }}>{day(r.cancellation_date)}</td>
                  <td className="px-3 py-2" style={{ color: 'var(--color-text)' }}>{r.reason_label}</td>
                  <td className="px-3 py-2 text-xs" style={{ color: 'var(--color-text-secondary)', maxWidth: 260 }}>{r.note || '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {r.status === 'pending' ? (
                      data.can_decide ? (
                        <div className="flex items-center gap-2">
                          <button type="button" onClick={() => open(r, 'approve')}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold text-white flex items-center gap-1"
                            style={{ background: 'linear-gradient(135deg,#16a34a,#15803d)' }}>
                            <CheckCircle size={13} /> Approve
                          </button>
                          <button type="button" onClick={() => open(r, 'reject')}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1"
                            style={{ border: '1.5px solid #fca5a5', color: '#b91c1c', backgroundColor: '#fef2f2' }}>
                            <XCircle size={13} /> Reject
                          </button>
                        </div>
                      ) : <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Waiting for compliance</span>
                    ) : (
                      <div style={{ color: 'var(--color-text)' }}>
                        {r.decided_by_name || 'Compliance'}
                        <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>{fmtDate(r.decided_at)}</p>
                        {r.decision_note && <p className="text-xs whitespace-normal" style={{ color: 'var(--color-text-secondary)', maxWidth: 240 }}>{r.decision_note}</p>}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {target && (
        <Overlay>
          <ModalBox>
            <ModalHeader icon={target.decision === 'approve' ? Ban : XCircle}
              title={target.decision === 'approve' ? 'Approve: cancel this policy' : 'Reject the request'}
              subtitle={`${target.request.customer_name || 'Customer'} · ${target.request.reference_no || '—'}`}
              onClose={() => !busy && setTarget(null)} />
            <div className="p-6 space-y-3">
              <p className="text-sm" style={{ color: 'var(--color-text)' }}>
                {target.decision === 'approve'
                  ? <>The policy becomes <b>Cancelled</b> on {day(target.request.cancellation_date)} ({target.request.reason_label}), in your name. {target.request.requested_by_name || 'The agent'} is told.</>
                  : <>The policy stays active. {target.request.requested_by_name || 'The agent'} is told why.</>}
              </p>
              <label className="block text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
                Note {target.decision === 'reject' ? <span className="text-red-500">*</span> : <span className="font-normal text-xs" style={{ color: 'var(--color-text-tertiary)' }}>(optional)</span>}
              </label>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={2000} autoFocus
                className="input text-sm w-full"
                placeholder={target.decision === 'reject' ? 'Why is it rejected?' : 'Anything to add for the record.'} />
              {dlgMsg && <p className="text-xs text-red-500">{dlgMsg}</p>}
              <div className="flex gap-3 pt-1">
                <button type="button" onClick={() => setTarget(null)} disabled={busy}
                  className="flex-1 py-2.5 rounded-xl border font-semibold text-sm"
                  style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>Back</button>
                <button type="button" onClick={decide} disabled={busy}
                  className="flex-1 py-2.5 rounded-xl font-semibold text-sm text-white disabled:opacity-50"
                  style={{ background: target.decision === 'approve' ? 'linear-gradient(135deg,#dc2626,#b91c1c)' : 'linear-gradient(135deg,#d97706,#b45309)' }}>
                  {busy ? 'Saving…' : target.decision === 'approve' ? 'Cancel the policy' : 'Reject request'}
                </button>
              </div>
            </div>
          </ModalBox>
        </Overlay>
      )}
    </div>
  );
}
