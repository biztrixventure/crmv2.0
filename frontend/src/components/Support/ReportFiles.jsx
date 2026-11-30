// ============================================================================
// ReportFiles -- upload the client's payment reports (mig 361).
//
// Two spreadsheets come from the client's payment processor:
//   Payment Transactions -- sets each policy's 1st Monthly Status
//   Delinquent           -- replaces the list of policies that are behind
// Both are matched to a CRM sale by the client's Policy Number.
//
// The browser reads the file and posts its rows; the SERVER decides which
// report it is from the columns, so a wrongly named file cannot be filed as
// the other kind. The card's last four digits are sent (the agent needs to say
// which card was declined); a CVV or expiry column, if a report ever has one,
// is removed before anything leaves this page.
// ============================================================================
import { useState, useEffect, useCallback, useRef } from 'react';
import { Upload, RefreshCw } from 'lucide-react';
import client from '../../api/client';
import { dateTime, errText } from './supportFormat';

const KIND_LABEL = { payment: 'Payment Transactions', delinquent: 'Delinquent' };
const DROP = /cvv|cvc|expir|card\s*number/i;

// Same test the server runs, only to tell the person what they picked.
const guessKind = (rows) => {
  const keys = new Set(Object.keys(rows[0] || {}).map((k) => k.toLowerCase().replace(/[^a-z0-9]/g, '')));
  if (!keys.has('policynumber')) return null;
  if (keys.has('approvalstatus') && keys.has('transactiondate')) return 'payment';
  if (keys.has('daysdelinquent')) return 'delinquent';
  return null;
};

export default function ReportFiles({ canUpload }) {
  const [uploads, setUploads] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(null);      // { name, rows, kind }
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await client.get('support/report-uploads');
      setUploads(r.data.uploads || []);
    } catch (e) { setError(errText(e, 'Could not load the uploaded files.')); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(''); setDone(null); setPicked(null);
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: true })
        .map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !DROP.test(k))));
      if (!rows.length) { setError('That file has no rows.'); return; }
      const kind = guessKind(rows);
      if (!kind) {
        setError('This is not a Payment Transactions or a Delinquent report. It needs a "Policy Number" column and either "Approval Status" or "DAYSDELINQUENT".');
        return;
      }
      setPicked({ name: file.name, rows, kind });
    } catch (err) {
      setError(`Could not read that file: ${err.message}`);
    }
  };

  const send = async () => {
    setBusy(true); setError('');
    try {
      const r = await client.post('support/report-uploads', { file_name: picked.name, rows: picked.rows });
      setDone(r.data.upload);
      setPicked(null);
      await load();
    } catch (e) { setError(errText(e, 'The upload failed.')); }
    finally { setBusy(false); }
  };

  return (
    <div className="sx-body">
      {error && <div className="sx-note bad" role="alert">{error}</div>}

      {canUpload && (
        <>
          <div className="sx-hint" style={{ marginBottom: 8 }}>
            Upload the client&apos;s <b>Payment Transactions</b> report or <b>Delinquent</b> report (.xlsx or .csv). Policies are matched by
            <b> Policy Number</b>. A payment report fills the <b>1st Monthly Status</b>; a delinquent report replaces the Delinquent list.
            Support agents see the result marked <b>(file)</b>.
          </div>
          <div className="sx-searchbar" style={{ marginBottom: 8 }}>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" onChange={onFile} style={{ display: 'none' }} />
            <button type="button" className="sx-btn" disabled={busy} onClick={() => fileRef.current?.click()}><Upload size={14} /> Choose a report file</button>
            {picked && (
              <>
                <span><b>{picked.name}</b> - {KIND_LABEL[picked.kind]} report, {picked.rows.length.toLocaleString()} rows</span>
                <button type="button" className="sx-btn sx-btn-go" disabled={busy} onClick={send}>{busy ? 'Uploading...' : 'Upload'}</button>
                <button type="button" className="sx-btn" disabled={busy} onClick={() => setPicked(null)}>Cancel</button>
              </>
            )}
          </div>
        </>
      )}

      {done && (
        <div className="sx-note good" role="status">
          <b>{KIND_LABEL[done.kind]} report uploaded.</b> {done.matched} of {done.matched + done.unmatched} policies matched a CRM sale.
          {done.kind === 'payment' && <> 1st Monthly Status set on {done.applied}.{done.kept_agent > 0 && <> {done.kept_agent} kept the status an agent had already set.</>}</>}
          {done.unmatched > 0 && <> Not in the CRM: {(done.unmatched_policies || []).join(', ')}.</>}
        </div>
      )}

      <div className="sx-searchbar">
        <b>Uploaded files</b>
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
      </div>
      <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 380px)' }}>
        <table className="sx-grid">
          <thead>
            <tr><th>Uploaded</th><th>By</th><th>Report</th><th>File</th><th>Rows</th><th>Matched</th><th>Not in CRM</th><th>Status set</th><th>Policy numbers not in CRM</th></tr>
          </thead>
          <tbody>
            {!loading && uploads.length === 0 && <tr><td colSpan={9}><div className="sx-empty">No report has been uploaded yet.</div></td></tr>}
            {uploads.map((u) => (
              <tr key={u.id}>
                <td className="nowrap">{dateTime(u.uploaded_at)}</td>
                <td className="nowrap">{u.uploaded_by_name || ''}</td>
                <td className="nowrap">{KIND_LABEL[u.kind] || u.kind}</td>
                <td>{u.file_name}</td>
                <td className="num">{u.row_count}</td>
                <td className="num">{u.matched}</td>
                <td className="num">{u.unmatched}</td>
                <td className="num">{u.kind === 'payment' ? u.applied : ''}</td>
                <td>{(u.unmatched_policies || []).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
