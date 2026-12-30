import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3, Plus, Edit2, Trash2, X, Eye, EyeOff, Copy, Bell, Download, ImagePlus,
  ArrowUp, ArrowDown, RotateCcw, Users,
} from 'lucide-react';
import { Button, Alert, Badge } from '../../UI';
import RichTextEditor from '../../UI/RichTextEditor';
import ThemedSelect from '../../UI/Select';
import ThemedDate from '../../UI/ThemedDate';
import { Loading, SectionHeader, KpiTile, PillTabs } from '../../UI/kit';
import client from '../../../api/client';
import { useAuth } from '../../../contexts/AuthContext';
import { auditedCSV } from '../../../utils/moduleExport';
import AudienceTargetPicker from './AudienceTargetPicker';
import PollCard, { inkFor } from '../../Engagement/PollCard';

// Admin -> Engagement -> Polls. Build a poll (question, write-up, pictures,
// options, rules, audience, timing) with a live preview of the popup, and read
// the answers: counts per option, who picked what, who has not answered.

const ACCENTS = ['#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0d9488', '#0f172a'];
const STATUS = {
  open:      { label: 'Open',      variant: 'success' },
  scheduled: { label: 'Scheduled', variant: 'warning' },
  closed:    { label: 'Closed',    variant: 'secondary' },
  off:       { label: 'Off',       variant: 'secondary' },
};
const VISIBILITY = [
  ['after_vote', 'After they answer (like WhatsApp)'],
  ['always', 'Always, even before answering'],
  ['after_close', 'Only when the poll closes'],
  ['never', 'Never (admin only)'],
];
const PRESETS = [
  ['Yes / No', ['Yes', 'No']],
  ['Yes / No / Maybe', ['Yes', 'No', 'Maybe']],
  ['Coming / Not coming', ["I'm coming", 'Not coming', 'Not sure yet']],
  ['1 to 5', ['1', '2', '3', '4', '5']],
];

const newId = () => Math.random().toString(36).slice(2, 10);
const opt = (label = '') => ({ id: newId(), label, image_url: null });
const blank = () => ({
  question: '', description: '', image_url: '', options: [opt(), opt()],
  allow_multiple: false, max_choices: '', allow_change: true, allow_comment: false, comment_label: '',
  anonymous: false, results_visibility: 'after_vote', show_voters: true, required: false,
  accent: ACCENTS[0], button_label: '', thanks_text: '',
  target_type: 'global', target_roles: [], target_user_ids: [], target_company_ids: [],
  starts_at: '', closes_at: '', reshow_hours: '', is_active: true,
});
const toLocal = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const when = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const targetLabel = (a) => a.target_type === 'global' ? 'Everyone'
  : a.target_type === 'role' ? `Roles: ${(a.target_roles || []).map(r => r.replace(/_/g, ' ')).join(', ') || '-'}`
  : a.target_type === 'users' ? `${(a.target_user_ids || []).length} people`
  : `${(a.target_company_ids || []).length} companies`;

const Label = ({ children }) => (
  <label className="block text-[11px] font-bold uppercase tracking-wide mb-1.5" style={{ color: 'var(--color-text-secondary)' }}>{children}</label>
);
const Group = ({ title, children }) => (
  <section className="rounded-xl p-4 space-y-3" style={{ border: '1px solid var(--color-border)' }}>
    <h4 className="text-sm font-bold" style={{ color: 'var(--color-text)' }}>{title}</h4>
    {children}
  </section>
);
const Tick = ({ checked, onChange, label, hint }) => (
  <label className="flex items-start gap-2 cursor-pointer select-none">
    <input type="checkbox" checked={!!checked} onChange={e => onChange(e.target.checked)} className="mt-0.5" />
    <span className="text-sm" style={{ color: 'var(--color-text)' }}>
      {label}{hint && <span className="block text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>{hint}</span>}
    </span>
  </label>
);

// A picture: pick a file (sent to the poll bucket) or remove it.
const usePicture = (onError) => {
  const [busy, setBusy] = useState(false);
  const send = (file) => new Promise((resolve) => {
    if (!file) return resolve(null);
    if (file.size > 5 * 1024 * 1024) { onError('The picture must be under 5 MB.'); return resolve(null); }
    const reader = new FileReader();
    reader.onload = async () => {
      setBusy(true);
      try {
        const r = await client.post('polls/upload', { content_type: file.type, data_base64: reader.result });
        resolve(r.data.url);
      } catch (e) { onError(e.response?.data?.error || 'The picture could not be uploaded.'); resolve(null); }
      finally { setBusy(false); }
    };
    reader.readAsDataURL(file);
  });
  return { busy, send };
};

const PictureButton = ({ onPick, busy, children, title }) => {
  const ref = useRef(null);
  return (
    <>
      <button type="button" title={title} disabled={busy} onClick={() => ref.current?.click()}
        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold hover:bg-bg-secondary disabled:opacity-50"
        style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
        <ImagePlus size={14} />{children}
      </button>
      <input ref={ref} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; onPick(f); }} />
    </>
  );
};

// ── the editor ───────────────────────────────────────────────────────────────
const Editor = ({ row, reference, onClose, onSave }) => {
  const [form, setForm] = useState(() => row
    ? { ...blank(), ...row, description: row.description || '', image_url: row.image_url || '',
        max_choices: row.max_choices || '', reshow_hours: row.reshow_hours || '',
        comment_label: row.comment_label || '', button_label: row.button_label || '', thanks_text: row.thanks_text || '',
        target_roles: row.target_roles || [], target_user_ids: row.target_user_ids || [], target_company_ids: row.target_company_ids || [],
        starts_at: toLocal(row.starts_at), closes_at: toLocal(row.closes_at) }
    : blank());
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState([]);           // the preview is clickable
  const [previewResults, setPreviewResults] = useState(false);
  const pic = usePicture(setErr);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const setOpt = (id, patch) => setForm(f => ({ ...f, options: f.options.map(o => o.id === id ? { ...o, ...patch } : o) }));
  const move = (i, d) => setForm(f => {
    const list = [...f.options]; const j = i + d;
    if (j < 0 || j >= list.length) return f;
    [list[i], list[j]] = [list[j], list[i]];
    return { ...f, options: list };
  });
  const hadVotes = !!row?.voters;

  const submit = async (e) => {
    e.preventDefault();
    const options = form.options.filter(o => o.label.trim());
    if (!form.question.trim()) { setErr('Write the question.'); return; }
    if (options.length < 2) { setErr('A poll needs at least two options.'); return; }
    setSaving(true); setErr('');
    try {
      await onSave({
        ...form, options,
        starts_at: form.starts_at ? new Date(form.starts_at).toISOString() : null,
        closes_at: form.closes_at ? new Date(form.closes_at).toISOString() : null,
      });
      onClose();
    } catch (er) { setErr(er.response?.data?.error || 'The poll could not be saved.'); }
    finally { setSaving(false); }
  };

  // Made-up numbers so the result look can be judged before anyone has voted.
  const sample = useMemo(() => {
    const opts = form.options.filter(o => o.label.trim());
    const counts = opts.map((_, i) => Math.max(1, 14 - i * 4));
    const voters = counts.reduce((a, b) => a + b, 0);
    return { voters, options: opts.map((o, i) => ({ id: o.id, count: counts[i], pct: Math.round((counts[i] / voters) * 100), names: form.show_voters && !form.anonymous ? ['Ali', 'Sara', 'Usman', 'Hina'].slice(0, Math.min(4, counts[i])) : undefined })) };
  }, [form.options, form.show_voters, form.anonymous]);
  const preview = { ...form, options: form.options.filter(o => o.label.trim()), max_choices: Number(form.max_choices) || null, closes_at: form.closes_at ? new Date(form.closes_at).toISOString() : null };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 overflow-y-auto" style={{ backgroundColor: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)' }}>
      <div className="relative w-full max-w-6xl my-6 rounded-2xl animate-scale-in" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-xl)' }}>
        <div className="flex items-center justify-between px-6 py-4 rounded-t-2xl" style={{ background: 'var(--gradient-sidebar)' }}>
          <div className="flex items-center gap-2.5"><BarChart3 size={20} className="text-white" /><h3 className="text-lg font-bold text-white">{row?.id ? 'Edit poll' : 'New poll'}</h3></div>
          <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30"><X size={18} className="text-white" /></button>
        </div>

        <form onSubmit={submit} className="grid grid-cols-1 lg:grid-cols-5 gap-6 p-6">
          <div className="lg:col-span-3 space-y-4">
            {err && <Alert type="error" message={err} />}

            <Group title="1. What you are asking">
              <div>
                <Label>Question *</Label>
                <input value={form.question} onChange={e => set('question', e.target.value)} maxLength={300} className="input" placeholder="Who is coming on the company tour?" />
              </div>
              <div>
                <Label>Write-up (optional)</Label>
                <RichTextEditor value={form.description} onChange={v => set('description', v)} minHeight={90}
                  placeholder="Date, place, what to bring… bold, lists, links and pictures work here." />
              </div>
              <div>
                <Label>Cover picture (optional)</Label>
                <div className="flex items-center gap-2 flex-wrap">
                  {form.image_url && <img src={form.image_url} alt="" className="h-14 w-24 object-cover rounded-lg" />}
                  <PictureButton busy={pic.busy} onPick={async f => { const u = await pic.send(f); if (u) set('image_url', u); }}>
                    {pic.busy ? 'Uploading…' : form.image_url ? 'Change' : 'Upload picture'}
                  </PictureButton>
                  {form.image_url && <button type="button" onClick={() => set('image_url', '')} className="text-xs font-semibold" style={{ color: 'var(--color-error-600, #dc2626)' }}>Remove</button>}
                </div>
              </div>
            </Group>

            <Group title="2. Options">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>Quick fill:</span>
                {PRESETS.map(([name, labels]) => (
                  <button key={name} type="button" onClick={() => set('options', labels.map(opt))}
                    className="px-2 py-1 rounded-md text-[11px] font-semibold hover:bg-bg-secondary" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>{name}</button>
                ))}
              </div>
              {hadVotes && <p className="text-[11px]" style={{ color: 'var(--color-warning-700, #b45309)' }}>This poll has answers. Rewording an option keeps its votes; removing an option drops the votes it had.</p>}
              <div className="space-y-2">
                {form.options.map((o, i) => (
                  <div key={o.id} className="flex items-center gap-1.5">
                    <span className="w-5 text-xs text-center tabular-nums" style={{ color: 'var(--color-text-tertiary)' }}>{i + 1}</span>
                    {o.image_url && <img src={o.image_url} alt="" className="w-9 h-9 rounded-lg object-cover flex-shrink-0" />}
                    <input value={o.label} onChange={e => setOpt(o.id, { label: e.target.value })} maxLength={200} className="input flex-1" placeholder={`Option ${i + 1}`} />
                    {o.image_url
                      ? <button type="button" title="Remove picture" onClick={() => setOpt(o.id, { image_url: null })} className="p-1.5 rounded hover:bg-bg-secondary"><X size={14} style={{ color: 'var(--color-text-tertiary)' }} /></button>
                      : <PictureButton title="Add a picture to this option" busy={pic.busy} onPick={async f => { const u = await pic.send(f); if (u) setOpt(o.id, { image_url: u }); }} />}
                    <button type="button" title="Move up" disabled={i === 0} onClick={() => move(i, -1)} className="p-1.5 rounded hover:bg-bg-secondary disabled:opacity-30"><ArrowUp size={14} /></button>
                    <button type="button" title="Move down" disabled={i === form.options.length - 1} onClick={() => move(i, 1)} className="p-1.5 rounded hover:bg-bg-secondary disabled:opacity-30"><ArrowDown size={14} /></button>
                    <button type="button" title="Remove option" disabled={form.options.length <= 2} onClick={() => set('options', form.options.filter(x => x.id !== o.id))} className="p-1.5 rounded hover:bg-error-50 disabled:opacity-30"><Trash2 size={14} style={{ color: 'var(--color-error-500)' }} /></button>
                  </div>
                ))}
              </div>
              {form.options.length < 20 && (
                <button type="button" onClick={() => set('options', [...form.options, opt()])} className="inline-flex items-center gap-1 text-xs font-bold" style={{ color: 'var(--color-primary-600)' }}><Plus size={14} /> Add option</button>
              )}
            </Group>

            <Group title="3. How people answer">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Tick checked={form.allow_multiple} onChange={v => set('allow_multiple', v)} label="More than one option may be picked" />
                {form.allow_multiple && (
                  <div><Label>At most (blank = any number)</Label>
                    <input type="number" min="1" max="20" value={form.max_choices} onChange={e => set('max_choices', e.target.value)} className="input" /></div>
                )}
                <Tick checked={form.allow_change} onChange={v => set('allow_change', v)} label="The answer can be changed later" />
                <Tick checked={form.required} onChange={v => set('required', v)} label="Must be answered" hint="The popup has no Later button and cannot be closed until they answer." />
                <Tick checked={form.allow_comment} onChange={v => set('allow_comment', v)} label="Let them add a note" />
                {form.allow_comment && (
                  <div><Label>Note box label</Label>
                    <input value={form.comment_label} onChange={e => set('comment_label', e.target.value)} maxLength={120} className="input" placeholder="Anyone coming with you?" /></div>
                )}
              </div>
            </Group>

            <Group title="4. The result">
              <div>
                <Label>When the floor sees the result</Label>
                <ThemedSelect value={form.results_visibility} onChange={e => set('results_visibility', e.target.value)} className="input">
                  {VISIBILITY.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </ThemedSelect>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Tick checked={form.anonymous} onChange={v => set('anonymous', v)} label="Anonymous poll" hint="Nobody is named with their answer, not even to the admin. Counts only." />
                {!form.anonymous && <Tick checked={form.show_voters} onChange={v => set('show_voters', v)} label="Show who picked each option" hint="Off = the floor sees counts only; the admin still sees names." />}
              </div>
            </Group>

            <Group title="5. Look">
              <div>
                <Label>Colour</Label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {ACCENTS.map(c => (
                    <button key={c} type="button" title={c} onClick={() => set('accent', c)} className="w-7 h-7 rounded-full"
                      style={{ backgroundColor: c, outline: form.accent === c ? '2px solid var(--color-text)' : 'none', outlineOffset: 2 }} />
                  ))}
                  <input type="color" value={form.accent} onChange={e => set('accent', e.target.value)} className="w-9 h-8 rounded cursor-pointer" title="Any colour" />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><Label>Button text</Label><input value={form.button_label} onChange={e => set('button_label', e.target.value)} maxLength={40} className="input" placeholder="Submit answer" /></div>
                <div><Label>Thank-you line</Label><input value={form.thanks_text} onChange={e => set('thanks_text', e.target.value)} maxLength={300} className="input" placeholder="Thank you. Your answer is saved." /></div>
              </div>
            </Group>

            <Group title="6. Who and when">
              <AudienceTargetPicker withType value={form} onChange={v => setForm(f => ({ ...f, ...v }))} reference={reference} />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div><Label>Starts (blank = now)</Label><ThemedDate withTime value={form.starts_at} onChange={e => set('starts_at', e.target.value)} className="input" /></div>
                <div><Label>Closes (blank = never)</Label><ThemedDate withTime value={form.closes_at} onChange={e => set('closes_at', e.target.value)} className="input" /></div>
                <div><Label>Ask again after (hrs)</Label><input type="number" min="1" value={form.reshow_hours} onChange={e => set('reshow_hours', e.target.value)} className="input" placeholder="once" /></div>
              </div>
              <p className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>Ask again: the popup returns every N hours for someone who pressed Later. Blank = it is shown once; they can still open it from the bell.</p>
              <Tick checked={form.is_active} onChange={v => set('is_active', v)} label="Switched on" />
            </Group>

            <div className="flex gap-3">
              <Button type="button" variant="secondary" onClick={onClose} className="flex-1">Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving || pic.busy} className="flex-1">{saving ? 'Saving…' : row?.id ? 'Save poll' : 'Create and send'}</Button>
            </div>
          </div>

          <aside className="lg:col-span-2">
            <div className="lg:sticky lg:top-4 space-y-2">
              <div className="flex items-center justify-between">
                <Label>Preview</Label>
                <PillTabs items={[{ key: 'ask', label: 'Answering' }, { key: 'res', label: 'Result' }]} value={previewResults ? 'res' : 'ask'} onChange={k => setPreviewResults(k === 'res')} />
              </div>
              <div className="rounded-2xl overflow-hidden" style={{ border: '1px solid var(--color-border)', borderTop: `4px solid ${form.accent}`, backgroundColor: 'var(--color-surface)', boxShadow: 'var(--shadow-lg)' }}>
                <div className="p-5">
                  <PollCard poll={preview}
                    selected={pick.filter(id => preview.options.some(o => o.id === id))}
                    onToggle={previewResults ? undefined : (id) => setPick(p => preview.allow_multiple ? (p.includes(id) ? p.filter(x => x !== id) : [...p, id]) : [id])}
                    results={sample} showResults={previewResults}
                    comment="" onComment={previewResults ? undefined : () => {}} />
                </div>
                <div className="flex justify-end gap-2 px-5 py-3" style={{ borderTop: '1px solid var(--color-border)' }}>
                  {!form.required && !previewResults && <span className="px-4 py-2 rounded-xl font-semibold text-sm" style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}>Later</span>}
                  <span className="px-5 py-2 rounded-xl font-bold text-sm" style={{ backgroundColor: form.accent, color: inkFor(form.accent) }}>
                    {previewResults ? 'Done' : (form.button_label || 'Submit answer')}
                  </span>
                </div>
              </div>
              {previewResults && <p className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>The numbers and names here are made up, to show the look.</p>}
            </div>
          </aside>
        </form>
      </div>
    </div>
  );
};

// ── the result ───────────────────────────────────────────────────────────────
const Results = ({ pollId, canWrite, onClose, onChanged }) => {
  const [data, setData] = useState(null);
  const [tab, setTab] = useState('options');
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => client.get(`polls/${pollId}/results`).then(r => setData(r.data)).catch(e => setErr(e.response?.data?.error || 'The result could not be loaded.'));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [pollId]);

  if (!data) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}>
        <div className="w-full max-w-3xl p-6 rounded-2xl" style={{ backgroundColor: 'var(--color-surface)' }}>
          {err ? <><Alert type="error" message={err} /><Button variant="secondary" onClick={onClose} className="mt-3">Close</Button></> : <Loading variant="rows" rows={4} />}
        </div>
      </div>
    );
  }

  const { poll } = data;
  const labelOf = Object.fromEntries((poll.options || []).map(o => [o.id, o.label]));
  const rate = data.audience ? Math.round((data.voters / data.audience) * 100) : 0;
  const needle = q.trim().toLowerCase();
  const hit = (p) => !needle || `${p.name} ${p.company || ''} ${p.role || ''}`.toLowerCase().includes(needle);
  const answers = (data.answers || []).filter(hit);
  const missing = (data.not_answered || []).filter(hit);
  const comments = data.anonymous ? (data.comments || []) : (data.answers || []).filter(a => a.comment);
  const namesFor = (id) => (data.answers || []).filter(a => a.option_ids.includes(id)).map(a => a.name);
  const results = { voters: data.voters, options: data.options.map(o => ({ ...o, names: data.anonymous ? undefined : namesFor(o.id) })) };

  const exportCsv = async () => {
    const rows = data.anonymous
      ? data.options.map(o => [labelOf[o.id], o.count, `${o.pct}%`])
      : [
          ...(data.answers || []).map(a => [a.name, a.company || '', (a.role || '').replace(/_/g, ' '), a.option_ids.map(id => labelOf[id]).join(' | '), a.comment || '', when(a.at)]),
          ...(data.not_answered || []).map(p => [p.name, p.company || '', (p.role || '').replace(/_/g, ' '), 'Not answered', '', '']),
        ];
    const headers = data.anonymous ? ['Option', 'Votes', 'Share'] : ['Name', 'Company', 'Role', 'Answer', 'Note', 'Answered at'];
    const r = await auditedCSV('polls', rows, headers, `poll-${poll.question.slice(0, 40).replace(/[^a-z0-9]+/gi, '-')}.csv`);
    if (!r.ok) setErr(r.error);
  };
  const remind = async () => {
    setBusy(true); setErr(''); setMsg('');
    try { const r = await client.post(`polls/${poll.id}/remind`); setMsg(`Reminder sent to ${r.data.reminded} people.`); }
    catch (e) { setErr(e.response?.data?.error || 'The reminder could not be sent.'); }
    finally { setBusy(false); }
  };
  const reset = async () => {
    if (!window.confirm('Delete every answer of this poll? This cannot be undone.')) return;
    setBusy(true);
    try { await client.post(`polls/${poll.id}/reset`); await load(); onChanged(); setMsg('Every answer was deleted.'); }
    catch (e) { setErr(e.response?.data?.error || 'The answers could not be deleted.'); }
    finally { setBusy(false); }
  };

  const tabs = [
    { key: 'options', label: 'By option' },
    ...(data.anonymous ? [] : [{ key: 'answers', label: 'Answered', count: data.voters }, { key: 'missing', label: 'Not answered', count: data.not_answered_count }]),
    ...(comments.length ? [{ key: 'notes', label: 'Notes', count: comments.length }] : []),
  ];
  const Th = ({ children }) => <th className="px-3 py-2 text-left text-xs font-bold uppercase" style={{ color: 'var(--color-text-secondary)' }}>{children}</th>;
  const Td = ({ children }) => <td className="px-3 py-2 text-sm" style={{ color: 'var(--color-text)' }}>{children}</td>;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 overflow-y-auto" style={{ backgroundColor: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)' }} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="relative w-full max-w-4xl my-6 rounded-2xl animate-scale-in" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-xl)', borderTop: `4px solid ${poll.accent}` }}>
        <div className="flex items-start justify-between gap-3 px-6 pt-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <Badge variant={STATUS[poll.status]?.variant} size="sm">{STATUS[poll.status]?.label}</Badge>
              <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>{targetLabel(poll)}{poll.closes_at ? ` · closes ${when(poll.closes_at)}` : ''}{data.anonymous ? ' · anonymous' : ''}</span>
            </div>
            <h3 className="text-lg font-bold mt-1" style={{ color: 'var(--color-text)' }}>{poll.question}</h3>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg hover:bg-bg-secondary flex-shrink-0"><X size={18} /></button>
        </div>

        <div className="p-6 space-y-4">
          {err && <Alert type="error" message={err} />}
          {msg && <Alert type="success" message={msg} />}

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <KpiTile icon={Users} label="Asked" value={data.audience} tone="primary" />
            <KpiTile icon={BarChart3} label="Answered" value={data.voters} tone="success" />
            <KpiTile label="Response rate" value={`${rate}%`} tone="primary" />
            <KpiTile label="Not answered" value={data.not_answered_count} tone="warning" />
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <PillTabs items={tabs} value={tab} onChange={setTab} />
            <div className="flex items-center gap-2 flex-wrap">
              {tab !== 'options' && tab !== 'notes' && <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, company, role" className="input text-sm" style={{ width: 220 }} />}
              <Button variant="secondary" onClick={exportCsv} className="flex items-center gap-1.5"><Download size={14} /> Export</Button>
              {canWrite && poll.status === 'open' && data.not_answered_count > 0 && <Button variant="secondary" disabled={busy} onClick={remind} className="flex items-center gap-1.5"><Bell size={14} /> Remind</Button>}
              {canWrite && data.voters > 0 && <Button variant="secondary" disabled={busy} onClick={reset} className="flex items-center gap-1.5"><RotateCcw size={14} /> Clear answers</Button>}
            </div>
          </div>

          {tab === 'options' && (
            <div className="max-w-2xl"><PollCard poll={{ ...poll, description: '', closes_at: null }} results={results} showResults /></div>
          )}

          {tab === 'answers' && (
            <div className="rounded-xl overflow-x-auto" style={{ border: '1px solid var(--color-border)' }}>
              <table className="w-full">
                <thead><tr style={{ backgroundColor: 'var(--color-bg-secondary)' }}><Th>Name</Th><Th>Company</Th><Th>Role</Th><Th>Answer</Th><Th>Note</Th><Th>When</Th></tr></thead>
                <tbody>
                  {answers.map(a => (
                    <tr key={a.user_id} style={{ borderTop: '1px solid var(--color-border)' }}>
                      <Td><b>{a.name}</b></Td><Td>{a.company || '-'}</Td><Td>{(a.role || '-').replace(/_/g, ' ')}</Td>
                      <Td>{a.option_ids.map(id => labelOf[id]).join(', ')}</Td><Td>{a.comment || ''}</Td><Td>{when(a.at)}</Td>
                    </tr>
                  ))}
                  {!answers.length && <tr><td colSpan={6} className="px-3 py-6 text-center text-sm" style={{ color: 'var(--color-text-tertiary)' }}>Nobody here yet.</td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'missing' && (
            <div className="rounded-xl overflow-x-auto" style={{ border: '1px solid var(--color-border)' }}>
              <table className="w-full">
                <thead><tr style={{ backgroundColor: 'var(--color-bg-secondary)' }}><Th>Name</Th><Th>Company</Th><Th>Role</Th></tr></thead>
                <tbody>
                  {missing.map(p => (
                    <tr key={p.user_id} style={{ borderTop: '1px solid var(--color-border)' }}>
                      <Td><b>{p.name}</b></Td><Td>{p.company || '-'}</Td><Td>{(p.role || '-').replace(/_/g, ' ')}</Td>
                    </tr>
                  ))}
                  {!missing.length && <tr><td colSpan={3} className="px-3 py-6 text-center text-sm" style={{ color: 'var(--color-text-tertiary)' }}>Everyone has answered.</td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'notes' && (
            <div className="space-y-2">
              {comments.map((c, i) => (
                <div key={i} className="rounded-xl px-4 py-3" style={{ border: '1px solid var(--color-border)' }}>
                  <p className="text-sm" style={{ color: 'var(--color-text)' }}>{c.comment}</p>
                  <p className="text-[11px] mt-1" style={{ color: 'var(--color-text-tertiary)' }}>{c.name ? `${c.name} · ` : ''}{when(c.at)}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// ── the list ─────────────────────────────────────────────────────────────────
const PollsManager = () => {
  const { user } = useAuth();
  const canWrite = user?.role === 'superadmin';
  const [rows, setRows] = useState([]);
  const [reference, setReference] = useState({ roles: [], companies: [], users: [] });
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState(null);
  const [resultsFor, setResultsFor] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [error, setError] = useState('');

  const load = async () => {
    try { const r = await client.get('polls/manage'); setRows(r.data.polls || []); setError(''); }
    catch (e) { setError(e.response?.data?.error || 'The polls could not be loaded.'); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); client.get('announcements/reference').then(r => setReference(r.data)).catch(() => {}); }, []);

  const save = async (payload) => {
    if (editor?.row?.id) await client.put(`polls/${editor.row.id}`, payload);
    else await client.post('polls', payload);
    load();
  };
  const toggle = async (p) => { try { await client.put(`polls/${p.id}`, { is_active: !p.is_active }); } catch (e) { setError(e.response?.data?.error || 'Could not change it.'); } load(); };
  const del = async (p) => { try { await client.delete(`polls/${p.id}`); } catch (e) { setError(e.response?.data?.error || 'Could not delete it.'); } setConfirm(null); load(); };
  // A copy: same poll, new option ids, no answers. Opens in the editor; nothing is made until it is saved.
  const copy = (p) => setEditor({ row: { ...p, id: undefined, voters: 0, question: `${p.question} (copy)`, options: p.options.map(o => ({ ...o, id: newId() })), starts_at: null, closes_at: null } });

  return (
    <div className="space-y-5 animate-fade-in">
      <SectionHeader level="page" icon={BarChart3} title="Polls"
        subtitle="Ask everyone, a role, a company or named people a question. They answer in a popup; the result is here."
        actions={canWrite && <Button variant="primary" onClick={() => setEditor({ row: null })} className="flex items-center gap-1.5"><Plus size={16} /> New poll</Button>} />

      {error && <Alert type="error" message={error} />}

      {loading ? <Loading variant="rows" rows={4} />
      : rows.length === 0 ? (
        <div className="rounded-2xl p-12 text-center" style={{ backgroundColor: 'var(--color-surface)', border: '1px dashed var(--color-border)' }}>
          <BarChart3 size={40} className="mx-auto mb-3" style={{ color: 'var(--color-text-tertiary)', opacity: 0.5 }} />
          <p className="text-sm" style={{ color: 'var(--color-text-secondary)' }}>No polls yet.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {rows.map(p => {
            const countOf = Object.fromEntries((p.counts || []).map(c => [c.id, c]));
            return (
              <div key={p.id} className={`rounded-2xl p-5 ${p.is_active ? '' : 'opacity-70'}`} style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', borderTop: `4px solid ${p.accent}` }}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge variant={STATUS[p.status]?.variant} size="sm">{STATUS[p.status]?.label}</Badge>
                      <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>{targetLabel(p)}</span>
                    </div>
                    <h4 className="font-bold mt-1.5 break-words" style={{ color: 'var(--color-text)' }}>{p.question}</h4>
                    <p className="text-[11px] mt-0.5" style={{ color: 'var(--color-text-tertiary)' }}>
                      {p.status === 'scheduled' ? `Starts ${when(p.starts_at)}` : `Made ${when(p.created_at)}`}{p.closes_at ? ` · closes ${when(p.closes_at)}` : ''}
                    </p>
                  </div>
                  {p.image_url && <img src={p.image_url} alt="" className="w-16 h-12 rounded-lg object-cover flex-shrink-0" />}
                </div>

                <div className="mt-3 space-y-1.5">
                  {p.options.slice(0, 5).map(o => {
                    const c = countOf[o.id] || { count: 0, pct: 0 };
                    return (
                      <div key={o.id}>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate" style={{ color: 'var(--color-text)' }}>{o.label}</span>
                          <span className="font-bold tabular-nums flex-shrink-0" style={{ color: 'var(--color-text-secondary)' }}>{c.count} ({c.pct}%)</span>
                        </div>
                        <div className="h-1.5 rounded-full overflow-hidden mt-0.5" style={{ backgroundColor: 'var(--color-bg-secondary)' }}>
                          <div className="h-full rounded-full" style={{ width: `${Math.min(100, c.pct)}%`, backgroundColor: p.accent }} />
                        </div>
                      </div>
                    );
                  })}
                  {p.options.length > 5 && <p className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>and {p.options.length - 5} more options</p>}
                </div>

                <div className="flex items-center justify-between gap-2 mt-4 pt-3 flex-wrap" style={{ borderTop: '1px solid var(--color-border)' }}>
                  <span className="text-xs font-semibold" style={{ color: 'var(--color-text-secondary)' }}>{p.voters} answered</span>
                  <div className="flex items-center gap-1">
                    <Button variant="secondary" onClick={() => setResultsFor(p.id)} className="flex items-center gap-1.5"><BarChart3 size={14} /> Results</Button>
                    {canWrite && <>
                      <button onClick={() => toggle(p)} title={p.is_active ? 'Switch off' : 'Switch on'} className="p-1.5 rounded hover:bg-bg-secondary">{p.is_active ? <Eye size={15} style={{ color: 'var(--color-success-600)' }} /> : <EyeOff size={15} style={{ color: 'var(--color-text-tertiary)' }} />}</button>
                      <button onClick={() => setEditor({ row: p })} title="Edit" className="p-1.5 rounded hover:bg-bg-secondary"><Edit2 size={15} style={{ color: 'var(--color-primary-500)' }} /></button>
                      <button onClick={() => copy(p)} title="Make a copy" className="p-1.5 rounded hover:bg-bg-secondary"><Copy size={15} style={{ color: 'var(--color-text-secondary)' }} /></button>
                      <button onClick={() => setConfirm(p)} title="Delete" className="p-1.5 rounded hover:bg-error-50"><Trash2 size={15} style={{ color: 'var(--color-error-500)' }} /></button>
                    </>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editor && <Editor row={editor.row} reference={reference} onClose={() => setEditor(null)} onSave={save} />}
      {resultsFor && <Results pollId={resultsFor} canWrite={canWrite} onClose={() => setResultsFor(null)} onChanged={load} />}
      {confirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
          <div className="w-full max-w-md p-6 rounded-2xl" style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
            <h3 className="text-lg font-bold mb-1" style={{ color: 'var(--color-text)' }}>Delete poll</h3>
            <p className="text-sm mb-5" style={{ color: 'var(--color-text-secondary)' }}>Delete “{confirm.question}” and its {confirm.voters} answers? This cannot be undone.</p>
            <div className="flex gap-3"><Button variant="secondary" onClick={() => setConfirm(null)} className="flex-1">Cancel</Button><Button variant="danger" onClick={() => del(confirm)} className="flex-1">Delete</Button></div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PollsManager;
