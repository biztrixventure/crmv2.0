import { useEffect, useMemo, useState } from 'react';
import {
  Shield, Plus, Trash2, Save, RotateCcw, AlertTriangle, Mail, User as UserIcon,
  Eye, EyeOff, Info, Lock, Send, Skull, Building2, Download, Activity, ChevronDown, Sliders,
  KeyRound, PauseCircle, PlayCircle,
} from 'lucide-react';
import client from '../../../api/client';
import {
  RO_ELIGIBLE_TABS, RO_PARITY_TAB_IDS, RO_DEFAULT_TAB_IDS, ADMIN_TAB_GROUPS, groupedRoTabs,
} from '../../../config/adminTabs';
import { ADMIN_CONTROLS, ALL_CONTROL_KEYS, groupedControls } from '../../../config/adminControls';
import { SectionHeader, Loading } from '../../UI/kit';

/*
 * ReadonlyAdminManager — SuperAdmin control center for every readonly_admin.
 *
 * One place to decide, per read-only admin (or as a role-wide default):
 *   • which sidebar tabs they see            (nav allowlist, from the shared
 *                                              adminTabs catalog — no drift)
 *   • which companies' data they can see      (server-enforced isolation)
 *   • what they can see vs. masked            (PII / financial / audit history)
 *   • whether they can copy anything          (no_copy → hard copy-lock)
 *   • which areas they can download           (per-area export toggles)
 *   • what they actually did                  (merged activity timeline)
 *
 * Posture is FULL PARITY, OPT-OUT: an unconfigured RO sees everything a
 * superadmin would (minus superadmin-only tabs); the operator removes access.
 */

// Capability flags. no_copy defaults FALSE (copy allowed) so a fresh RO is
// never locked out; the rest default TRUE (parity).
const FLAG_CATALOG = [
  { key: 'view_financial_data', label: 'See financial data', desc: 'Monthly + down payment amounts, revenue rollups', def: true },
  { key: 'view_pii',            label: 'See customer PII',   desc: 'Phone / email / address / name / VIN columns',  def: true },
  { key: 'view_audit_history',  label: 'See audit history',  desc: 'Expand edit_history audit trail in drawers',     def: true },
  { key: 'view_recordings',     label: 'Play call recordings', desc: 'Listen to / stream sale-call recordings',      def: true },
  { key: 'can_export',          label: 'Allow exports',      desc: 'Master switch for every CSV / Excel download',   def: true },
  { key: 'show_readonly_badge', label: 'Show read-only badge', desc: 'The "read-only admin — view only" banner on their dashboard', def: true },
  { key: 'show_write_blocked_alert', label: 'Show write-blocked alert', desc: 'The "Read-only account: writes are disabled" error when they try to change something. Off = the attempt fails silently (no alert).', def: true },
  { key: 'no_copy',             label: 'Block copying',      desc: 'Disable select / copy / cut / right-click / drag', def: false },
];
const DEFAULT_FLAGS = Object.fromEntries(FLAG_CATALOG.map(f => [f.key, f.def]));

const EXPORT_AREA_LABEL = {
  sales: 'Sales', transfers: 'Transfers', callbacks: 'Callbacks',
  customer_profile: 'Customer Profiles', numbers: 'Numbers', data_analyzer: 'Data Analyzer',
  company_data: 'Company Data', chat: 'Chat Transcripts', reviews: 'QA Reviews',
  reports: 'Company Reports', support: 'Support Reports', qa: 'QA Department',
};

const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameSet = (a, b) => eq([...(a || [])].sort(), [...(b || [])].sort());

// "Viewer" preset: sees the whole panel except the settings screens, cannot
// export, and every Delete button is gone. Nothing is ticked under "What they
// may change", so the account stays read-only until the operator ticks it.
const VIEWER_HIDDEN_TABS = ['business-rules', 'features'];
const viewerPreset = (flags) => ({
  allowed:  RO_PARITY_TAB_IDS.filter(id => !VIEWER_HIDDEN_TABS.includes(id)),
  flags:    { ...DEFAULT_FLAGS, ...(flags || {}), can_export: false },
  controls: ALL_CONTROL_KEYS.filter(k => /delete/.test(k)),
  writes:   [],
});

export default function ReadonlyAdminManager() {
  const [list, setList]         = useState([]);
  const [companies, setCompanies] = useState([]);
  const [exportAreas, setExportAreas] = useState([]);
  const [writeAreas, setWriteAreas] = useState([]);
  const [roleDefaults, setRoleDefaults] = useState(null);
  const [loading, setLoading]   = useState(false);
  const [err, setErr]           = useState('');
  const [savingId, setSavingId] = useState(null);
  const [openId, setOpenId]     = useState(null);

  // Create-new form
  const [showCreate, setShowCreate] = useState(false);
  const [nf, setNf] = useState({ email: '', pass: '', first: '', last: '', invite: false });
  const [newAllowed, setNewAllowed]   = useState(RO_DEFAULT_TAB_IDS);
  const [newFlags, setNewFlags]       = useState(DEFAULT_FLAGS);
  const [newCompanies, setNewCompanies] = useState(null);  // null = all
  const [creating, setCreating]       = useState(false);

  // Per-row edit state, keyed by user id.
  const [edit, setEdit] = useState({});   // { [id]: { allowed, flags, companies, export } }
  const [activity, setActivity] = useState({});  // { [id]: rows[] }
  const [showDefaults, setShowDefaults] = useState(false);

  const load = async () => {
    setLoading(true); setErr('');
    try {
      const [{ data }, cos] = await Promise.all([
        client.get('readonly-admins'),
        client.get('companies').catch(() => ({ data: [] })),
      ]);
      setList(data?.readonly_admins || []);
      setExportAreas(data?.export_areas || Object.keys(EXPORT_AREA_LABEL));
      setRoleDefaults(data?.role_defaults || null);
      setWriteAreas(data?.write_areas || []);
      const rawCos = Array.isArray(cos.data) ? cos.data : (cos.data?.companies || []);
      setCompanies(rawCos.map(c => ({ id: c.id, name: c.name })).filter(c => c.id));
    } catch (e) {
      setErr(e.response?.data?.error || 'Failed to load readonly admins.');
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  // Seed per-row edit state when server data arrives (don't clobber pending edits).
  useEffect(() => {
    setEdit(prev => {
      const next = { ...prev };
      list.forEach(u => {
        if (next[u.id] === undefined) next[u.id] = {
          allowed:   u.nav_allowed || null,
          flags:     { ...DEFAULT_FLAGS, ...(u.flags || {}) },
          companies: u.companies || null,
          export:    { ...(u.export || {}) },
          controls:  Array.isArray(u.controls) ? u.controls : [],   // disabled action keys
          writes:    Array.isArray(u.writes) ? u.writes : [],        // what they may change
          display_role_label: u.display_role_label || '',           // vanity role label ('' = real)
        };
      });
      return next;
    });
  }, [list]);

  const setRow = (id, patch) => setEdit(s => ({ ...s, [id]: { ...(s[id] || {}), ...patch } }));

  // ── tab helpers ────────────────────────────────────────────────────────────
  const toggleTab = (id, tabId) => {
    const cur = edit[id]?.allowed;
    const base = cur === null ? RO_PARITY_TAB_IDS.slice() : (cur || []);
    const next = base.includes(tabId) ? base.filter(x => x !== tabId) : [...base, tabId];
    setRow(id, { allowed: next });
  };

  // ── company helpers ──────────────────────────────────────────────────────
  const toggleCompany = (id, cid) => {
    const cur = edit[id]?.companies;
    const base = cur === null ? companies.map(c => c.id) : (cur || []);
    const next = base.includes(cid) ? base.filter(x => x !== cid) : [...base, cid];
    setRow(id, { companies: next });
  };

  // controls: `disabled` is the list of hidden action keys. Toggling a control
  // adds/removes its key from that list (checked = allowed/visible).
  const toggleControl = (id, key) => {
    const cur = edit[id]?.controls || [];
    const next = cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key];
    setRow(id, { controls: next });
  };
  const setAllControls = (id, disableAll) => setRow(id, { controls: disableAll ? [...ALL_CONTROL_KEYS] : [] });

  // ── save one RO ─────────────────────────────────────────────────────────
  const saveRow = async (id) => {
    setSavingId(id); setErr('');
    const e = edit[id] || {};
    const u = list.find(x => x.id === id) || {};
    const server = { allowed: u.nav_allowed || null, flags: { ...DEFAULT_FLAGS, ...(u.flags || {}) }, companies: u.companies || null, export: { ...(u.export || {}) }, controls: Array.isArray(u.controls) ? u.controls : [], display_role_label: u.display_role_label || '' };
    // Only persist facets the operator actually changed. This is critical: an
    // unconditional write would (a) stamp a full per-user flags/export override
    // that clobbers the role-default template, and (b) coerce a parity null nav
    // to [] → Dashboard-only lockout. We also never write a null nav (parity is
    // represented by the key being absent); the companies PUT handles null itself.
    const puts = [];
    if (!eq(e.allowed, server.allowed) && Array.isArray(e.allowed)) puts.push(client.put(`readonly-admins/${id}/nav`, { allowed: e.allowed }));
    if (!eq(e.flags, server.flags))         puts.push(client.put(`readonly-admins/${id}/flags`,     { flags: e.flags }));
    if (!eq(e.companies, server.companies)) puts.push(client.put(`readonly-admins/${id}/companies`, { companies: e.companies }));
    if (!eq(e.export, server.export))       puts.push(client.put(`readonly-admins/${id}/export`,    { export: e.export }));
    if (!eq(e.controls || [], server.controls)) puts.push(client.put(`readonly-admins/${id}/controls`, { controls: e.controls || [] }));
    if (!sameSet(e.writes, u.writes)) puts.push(client.put(`readonly-admins/${id}/writes`, { writes: e.writes || [] }));
    if ((e.display_role_label || '') !== server.display_role_label) puts.push(client.put(`readonly-admins/${id}/label`, { display_role_label: e.display_role_label || '' }));
    try {
      await Promise.all(puts);
      await load();
    } catch (er) {
      setErr(er.response?.data?.error || 'Save failed.');
    } finally { setSavingId(null); }
  };

  const loadActivity = async (id) => {
    try {
      const { data } = await client.get(`readonly-admins/${id}/activity`, { params: { limit: 100 } });
      setActivity(s => ({ ...s, [id]: data?.activity || [] }));
    } catch { setActivity(s => ({ ...s, [id]: [] })); }
  };

  const revoke = async (id, email) => {
    if (!window.confirm(`Revoke readonly_admin from ${email}?\n\nRole removed; auth user preserved (re-grant later without re-inviting). If stamped via READONLY_ADMIN_EMAIL, also remove them from that env var.`)) return;
    setSavingId(id);
    try { await client.delete(`readonly-admins/${id}`); await load(); }
    catch (e) { setErr(e.response?.data?.error || 'Revoke failed.'); }
    finally { setSavingId(null); }
  };
  const permanentDelete = async (id, email) => {
    if (!window.confirm(`PERMANENTLY delete ${email}?\n\nRemoves the auth user entirely. Irreversible.`)) return;
    if (window.prompt(`Type the email exactly to confirm:\n${email}`) !== email) { setErr('Email did not match. Cancelled.'); return; }
    setSavingId(id);
    try { await client.delete(`readonly-admins/${id}?permanent=true`); await load(); }
    catch (e) { setErr(e.response?.data?.error || 'Permanent delete failed.'); }
    finally { setSavingId(null); }
  };

  const doCreate = async (ev) => {
    ev?.preventDefault?.();
    if (!nf.email) { setErr('Email required.'); return; }
    if (!nf.invite && !nf.pass) { setErr('Password required (or check "Send invite email").'); return; }
    setCreating(true); setErr('');
    try {
      await client.post('readonly-admins', {
        email: nf.email, password: nf.invite ? undefined : nf.pass, send_invite: nf.invite,
        first_name: nf.first, last_name: nf.last,
        allowed: newAllowed, flags: newFlags, companies: newCompanies,
      });
      setNf({ email: '', pass: '', first: '', last: '', invite: false });
      setNewAllowed(RO_DEFAULT_TAB_IDS); setNewFlags(DEFAULT_FLAGS); setNewCompanies(null);
      setShowCreate(false);
      await load();
    } catch (e) { setErr(e.response?.data?.error || 'Create failed.'); }
    finally { setCreating(false); }
  };

  const groupedTabs = useMemo(() => groupedRoTabs(), []);

  return (
    <div className="space-y-5 animate-fade-in max-w-5xl">
      {/* Hero */}
      <SectionHeader level="page" icon={Shield} title="Readonly Admins"
        subtitle="Full SuperAdmin visibility, zero writes — governed per person: tabs, companies, masked fields, exports, copy-lock, and an activity log."
        actions={
          <>
            <span className="px-2.5 py-1 rounded-lg text-xs font-bold"
              style={{ background: 'color-mix(in srgb, var(--color-primary-600) 12%, transparent)', color: 'var(--color-primary-600)' }}>{list.length} active</span>
            <button onClick={() => setShowDefaults(s => !s)} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold"
              style={{ border: '1px solid var(--color-border)', color: 'var(--color-text)', background: 'var(--color-surface)' }}>
              <Sliders size={14} /> Role defaults
            </button>
            <button onClick={() => setShowCreate(s => !s)} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold text-white"
              style={{ background: 'var(--color-primary-600)' }}>
              <Plus size={14} /> {showCreate ? 'Close' : 'Add'}
            </button>
          </>
        } />

      <div className="rounded-xl p-3 text-xs flex items-start gap-2" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
        <Info size={13} className="flex-shrink-0 mt-0.5" />
        <span>Every control here is <strong>server-enforced</strong> (company scope + PII/financial masking + export gates) and takes effect on the RO's next load. Frontend hiding is only the polish — a hidden tab or button can't be re-enabled via devtools. Missing config = full parity.</span>
      </div>

      {err && <div className="rounded-xl p-3 text-xs flex items-start gap-2" style={{ backgroundColor: 'var(--color-error-50, #fef2f2)', color: 'var(--color-error-700, #b91c1c)', border: '1px solid var(--color-error-200, #fecaca)' }}><AlertTriangle size={13} className="flex-shrink-0 mt-0.5" />{err}</div>}

      {showDefaults && <RoleDefaultsPanel initial={roleDefaults} companies={companies} exportAreas={exportAreas} groupedTabs={groupedTabs} onSaved={() => { setShowDefaults(false); load(); }} onError={setErr} />}

      {/* Create form */}
      {showCreate && (
        <form onSubmit={doCreate} className="rounded-2xl p-5 space-y-3" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
          <p className="text-xs font-bold uppercase tracking-widest" style={{ color: 'var(--color-text-secondary)' }}>Create readonly admin</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Field label="Email"><input type="email" value={nf.email} onChange={e => setNf(s => ({ ...s, email: e.target.value }))} className="input text-sm w-full" placeholder="readonly@yourco.com" required /></Field>
            <Field label={nf.invite ? 'Password (invite link emailed)' : 'Temp password'}>
              <input type="password" value={nf.pass} onChange={e => setNf(s => ({ ...s, pass: e.target.value }))} className="input text-sm w-full" placeholder={nf.invite ? '— skipped —' : '≥8 chars'} minLength={nf.invite ? 0 : 8} disabled={nf.invite} required={!nf.invite} />
              <label className="flex items-center gap-1.5 mt-2 cursor-pointer text-[11px]" style={{ color: 'var(--color-text-secondary)' }}>
                <input type="checkbox" checked={nf.invite} onChange={e => setNf(s => ({ ...s, invite: e.target.checked }))} /><Send size={11} /> Send invite email
              </label>
            </Field>
            <Field label="First name"><input value={nf.first} onChange={e => setNf(s => ({ ...s, first: e.target.value }))} className="input text-sm w-full" /></Field>
            <Field label="Last name"><input value={nf.last} onChange={e => setNf(s => ({ ...s, last: e.target.value }))} className="input text-sm w-full" /></Field>
          </div>
          <Field label="Initial sidebar tabs">
            <TabMatrix grouped={groupedTabs} allowed={newAllowed} onToggle={(tid) => setNewAllowed(s => s.includes(tid) ? s.filter(x => x !== tid) : [...s, tid])} />
          </Field>
          <Field label="Permission flags">
            <div className="rounded-lg p-2 space-y-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
              {FLAG_CATALOG.map(f => (
                <label key={f.key} className="flex items-start gap-2 cursor-pointer text-xs">
                  <input type="checkbox" className="mt-0.5" checked={newFlags[f.key] === true} onChange={() => setNewFlags(s => ({ ...s, [f.key]: !s[f.key] }))} />
                  <span><strong>{f.label}</strong><span style={{ color: 'var(--color-text-tertiary)' }}> · {f.desc}</span></span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="Company scope (unchecked all = every company)">
            <CompanyMatrix companies={companies} selected={newCompanies} onToggle={(cid) => setNewCompanies(s => {
              const base = s === null ? companies.map(c => c.id) : s;
              return base.includes(cid) ? base.filter(x => x !== cid) : [...base, cid];
            })} onAll={() => setNewCompanies(null)} onNone={() => setNewCompanies([])} />
          </Field>
          <div className="flex items-center gap-2">
            <button type="submit" disabled={creating} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold text-white disabled:opacity-40" style={{ background: 'var(--gradient-sidebar)' }}>{creating ? '…' : <><Plus size={14} /> Create</>}</button>
            <button type="button" onClick={() => setShowCreate(false)} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold border" style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>Cancel</button>
          </div>
        </form>
      )}

      {/* List */}
      <div className="space-y-3">
        {loading && <Loading variant="rows" rows={4} label="Loading readonly admins…" />}
        {!loading && list.length === 0 && (
          <p className="text-sm text-center py-6 italic" style={{ color: 'var(--color-text-secondary)' }}>No readonly admins yet. Use Add above or set the <code>READONLY_ADMIN_EMAIL</code> env var.</p>
        )}
        {list.map(u => {
          const e = edit[u.id] || {};
          const expanded = openId === u.id;
          const server = { allowed: u.nav_allowed || null, flags: { ...DEFAULT_FLAGS, ...(u.flags || {}) }, companies: u.companies || null, export: { ...(u.export || {}) }, controls: Array.isArray(u.controls) ? u.controls : [], display_role_label: u.display_role_label || '' };
          const dirty = !eq(e.allowed, server.allowed) || !eq(e.flags, server.flags) || !eq(e.companies, server.companies) || !eq(e.export, server.export) || !eq(e.controls || [], server.controls) || !sameSet(e.writes, u.writes) || (e.display_role_label || '') !== server.display_role_label;
          return (
            <div key={u.id} className="rounded-2xl overflow-hidden" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
              <button onClick={() => { const willOpen = !expanded; setOpenId(willOpen ? u.id : null); if (willOpen && !activity[u.id]) loadActivity(u.id); }}
                className="w-full p-4 flex items-center justify-between gap-3 text-left hover:bg-bg-secondary transition-colors flex-wrap">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0" style={{ background: 'var(--color-bg-secondary)' }}><UserIcon size={16} style={{ color: 'var(--color-primary-600)' }} /></div>
                  <div className="min-w-0">
                    <p className="text-sm font-bold truncate" style={{ color: 'var(--color-text)' }}>{u.name || u.email}</p>
                    <p className="text-[11px] flex items-center gap-1.5 truncate" style={{ color: 'var(--color-text-tertiary)' }}><Mail size={10} /> {u.email}{u.last_sign_in && <> · last login {new Date(u.last_sign_in).toLocaleDateString()}</>}</p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 flex-shrink-0 flex-wrap">
                  {u.suspended && <Badge color="#fee2e2" text="#b91c1c" title="Sign-in is paused">Paused</Badge>}
                  {u.via_env && <Badge color="#fef3c7" text="#92400e" title="READONLY_ADMIN_EMAIL env">ENV</Badge>}
                  {u.via_role && <Badge color="#dcfce7" text="#166534" title="custom_roles assignment">ROLE</Badge>}
                  <Badge color="var(--color-bg-secondary)" text="var(--color-text-secondary)">{(e.allowed ?? server.allowed) === null ? 'All tabs' : `${(e.allowed || []).length} tabs`}</Badge>
                  <Badge color="var(--color-bg-secondary)" text="var(--color-text-secondary)">{(e.companies ?? server.companies) === null ? 'All cos' : `${(e.companies || []).length} cos`}</Badge>
                  {dirty && <Badge color="#fef9c3" text="#854d0e">unsaved</Badge>}
                  <ChevronDown size={16} style={{ color: 'var(--color-text-tertiary)', transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }} />
                </div>
              </button>

              {expanded && (
                <div className="px-4 pb-4 space-y-4 border-t" style={{ borderColor: 'var(--color-border)' }}>
                  {/* The account itself */}
                  <Section icon={<UserIcon size={12} />} title="Account">
                    <AccountPanel user={u} onDone={load} onError={setErr} />
                  </Section>

                  {/* Tabs */}
                  <Section icon={<Eye size={12} />} title="Sidebar tabs">
                    <div className="flex items-center gap-2 mb-2 flex-wrap">
                      <QuickBtn onClick={() => setRow(u.id, { allowed: RO_DEFAULT_TAB_IDS })} icon={<RotateCcw size={11} />}>Defaults</QuickBtn>
                      <QuickBtn onClick={() => setRow(u.id, { allowed: RO_PARITY_TAB_IDS.slice() })} icon={<Eye size={11} />}>All tabs</QuickBtn>
                      <QuickBtn onClick={() => setRow(u.id, { allowed: ['dashboard'] })} icon={<EyeOff size={11} />}>Dashboard only</QuickBtn>
                      <QuickBtn onClick={() => setRow(u.id, viewerPreset(e.flags))} icon={<Shield size={11} />}>Viewer (no export, no delete, no settings)</QuickBtn>
                    </div>
                    <p className="text-[11px] mb-2" style={{ color: 'var(--color-text-tertiary)' }}>Viewer sets four things at once: every tab except Business Rules and Feature Flags, exports off, every Delete button hidden, and nothing they may change. Review, then Save changes.</p>
                    <TabMatrix grouped={groupedTabs} allowed={e.allowed ?? server.allowed} onToggle={(tid) => toggleTab(u.id, tid)} />
                  </Section>

                  {/* Companies */}
                  <Section icon={<Building2 size={12} />} title="Company scope (server-enforced)">
                    <CompanyMatrix companies={companies} selected={e.companies ?? server.companies}
                      onToggle={(cid) => toggleCompany(u.id, cid)} onAll={() => setRow(u.id, { companies: null })} onNone={() => setRow(u.id, { companies: [] })} />
                  </Section>

                  {/* Display identity — vanity role label shown in the RO's own
                      profile/header. Enforcement never changes; this is cosmetic. */}
                  <Section icon={<UserIcon size={12} />} title="Display identity">
                    <label className="text-xs block" style={{ color: 'var(--color-text-secondary)' }}>
                      Role label shown in their profile
                      <input
                        value={e.display_role_label ?? server.display_role_label}
                        onChange={(ev) => setRow(u.id, { display_role_label: ev.target.value.slice(0, 40) })}
                        placeholder="Read-only Admin (default)"
                        className="input text-sm w-full mt-1" />
                      <span className="text-[11px] block mt-1" style={{ color: 'var(--color-text-tertiary)' }}>
                        e.g. “Super Admin”. Display only — they stay read-only everywhere. Blank = real label.
                      </span>
                    </label>
                  </Section>

                  {/* Flags */}
                  <Section icon={<Lock size={12} />} title="Data & capability flags">
                    <div className="rounded-lg p-2 space-y-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                      {FLAG_CATALOG.map(f => {
                        const on = (e.flags || server.flags)[f.key] === true;
                        return (
                          <label key={f.key} className="flex items-start gap-2 cursor-pointer text-xs">
                            <input type="checkbox" className="mt-0.5" checked={on} onChange={() => setRow(u.id, { flags: { ...(e.flags || server.flags), [f.key]: !on } })} />
                            <span><strong>{f.label}</strong><span style={{ color: 'var(--color-text-tertiary)' }}> · {f.desc}</span></span>
                          </label>
                        );
                      })}
                    </div>
                  </Section>

                  {/* Export areas */}
                  <Section icon={<Download size={12} />} title="Downloads by area">
                    <div className="rounded-lg p-2 grid grid-cols-2 md:grid-cols-3 gap-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
                      {exportAreas.map(a => {
                        const cfg = e.export || server.export;
                        const on = cfg[a] !== false;
                        return (
                          <label key={a} className="inline-flex items-center gap-1.5 cursor-pointer text-xs">
                            <input type="checkbox" checked={on} onChange={() => setRow(u.id, { export: { ...cfg, [a]: !on } })} />{EXPORT_AREA_LABEL[a] || a}
                          </label>
                        );
                      })}
                    </div>
                    <p className="text-[11px] sm:text-[10px] mt-1" style={{ color: 'var(--color-text-tertiary)' }}>The “Allow exports” flag above is the master switch; these refine it per area. Enforced at the egress guard.</p>
                  </Section>

                  {/* Per-button controls */}
                  <Section icon={<Sliders size={12} />} title="Buttons & actions (per tab)">
                    <div className="flex items-center gap-2 mb-2 flex-wrap">
                      <QuickBtn onClick={() => setAllControls(u.id, false)} icon={<Eye size={11} />}>All buttons</QuickBtn>
                      <QuickBtn onClick={() => setAllControls(u.id, true)} icon={<EyeOff size={11} />}>Hide all buttons</QuickBtn>
                      <span className="text-[11px] sm:text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>Unchecked = the button never renders for this admin.</span>
                    </div>
                    <ControlsMatrix disabled={e.controls ?? server.controls} onToggle={(k) => toggleControl(u.id, k)} />
                  </Section>

                  {/* Writes */}
                  <Section icon={<Lock size={12} />} title="What they may change (server-enforced)">
                    <WritesMatrix areas={writeAreas} value={e.writes || []} restricted={Array.isArray(e.companies ?? server.companies)}
                      onChange={(next) => setRow(u.id, { writes: next })} />
                  </Section>

                  {/* Activity */}
                  <Section icon={<Activity size={12} />} title="Activity">
                    <ActivityTimeline rows={activity[u.id]} onRefresh={() => loadActivity(u.id)} />
                  </Section>

                  {/* Actions */}
                  <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      <button onClick={() => revoke(u.id, u.email)} disabled={savingId === u.id} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border disabled:opacity-40" style={{ borderColor: 'var(--color-error-300, #fca5a5)', color: 'var(--color-error-700, #b91c1c)', backgroundColor: 'var(--color-error-50, #fef2f2)' }}><Trash2 size={12} /> Revoke</button>
                      <button onClick={() => permanentDelete(u.id, u.email)} disabled={savingId === u.id} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold text-white disabled:opacity-40" style={{ backgroundColor: '#dc2626' }}><Skull size={12} /> Permanent delete</button>
                    </div>
                    <button onClick={() => saveRow(u.id)} disabled={savingId === u.id || !dirty} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold text-white disabled:opacity-40" style={{ background: 'var(--gradient-sidebar)' }}><Save size={13} /> {savingId === u.id ? 'Saving…' : (dirty ? 'Save changes' : 'Saved')}</button>
                  </div>

                  {u.via_env && <p className="text-[11px] flex items-start gap-1.5" style={{ color: 'var(--color-warning-700, #b45309)' }}><Lock size={11} className="flex-shrink-0 mt-0.5" />Revoke isn't permanent while this email is in <code>READONLY_ADMIN_EMAIL</code> — remove it from the env var too.</p>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── small presentational helpers ────────────────────────────────────────────
function Field({ label, children }) {
  return (
    <div>
      <label className="text-[11px] font-bold uppercase tracking-widest mb-1.5 block" style={{ color: 'var(--color-text-secondary)' }}>{label}</label>
      {children}
    </div>
  );
}
function Section({ icon, title, children }) {
  return (
    <div className="pt-3">
      <p className="text-[11px] sm:text-[10px] font-bold uppercase tracking-widest mb-1.5 flex items-center gap-1.5" style={{ color: 'var(--color-text-tertiary)' }}>{icon}{title}</p>
      {children}
    </div>
  );
}
function Badge({ color, text, title, children }) {
  return <span title={title} className="inline-flex items-center gap-1 text-[11px] sm:text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded" style={{ backgroundColor: color, color: text }}>{children}</span>;
}
function QuickBtn({ onClick, icon, children }) {
  return <button onClick={onClick} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border" style={{ borderColor: 'var(--color-border)', color: 'var(--color-text-secondary)' }}>{icon}{children}</button>;
}
function TabMatrix({ grouped, allowed, onToggle }) {
  const isOn = (id) => allowed === null ? true : (Array.isArray(allowed) && allowed.includes(id));
  return (
    <div className="space-y-2">
      {grouped.map(([g, items]) => (
        <div key={g}>
          <p className="text-[11px] sm:text-[10px] font-bold uppercase tracking-widest mb-1" style={{ color: 'var(--color-text-tertiary)' }}>{ADMIN_TAB_GROUPS[g] || g}</p>
          <div className="rounded-lg p-2 grid grid-cols-2 md:grid-cols-3 gap-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
            {items.map(t => (
              <label key={t.id} className="inline-flex items-center gap-1.5 cursor-pointer text-xs">
                <input type="checkbox" checked={isOn(t.id)} disabled={t.id === 'dashboard'} onChange={() => onToggle(t.id)} />{t.label}
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
const TAB_LABEL = Object.fromEntries(RO_ELIGIBLE_TABS.map(t => [t.id, t.label]));
const CC_LABEL = { 'cc-sales': 'All Sales', 'cc-transfers': 'All Transfers', 'cc-callbacks': 'All Callbacks' };
function ControlsMatrix({ disabled, onToggle }) {
  const dis = Array.isArray(disabled) ? disabled : [];
  return (
    <div className="space-y-2">
      {groupedControls().map(([tabId, controls]) => (
        <div key={tabId}>
          <p className="text-[11px] sm:text-[10px] font-bold uppercase tracking-widest mb-1" style={{ color: 'var(--color-text-tertiary)' }}>{TAB_LABEL[tabId] || CC_LABEL[tabId] || tabId}</p>
          <div className="rounded-lg p-2 grid grid-cols-2 md:grid-cols-3 gap-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
            {controls.map(c => (
              <label key={c.key} className="inline-flex items-center gap-1.5 cursor-pointer text-xs">
                <input type="checkbox" checked={!dis.includes(c.key)} onChange={() => onToggle(c.key)} />{c.label}
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
function CompanyMatrix({ companies, selected, onToggle, onAll, onNone }) {
  const all = selected === null;
  return (
    <div>
      <div className="flex items-center gap-2 mb-1.5">
        <QuickBtn onClick={onAll} icon={<Eye size={11} />}>All companies</QuickBtn>
        <QuickBtn onClick={onNone} icon={<EyeOff size={11} />}>None</QuickBtn>
        <span className="text-[11px] sm:text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>{all ? 'Every company (parity)' : `${(selected || []).length} of ${companies.length}`}</span>
      </div>
      {companies.length === 0 ? (
        <p className="text-xs italic" style={{ color: 'var(--color-text-tertiary)' }}>No companies loaded.</p>
      ) : (
        <div className="rounded-lg p-2 grid grid-cols-2 md:grid-cols-3 gap-1.5 max-h-48 overflow-auto" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          {companies.map(c => (
            <label key={c.id} className="inline-flex items-center gap-1.5 cursor-pointer text-xs">
              <input type="checkbox" checked={all || (selected || []).includes(c.id)} onChange={() => onToggle(c.id)} /><span className="truncate">{c.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
function ActivityTimeline({ rows, onRefresh }) {
  if (rows === undefined) return <p className="text-xs italic" style={{ color: 'var(--color-text-tertiary)' }}>Loading activity…</p>;
  return (
    <div className="rounded-lg overflow-hidden" style={{ border: '1px solid var(--color-border)' }}>
      <div className="flex items-center justify-between px-2 py-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)' }}>
        <span className="text-[11px] sm:text-[10px] font-bold uppercase tracking-widest" style={{ color: 'var(--color-text-tertiary)' }}>{rows.length} recent events</span>
        <QuickBtn onClick={onRefresh} icon={<RotateCcw size={11} />}>Refresh</QuickBtn>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs italic px-2 py-3" style={{ color: 'var(--color-text-tertiary)' }}>No activity recorded yet.</p>
      ) : (
        <div className="max-h-64 overflow-auto divide-y" style={{ borderColor: 'var(--color-border)' }}>
          {rows.map((r, i) => (
            <div key={i} className="px-2 py-1.5 text-xs flex items-center gap-2 flex-wrap" style={{ borderColor: 'var(--color-border)' }}>
              <span style={{ color: 'var(--color-text-tertiary)', minWidth: 128 }}>{new Date(r.created_at).toLocaleString()}</span>
              <span className="font-bold" style={{ color: r.status === 'denied' || r.status === 'blocked' ? 'var(--color-error-700, #b91c1c)' : 'var(--color-text)' }}>{r.action_type}</span>
              {r.dataset && <span style={{ color: 'var(--color-text-secondary)' }}>{r.dataset}</span>}
              {r.surface && <span style={{ color: 'var(--color-text-tertiary)' }}>{r.surface}</span>}
              {r.path && <span style={{ color: 'var(--color-text-tertiary)' }}>{r.http_method} {r.path}</span>}
              <span className="ml-auto text-[11px] sm:text-[10px] px-1.5 py-0.5 rounded" style={{ backgroundColor: r.verified ? '#dcfce7' : '#f1f5f9', color: r.verified ? '#166534' : '#64748b' }}>{r.verified ? 'verified' : 'reported'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── what they may change ────────────────────────────────────────────────────
// Two ticks per area: Change (create + edit) and Delete. Nothing ticked = the
// account is read-only, which is how every account starts. The server decides
// (backend/utils/readonlyWrites.js); this only records the operator's choice.
function WritesMatrix({ areas, value, onChange, restricted }) {
  const on = (k) => value.includes(k);
  const toggle = (k) => onChange(on(k) ? value.filter(x => x !== k) : [...value, k]);
  const groups = [];
  areas.forEach(a => { let g = groups.find(x => x[0] === a.group); if (!g) { g = [a.group, []]; groups.push(g); } g[1].push(a); });
  const allKeys = (kind) => areas.map(a => `${a.key}.${kind}`);
  return (
    <div className="space-y-2">
      <div className="rounded-lg p-2 text-[11px] flex items-start gap-1.5" style={{ backgroundColor: 'var(--color-error-50, #fef2f2)', color: 'var(--color-error-700, #b91c1c)', border: '1px solid var(--color-error-200, #fecaca)' }}>
        <AlertTriangle size={12} className="flex-shrink-0 mt-0.5" />
        <span>A ticked box lets this person really change or delete things in that area, in every company, with a superadmin's reach. Leave everything unticked to keep them view-only. Signing in as another user, card details, permissions, IP access, data egress, connections, dialers and these settings can never be given here.</span>
      </div>
      {restricted && <p className="text-[11px]" style={{ color: 'var(--color-warning-700, #b45309)' }}>This person is limited to named companies, so these ticks do nothing for them: a change cannot be limited to their companies. Set Company scope to All companies first.</p>}
      <div className="flex items-center gap-2 flex-wrap">
        <QuickBtn onClick={() => onChange([])} icon={<EyeOff size={11} />}>View only (untick all)</QuickBtn>
        <QuickBtn onClick={() => onChange([...new Set([...value, ...allKeys('change')])])} icon={<Eye size={11} />}>Tick all Change</QuickBtn>
        <QuickBtn onClick={() => onChange(value.filter(k => !k.endsWith('.delete')))} icon={<EyeOff size={11} />}>Untick all Delete</QuickBtn>
      </div>
      {groups.map(([g, items]) => (
        <div key={g}>
          <p className="text-[11px] sm:text-[10px] font-bold uppercase tracking-widest mb-1" style={{ color: 'var(--color-text-tertiary)' }}>{g}</p>
          <div className="rounded-lg p-2 space-y-1" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
            {items.map(a => (
              <div key={a.key} className="flex items-center justify-between gap-3 text-xs flex-wrap">
                <span style={{ color: 'var(--color-text)' }}>{a.label}</span>
                <span className="flex items-center gap-4">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={on(`${a.key}.change`)} onChange={() => toggle(`${a.key}.change`)} />Add / edit</label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer" style={{ color: 'var(--color-error-700, #b91c1c)' }}><input type="checkbox" checked={on(`${a.key}.delete`)} onChange={() => toggle(`${a.key}.delete`)} />Delete</label>
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── the login itself: name, email, password, pause ──────────────────────────
// A readonly admin belongs to no company, so the ordinary user screens (which
// work on a company assignment) cannot reach these. Each button saves at once.
function AccountPanel({ user, onDone, onError }) {
  const [first, setFirst] = useState(user.first_name || (user.name || '').split(' ')[0] || '');
  const [last, setLast]   = useState(user.last_name || (user.name || '').split(' ').slice(1).join(' ') || '');
  const [email, setEmail] = useState(user.email || '');
  const [pw, setPw]       = useState('');
  const [busy, setBusy]   = useState('');
  const [note, setNote]   = useState('');
  const run = async (key, fn, okText) => {
    setBusy(key); setNote(''); onError('');
    try { await fn(); setNote(okText); await onDone(); }
    catch (e) { onError(e.response?.data?.error || 'That did not save.'); }
    finally { setBusy(''); }
  };
  const saveAccount = () => {
    if (email.trim().toLowerCase() !== (user.email || '').toLowerCase()
      && !window.confirm(`Change the sign-in email to ${email.trim()}?\n\nThey will sign in with the new address from now on.`)) return;
    run('account', () => client.put(`readonly-admins/${user.id}/account`, { first_name: first, last_name: last, email }), 'Account saved.');
  };
  const savePassword = () => {
    if (pw.length < 8) { onError('Password must be at least 8 characters.'); return; }
    run('pw', async () => { await client.put(`readonly-admins/${user.id}/password`, { password: pw }); setPw(''); }, 'Password changed. Give them the new one.');
  };
  const togglePause = () => {
    const next = !user.suspended;
    if (next && !window.confirm(`Pause sign-in for ${user.email}?\n\nThey cannot sign in until you resume it. Their settings are kept. A session that is already open can keep working for up to an hour.`)) return;
    run('pause', () => client.put(`readonly-admins/${user.id}/suspend`, { suspended: next }), next ? 'Sign-in paused.' : 'Sign-in resumed.');
  };
  const btn = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold border disabled:opacity-40';
  const btnStyle = { borderColor: 'var(--color-border)', color: 'var(--color-text)', backgroundColor: 'var(--color-surface)' };
  return (
    <div className="rounded-lg p-3 space-y-3" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
        <label className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>First name
          <input value={first} onChange={e => setFirst(e.target.value)} className="input text-sm w-full mt-1" />
        </label>
        <label className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>Last name
          <input value={last} onChange={e => setLast(e.target.value)} className="input text-sm w-full mt-1" />
        </label>
        <label className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>Sign-in email
          <input type="email" value={email} onChange={e => setEmail(e.target.value)} className="input text-sm w-full mt-1" />
        </label>
      </div>
      <div className="flex items-end gap-2 flex-wrap">
        <button onClick={saveAccount} disabled={busy !== ''} className={btn} style={btnStyle}><Save size={12} /> {busy === 'account' ? 'Saving…' : 'Save name & email'}</button>
        <label className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>New password
          <input type="password" value={pw} onChange={e => setPw(e.target.value)} placeholder="at least 8 characters" autoComplete="new-password" className="input text-sm mt-1 block" />
        </label>
        <button onClick={savePassword} disabled={busy !== '' || !pw} className={btn} style={btnStyle}><KeyRound size={12} /> {busy === 'pw' ? 'Saving…' : 'Set password'}</button>
        <button onClick={togglePause} disabled={busy !== ''} className={btn}
          style={user.suspended ? btnStyle : { borderColor: 'var(--color-error-300, #fca5a5)', color: 'var(--color-error-700, #b91c1c)', backgroundColor: 'var(--color-error-50, #fef2f2)' }}>
          {user.suspended ? <><PlayCircle size={12} /> Resume sign-in</> : <><PauseCircle size={12} /> Pause sign-in</>}
        </button>
      </div>
      {note && <p className="text-[11px]" style={{ color: 'var(--color-success-700, #15803d)' }}>{note}</p>}
    </div>
  );
}

// ── role-wide default template editor ───────────────────────────────────────
function RoleDefaultsPanel({ initial, companies, exportAreas, groupedTabs, onSaved, onError }) {
  const [tabs, setTabs] = useState(initial?.tabs ?? null);           // null = parity
  const [flags, setFlags] = useState({ ...DEFAULT_FLAGS, ...(initial?.flags || {}) });
  const [comp, setComp] = useState(initial?.companies ?? null);      // null = parity
  const [exp, setExp] = useState(initial?.export || {});
  const [controls, setControls] = useState(Array.isArray(initial?.controls) ? initial.controls : []);   // hidden buttons
  const [saving, setSaving] = useState(false);
  const toggleTab = (tid) => setTabs(s => {
    const base = s === null ? RO_PARITY_TAB_IDS.slice() : s;
    return base.includes(tid) ? base.filter(x => x !== tid) : [...base, tid];
  });
  const save = async () => {
    setSaving(true);
    try { await client.put('readonly-admins/defaults', { tabs, flags, companies: comp, export: exp, controls }); onSaved(); }
    catch (e) { onError(e.response?.data?.error || 'Save defaults failed.'); }
    finally { setSaving(false); }
  };
  return (
    <div className="rounded-2xl p-5 space-y-3" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-primary-300, var(--color-border))' }}>
      <p className="text-xs font-bold uppercase tracking-widest flex items-center gap-1.5" style={{ color: 'var(--color-text-secondary)' }}><Sliders size={13} /> Role-wide default template</p>
      <p className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>Applies to EVERY readonly admin under their own per-user overrides. Leave a section at parity (All) to not force it.</p>
      <Section icon={<Eye size={12} />} title="Default tabs">
        <div className="flex items-center gap-2 mb-2">
          <QuickBtn onClick={() => setTabs(null)} icon={<Eye size={11} />}>All (parity)</QuickBtn>
          <QuickBtn onClick={() => setTabs(RO_DEFAULT_TAB_IDS)} icon={<RotateCcw size={11} />}>Suggested</QuickBtn>
        </div>
        <TabMatrix grouped={groupedTabs} allowed={tabs} onToggle={toggleTab} />
      </Section>
      <Section icon={<Lock size={12} />} title="Default flags">
        <div className="rounded-lg p-2 space-y-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          {FLAG_CATALOG.map(f => (
            <label key={f.key} className="flex items-start gap-2 cursor-pointer text-xs">
              <input type="checkbox" className="mt-0.5" checked={flags[f.key] === true} onChange={() => setFlags(s => ({ ...s, [f.key]: !s[f.key] }))} />
              <span><strong>{f.label}</strong><span style={{ color: 'var(--color-text-tertiary)' }}> · {f.desc}</span></span>
            </label>
          ))}
        </div>
      </Section>
      <Section icon={<Download size={12} />} title="Default downloads by area">
        <div className="rounded-lg p-2 grid grid-cols-2 md:grid-cols-3 gap-1.5" style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          {exportAreas.map(a => (
            <label key={a} className="inline-flex items-center gap-1.5 cursor-pointer text-xs">
              <input type="checkbox" checked={exp[a] !== false} onChange={() => setExp(s => ({ ...s, [a]: !(s[a] !== false) }))} />{EXPORT_AREA_LABEL[a] || a}
            </label>
          ))}
        </div>
      </Section>
      <Section icon={<Building2 size={12} />} title="Default company scope">
        <CompanyMatrix companies={companies} selected={comp} onToggle={(cid) => setComp(s => {
          const base = s === null ? companies.map(c => c.id) : s;
          return base.includes(cid) ? base.filter(x => x !== cid) : [...base, cid];
        })} onAll={() => setComp(null)} onNone={() => setComp([])} />
      </Section>
      <Section icon={<Sliders size={12} />} title="Default buttons & actions">
        <ControlsMatrix disabled={controls} onToggle={(k) => setControls(s => s.includes(k) ? s.filter(x => x !== k) : [...s, k])} />
      </Section>
      <div className="flex justify-end">
        <button onClick={save} disabled={saving} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold text-white disabled:opacity-40" style={{ background: 'var(--gradient-sidebar)' }}><Save size={13} /> {saving ? 'Saving…' : 'Save template'}</button>
      </div>
    </div>
  );
}
