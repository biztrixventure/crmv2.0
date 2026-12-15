// HR second step (migration 371), shown under each HR link in
// Connections -> Outgoing links. The link itself still sends approved sales
// exactly as before; these are three EXTRA switches, all off until someone
// turns them on:
//
//   Send figures        every agent's transfers / sales / callbacks -> HR, hourly
//   Read people         who is active, who left, who is on leave <- HR, every 30 min
//   Disable CRM login   when HR deactivates someone. Off by default: with it off
//                       the person is only LISTED (HrFlagsPanel) for a human to act.
//
// The signing secret is write-only here, like the API key: the server never
// sends it back, only whether one is saved.
import { useState, useEffect, useCallback } from 'react';
import { Copy, Eye, Loader2, RefreshCw, UploadCloud, UserX } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '../../UI';
import client from '../../../api/client';
import { Panel, Toggle } from '../../UI/kit';

const errMsg = (e, fallback) => e.response?.data?.error || fallback;
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const muted = { color: 'var(--color-text-tertiary)' };
const soft = { color: 'var(--color-text-secondary)' };
const danger = { color: 'var(--color-danger-600, #dc2626)' };

const EVENTS = [
  'employee.created', 'employee.updated', 'employee.activated', 'employee.deactivated', 'employee.reactivated',
  'leave_application.approved', 'leave_application.cancelled',
];

const Line = ({ label, result, at, parts }) => {
  if (!result) return <div className="text-xs" style={muted}>{label}: not run yet</div>;
  if (result.error) return <div className="text-xs" style={danger}>{label}: {result.error}{at ? ` · ${when(at)}` : ''}</div>;
  return (
    <div className="text-xs" style={soft}>
      {label}: {parts.filter(([, v]) => v != null).map(([k, v]) => `${v} ${k}`).join(' · ')}
      {at && <span style={muted}> · {when(at)}</span>}
    </div>
  );
};

const Chips = ({ title, hint, items }) => {
  const [open, setOpen] = useState(false);
  if (!items?.length) return null;
  return (
    <div className="text-xs">
      <button type="button" className="underline" style={soft} onClick={() => setOpen(o => !o)}>
        {open ? 'Hide' : 'Show'} {title} ({items.length})
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5">
          {hint && <p className="m-0" style={muted}>{hint}</p>}
          <div className="flex flex-wrap gap-1">
            {items.map((t, i) => (
              <span key={i} className="px-1.5 py-0.5 rounded font-mono text-[11px]" style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-secondary)' }}>{t}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export function HrLinkPanel({ link, ready, migration, onChanged }) {
  const hr = link.hr;
  const [busy, setBusy] = useState(null);
  const [secret, setSecret] = useState('');
  const [preview, setPreview] = useState(null);

  if (!ready) {
    return (
      <p className="text-xs m-0 pt-3" style={{ ...muted, borderTop: '1px solid var(--color-border)' }}>
        Agent figures and the HR roster cannot be switched on yet: apply <code>backend/migrations/{migration || '371_hrms_people_and_figures.sql'}</code> in the Supabase SQL editor.
        Sending approved sales is not affected.
      </p>
    );
  }
  if (!hr) return null;

  const patch = async (body, key) => {
    setBusy(key);
    try { await client.patch(`connections/links/${link.id}/hr`, body); onChanged(); return true; }
    catch (e) { toast.error(errMsg(e, 'Could not save')); return false; }
    finally { setBusy(null); }
  };

  const setLogin = (on) => {
    if (on && !window.confirm(
      'Switch this on?\n\nWhen HR marks someone as left, the CRM will switch off their CRM access and block their sign-in by itself, at the next check (within 30 minutes).\n\n'
      + 'It never touches a superadmin or a readonly admin, and it stops without disabling anyone if more than 5 people would be disabled at once.\n\n'
      + 'Nobody is switched back on automatically. With this off, people who left are only listed below for you to act on.')) return;
    patch({ act_on_deactivation: on }, 'login');
  };

  const run = async (key, fn, done) => {
    setBusy(key);
    try {
      const r = await fn();
      if (r.data?.skipped) toast.message(`Nothing done: ${r.data.skipped}`);
      else done(r.data);
      onChanged();
    } catch (e) { toast.error(errMsg(e, 'Failed')); }
    finally { setBusy(null); }
  };

  const sendNow = () => run('send', () => client.post('connections/links/hr/figures/run'), (d) => {
    const failed = (d.links || []).filter(l => l.result?.error).length;
    if (failed) toast.error(`${failed} HR link(s) refused the figures, see below`);
    else toast.success(`Sent ${d.items} figures for ${d.people} people`);
  });
  const pullNow = () => run('pull', () => client.post('connections/links/hr/people/run'), (d) => {
    const failed = (d.links || []).filter(l => l.result?.error).length;
    if (failed) toast.error(`${failed} HR link(s) could not be read, see below`);
    else toast.success('Roster and leave read from HR');
  });
  const showPreview = async () => {
    if (preview) return setPreview(null);
    setBusy('preview');
    try { setPreview((await client.get('connections/links/hr/figures/preview')).data); }
    catch (e) { toast.error(errMsg(e, 'Preview failed')); }
    finally { setBusy(null); }
  };

  const saveSecret = async () => {
    if (!secret.trim()) return toast.error('Paste the signing secret from HR first');
    if (await patch({ webhook_secret: secret.trim() }, 'secret')) { setSecret(''); toast.success('Signing secret saved'); }
  };

  const hookUrl = hr.webhook_path ? `${String(client.defaults.baseURL || '').replace(/\/+$/, '')}${hr.webhook_path}` : null;
  const copy = (t) => navigator.clipboard?.writeText(t).then(() => toast.success('Copied'), () => toast.error('Could not copy'));
  const m = hr.metrics_result;
  const p = hr.people_result;

  return (
    <div className="space-y-4 pt-3" style={{ borderTop: '1px solid var(--color-border)' }}>
      <div className="text-xs font-semibold uppercase tracking-wide" style={muted}>More from this HR link</div>

      {/* figures */}
      <div className="space-y-2">
        <Toggle checked={hr.send_metrics} busy={busy === 'figures'} onChange={(on) => patch({ send_metrics: on }, 'figures')}
          label="Send each agent's figures to HR"
          hint="Every hour: transfers, sales sold / approved / cancelled, callbacks and quota targets, per person, per day and per month. For the HR profile and reviews only. Pay still comes from the approved sales above." />
        <Line label="Figures" result={m} at={hr.metrics_run_at}
          parts={[[' saved', m?.saved], ['removed', m?.removed], ['people', m?.people], ['not known to HR', m?.unknownCount], ['CRM people with no dialer id', m?.noDialerId]]} />
        <Chips title="dialer users HR does not know" items={m?.unknown}
          hint="These dialer users sent figures but are not linked to an employee in this HR company. HR can link them; people of another HR company are expected here." />
        <Chips title="CRM people with no dialer id" items={(m?.noDialer || []).map(x => x.name || x.user_id)}
          hint="Their figures cannot be sent. Add the dialer id on the person's CRM profile." />
        <div className="flex gap-2 flex-wrap">
          <Button size="sm" variant="secondary" onClick={sendNow} disabled={!hr.send_metrics || !link.enabled || busy === 'send'}>
            {busy === 'send' ? <Loader2 size={13} className="animate-spin" /> : <UploadCloud size={13} />} Send figures now
          </Button>
          <Button size="sm" variant="ghost" onClick={showPreview} disabled={busy === 'preview'}>
            {busy === 'preview' ? <Loader2 size={13} className="animate-spin" /> : <Eye size={13} />} {preview ? 'Hide preview' : 'Preview (sends nothing)'}
          </Button>
        </div>
        {preview && (
          <div className="space-y-1">
            <div className="text-xs" style={soft}>
              {preview.items} figures for {preview.people} people in {preview.calls} call(s), {preview.window?.from} to {preview.window?.to}.
              {' '}{Object.entries(preview.perMetric || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}
            </div>
            <pre className="text-[11px] p-2 rounded overflow-auto m-0" style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-secondary)', maxHeight: 260 }}>
              {JSON.stringify(preview.sample, null, 2)}
            </pre>
          </div>
        )}
      </div>

      {/* people */}
      <div className="space-y-2">
        <Toggle checked={hr.read_people} busy={busy === 'people'} onChange={(on) => patch(on ? { read_people: true } : { read_people: false, act_on_deactivation: false }, 'people')}
          label="Read people and leave from HR"
          hint="Every 30 minutes: who is active, who left, department, designation, manager and leave. The CRM shows On leave / Left in HR beside a person. Nobody's CRM access changes." />
        {hr.read_people && (
          <>
            <Line label="People" result={p} at={hr.people_run_at}
              parts={[['people', p?.people], ['left', p?.left], ['on leave today', p?.onLeaveToday], ['matched to a CRM user', p?.matched], ['active in HR, not found in CRM', p?.notInCrm]]} />
            {p?.note && <div className="text-xs" style={danger}>{p.note}</div>}
            {p?.autoDisable?.refused ? (
              <div className="text-xs" style={danger}>
                HR lists {p.autoDisable.refused} people as left who are active in the CRM. That is more than 5 at once, so nobody was disabled. Check the list below.
              </div>
            ) : null}
            <div className="flex gap-2 flex-wrap">
              <Button size="sm" variant="secondary" onClick={pullNow} disabled={!link.enabled || busy === 'pull'}>
                {busy === 'pull' ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Read from HR now
              </Button>
            </div>

            <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--color-bg-tertiary)' }}>
              <div className="text-xs font-medium" style={{ color: 'var(--color-text)' }}>Instant updates (optional)</div>
              <p className="text-xs m-0" style={soft}>
                Without this, a change in HR reaches the CRM within 30 minutes. For it to arrive in seconds, add a webhook in HR
                (Settings → Integrations → Webhooks) with the address below, then paste the signing secret HR shows you.
              </p>
              {hookUrl && (
                <div className="flex items-center gap-2">
                  <code className="text-[11px] break-all flex-1" style={soft}>{hookUrl}</code>
                  <Button size="sm" variant="ghost" onClick={() => copy(hookUrl)}><Copy size={13} /></Button>
                </div>
              )}
              <div className="text-[11px]" style={muted}>Events to tick in HR: {EVENTS.join(', ')}</div>
              <div className="flex items-center gap-2 flex-wrap">
                <input className="input flex-1" style={{ minWidth: 220 }} type="password" autoComplete="off" value={secret}
                  onChange={e => setSecret(e.target.value)}
                  placeholder={hr.has_webhook_secret ? 'A signing secret is saved. Paste a new one to replace it' : 'Paste the signing secret (whsec_...)'} />
                <Button size="sm" variant="secondary" onClick={saveSecret} disabled={busy === 'secret'}>Save secret</Button>
              </div>
              {!hr.has_webhook_secret && <div className="text-[11px]" style={muted}>Until a secret is saved, every webhook from HR is refused.</div>}
            </div>

            <Toggle checked={hr.act_on_deactivation} busy={busy === 'login'} onChange={setLogin} tone="danger"
              label="Disable the CRM login when HR deactivates someone"
              hint="Off: a person who left is only listed for you to act on (recommended to start). On: their CRM access is switched off automatically. Never a superadmin or readonly admin; never more than 5 people at once." />
          </>
        )}
      </div>
    </div>
  );
}

/** People HR says left who can still sign in to the CRM. A list to act on; it changes nobody. */
export function HrFlagsPanel() {
  const [rows, setRows] = useState(null);
  const load = useCallback(() => {
    client.get('connections/links/hr/flags').then(r => setRows(r.data.left_but_active || []))
      .catch(() => setRows([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (rows === null) return null;
  return (
    <Panel className="p-4 space-y-2">
      <div className="flex items-center gap-2">
        <UserX size={15} style={{ color: rows.length ? 'var(--color-danger-600, #dc2626)' : 'var(--color-text-tertiary)' }} />
        <span className="font-medium" style={{ color: 'var(--color-text)' }}>Left in HR, still active in the CRM</span>
        <span className="text-xs" style={muted}>({rows.length})</span>
        <button type="button" className="ml-auto text-xs underline" style={soft} onClick={load}>Refresh</button>
      </div>
      {!rows.length ? (
        <p className="text-xs m-0" style={muted}>Nobody. Everyone HR marks as left has no working CRM login.</p>
      ) : (
        <>
          <p className="text-xs m-0" style={soft}>
            HR marks these people as no longer employed, but their CRM login still works. Deactivate them in User Control Center, or ask HR to correct the record if it is wrong.
          </p>
          <div className="space-y-1">
            {rows.map(r => (
              <div key={r.user_id + r.sip_id} className="text-sm flex items-center gap-2 flex-wrap" style={{ color: 'var(--color-text)' }}>
                <span className="font-medium">{r.crm_name || r.hr_name || r.sip_id}</span>
                <span className="font-mono text-[11px]" style={muted}>{r.sip_id}</span>
                <span className="text-xs" style={soft}>{(r.crm_levels || []).join(', ')}</span>
                {r.left_at && <span className="text-xs" style={muted}>left {String(r.left_at).slice(0, 10)}</span>}
              </div>
            ))}
          </div>
        </>
      )}
    </Panel>
  );
}
