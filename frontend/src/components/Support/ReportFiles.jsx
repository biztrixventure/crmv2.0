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
import { Upload, RefreshCw, Undo2, Trash2 } from 'lucide-react';
import SxDialog from './SxDialog';
import client from '../../api/client';
import { dateTime, errText } from './supportFormat';

const KIND_LABEL = { payment: 'Payment Transactions', delinquent: 'Delinquent' };
// ONE BOX PER REPORT. Each box takes only its own report: the wrong file is
// refused here with the name of the box it belongs in, and again by the server.
const BOXES = [
  { kind: 'payment', title: 'Payment Transactions report',
    does: 'Sets each policy\'s 1st Monthly Status (Approved, or the decline reason) and adds the charges to the policy History.',
    cols: 'Has the columns: Approval Status, Decline Reason, Transaction Date.' },
];
// The Delinquent report is retired (2026-12-10): the Delinquent tab fills
// itself from the policy status + the 1st Monthly Status. Its old uploads stay
// in the history below; a Delinquent file picked here is refused by name.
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
  const [undo, setUndo] = useState(null);          // the upload being undone
  const [undone, setUndone] = useState(null);
  const fileRefs = useRef({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await client.get('support/report-uploads');
      setUploads(r.data.uploads || []);
    } catch (e) { setError(errText(e, 'Could not load the uploaded files.')); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const onFile = async (e, want) => {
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
      if (kind === 'delinquent') {
        setError(`"${file.name}" is a Delinquent report. That report is no longer uploaded: the Delinquent tab now fills itself from the policy status and the 1st Monthly Status.`);
        return;
      }
      if (kind !== want) {
        setError(`"${file.name}" is a ${KIND_LABEL[kind]} report. Upload it in the ${KIND_LABEL[kind]} box, not the ${KIND_LABEL[want]} box.`);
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
      const r = await client.post('support/report-uploads', { kind: picked.kind, file_name: picked.name, rows: picked.rows });
      setDone(r.data.upload);
      setPicked(null);
      await load();
    } catch (e) { setError(errText(e, 'The upload failed.')); }
    finally { setBusy(false); }
  };

  const doUndo = async () => {
    setBusy(true); setError('');
    try {
      const r = await client.post(`support/report-uploads/${undo.id}/undo`);
      setUndone(r.data.upload); setDone(null); setUndo(null);
      await load();
    } catch (e) { setError(errText(e, 'The undo failed.')); setUndo(null); }
    finally { setBusy(false); }
  };

  // An undone upload has nothing left in the desk; removing it only takes its
  // line out of this list (test files). One at a time, or every undone one.
  const removeUndone = async (list) => {
    setBusy(true); setError('');
    try {
      for (const u of list) await client.delete(`support/report-uploads/${u.id}`);
      setUndone(null); setDone(null);
    } catch (e) { setError(errText(e, 'Could not remove the upload.')); }
    finally { setBusy(false); await load(); }
  };
  const undoneList = uploads.filter((u) => u.undone_at);

  return (
    <div className="sx-body">
      {error && <div className="sx-note bad" role="alert">{error}</div>}

      {canUpload && (
        <>
          <div className="sx-hint" style={{ marginBottom: 8 }}>
            Each report has its own box below (.xlsx or .csv). Policies are matched by <b>Policy Number</b>.
            A file put in the wrong box is refused. Support agents see the result marked <b>(file)</b>.
          </div>
          <div className="sx-upboxes">
            {BOXES.map((b) => {
              const mine = picked?.kind === b.kind ? picked : null;
              const last = uploads.find((u) => u.kind === b.kind && !u.undone_at);
              return (
                <div key={b.kind} className="sx-upbox">
                  <div className="sx-upbox-title">{b.title}</div>
                  <div>{b.does}</div>
                  <div className="sx-hint">{b.cols}</div>
                  <input ref={(el) => { fileRefs.current[b.kind] = el; }} type="file" accept=".xlsx,.xls,.csv"
                    onChange={(e) => onFile(e, b.kind)} style={{ display: 'none' }} aria-label={`${KIND_LABEL[b.kind]} report file`} />
                  <div className="sx-upbox-row">
                    <button type="button" className="sx-btn" disabled={busy} onClick={() => fileRefs.current[b.kind]?.click()}>
                      <Upload size={14} /> Choose {KIND_LABEL[b.kind]} file
                    </button>
                    {mine && (
                      <>
                        <button type="button" className="sx-btn sx-btn-go" disabled={busy} onClick={send}>{busy ? 'Uploading...' : 'Upload'}</button>
                        <button type="button" className="sx-btn" disabled={busy} onClick={() => setPicked(null)}>Cancel</button>
                      </>
                    )}
                  </div>
                  {mine && <div><b>{mine.name}</b> - {mine.rows.length.toLocaleString()} rows, ready to upload.</div>}
                  <div className="sx-hint">{last ? `Last uploaded ${dateTime(last.uploaded_at)}${last.uploaded_by_name ? ` by ${last.uploaded_by_name}` : ''}` : 'Never uploaded.'}</div>
                </div>
              );
            })}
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

      {undone && (
        <div className="sx-note good" role="status">
          <b>{KIND_LABEL[undone.kind]} upload undone.</b>{' '}
          {undone.kind === 'payment'
            ? `${undone.undo.cleared} statuses removed, ${undone.undo.recomputed} set back to what the earlier reports say, ${undone.undo.restored} agent statuses put back.`
            : `The Delinquent list is back to the ${undone.undo.restored} rows it had before.`}
        </div>
      )}

      <div className="sx-searchbar">
        <b>Uploaded files</b>
        <button type="button" className="sx-btn" onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        {canUpload && undoneList.length > 0 && (
          <button type="button" className="sx-btn" disabled={busy} onClick={() => removeUndone(undoneList)}>
            <Trash2 size={14} /> Remove all undone ({undoneList.length})
          </button>
        )}
      </div>
      <div className="sx-gridwrap" style={{ maxHeight: 'calc(100vh - 380px)' }}>
        <table className="sx-grid">
          <thead>
            <tr><th>Uploaded</th><th>By</th><th>Report</th><th>File</th><th>Rows</th><th>Matched</th><th>Not in CRM</th><th>Status set</th><th>Policy numbers not in CRM</th><th>Undo</th></tr>
          </thead>
          <tbody>
            {!loading && uploads.length === 0 && <tr><td colSpan={10}><div className="sx-empty">No report has been uploaded yet.</div></td></tr>}
            {uploads.map((u) => (
              <tr key={u.id} style={u.undone_at ? { color: '#7a7a7a' } : undefined}>
                <td className="nowrap">{dateTime(u.uploaded_at)}</td>
                <td className="nowrap">{u.uploaded_by_name || ''}</td>
                <td className="nowrap">{KIND_LABEL[u.kind] || u.kind}</td>
                <td>{u.file_name}</td>
                <td className="num">{u.row_count}</td>
                <td className="num">{u.matched}</td>
                <td className="num">{u.unmatched}</td>
                <td className="num">{u.kind === 'payment' ? u.applied : ''}</td>
                <td>{(u.unmatched_policies || []).join(', ')}</td>
                <td className="nowrap" style={{ textDecoration: 'none' }}>
                  {u.undone_at
                    ? <>
                        {`Undone ${dateTime(u.undone_at)}${u.undone_by_name ? ` by ${u.undone_by_name}` : ''}`}
                        {canUpload && <> <button type="button" className="sx-btn" disabled={busy} onClick={() => removeUndone([u])}><Trash2 size={14} /> Remove</button></>}
                      </>
                    : u.can_undo
                      ? <button type="button" className="sx-btn" disabled={busy} onClick={() => setUndo(u)}><Undo2 size={14} /> Undo</button>
                      : (canUpload && u.kind === 'delinquent' ? 'Replaced by a newer report' : '')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {undo && (
        <SxDialog title={`Undo this ${KIND_LABEL[undo.kind]} upload?`} onClose={() => setUndo(null)} busy={busy}
          footer={<>
            <button type="button" className="sx-btn" onClick={() => setUndo(null)} disabled={busy}>Keep it</button>
            <button type="button" className="sx-btn sx-btn-go" onClick={doUndo} disabled={busy}>{busy ? 'Undoing...' : 'Undo the upload'}</button>
          </>}>
          <div className="sx-fld"><label>File:</label><div><b>{undo.file_name}</b> - uploaded {dateTime(undo.uploaded_at)}{undo.uploaded_by_name ? ` by ${undo.uploaded_by_name}` : ''}</div></div>
          <div className="sx-hint">
            {undo.kind === 'payment'
              ? 'The charges this file added are removed from the policies. Each 1st Monthly Status it set goes back to what it was: an agent\'s own status returns, an earlier report\'s status returns, otherwise it becomes empty. A status an agent has changed since the upload is not touched.'
              : 'The Delinquent list goes back to what it was before this file.'}
            {' '}The upload stays in this list, marked undone.
          </div>
        </SxDialog>
      )}
    </div>
  );
}
