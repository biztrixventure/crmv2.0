import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, X, CheckCircle2 } from 'lucide-react';
import client from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import PollCard, { inkFor } from './PollCard';

// The poll popup. Comes up by itself for a poll the person has not answered
// (and again per the poll's re-show hours after "Later"), and on request when a
// poll notification is clicked (window event 'crm:open-poll').
//
// After the vote it stays up on the result, WhatsApp-style, until Done.
export const openPoll = (id) => window.dispatchEvent(new CustomEvent('crm:open-poll', { detail: { id: id || null } }));

const PollPopup = () => {
  const { user } = useAuth();
  const [polls, setPolls] = useState([]);
  const [asked, setAsked] = useState(null);     // a poll opened from the bell
  const [stay, setStay] = useState(null);       // the poll just answered: keep showing its result
  const [skipped, setSkipped] = useState([]);   // put off in this session
  const [picks, setPicks] = useState({});       // poll id -> option ids being chosen
  const [notes, setNotes] = useState({});
  const [editing, setEditing] = useState(null); // changing an answer already given
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const alive = useRef(true);

  const load = useCallback(() => client.get('polls')
    .then(r => { if (alive.current) setPolls(r.data.polls || []); return r.data.polls || []; })
    .catch(() => []), []);

  useEffect(() => {
    if (!user?.id) return undefined;
    alive.current = true;
    load();
    // Same slow poll as announcements: rare events, no realtime channel.
    const t = setInterval(() => { if (!document.hidden) load(); }, 3 * 60 * 1000);
    const onVis = () => { if (!document.hidden) load(); };
    const onOpen = (e) => { load().then(list => setAsked(e.detail?.id || list.find(p => p.status === 'open')?.id || list[0]?.id || null)); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('crm:open-poll', onOpen);
    return () => {
      alive.current = false; clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('crm:open-poll', onOpen);
    };
  }, [user?.id, load]);

  const due = polls.filter(p => p.due && !skipped.includes(p.id));
  const current = polls.find(p => p.id === (stay || asked)) || (stay || asked ? null : due[0]) || null;
  if (!current) return null;

  const accent = current.accent || '#2563eb';
  const open = current.status === 'open';
  const voted = !!current.my;
  const answering = open && (!voted || editing === current.id);
  const selected = picks[current.id] ?? current.my?.option_ids ?? [];
  const note = notes[current.id] ?? current.my?.comment ?? '';
  const showResults = !!current.results && !answering;
  // A poll that must be answered cannot be put off or closed until it is.
  const locked = current.required && open && !voted;

  const toggle = (id) => {
    setErr('');
    setPicks(prev => {
      const cur = prev[current.id] ?? current.my?.option_ids ?? [];
      if (!current.allow_multiple) return { ...prev, [current.id]: [id] };
      if (cur.includes(id)) return { ...prev, [current.id]: cur.filter(x => x !== id) };
      if (current.max_choices && cur.length >= current.max_choices) { setErr(`Pick at most ${current.max_choices}.`); return prev; }
      return { ...prev, [current.id]: [...cur, id] };
    });
  };

  const close = () => {
    const id = current.id;
    setErr(''); setEditing(null);
    if (stay === id) setStay(null);
    if (asked === id) setAsked(null);
    // Not answered and it came up by itself: tell the server "later".
    if (open && !voted && !skipped.includes(id)) {
      setSkipped(s => [...s, id]);
      client.post(`polls/${id}/dismiss`).catch(() => {});
    }
  };

  const vote = async () => {
    if (!selected.length) { setErr('Pick an option first.'); return; }
    setBusy(true); setErr('');
    try {
      await client.post(`polls/${current.id}/vote`, { option_ids: selected, comment: note });
      setStay(current.id); setEditing(null);
      await load();
    } catch (e) { setErr(e.response?.data?.error || 'Your answer could not be saved. Try again.'); }
    finally { setBusy(false); }
  };

  const waiting = due.filter(p => p.id !== current.id).length;

  return (
    <div className="fixed inset-0 z-[59] flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }}>
      <div className="w-full max-w-lg rounded-2xl overflow-hidden animate-scale-in flex flex-col" role="dialog" aria-modal="true" aria-label="Poll"
        style={{ backgroundColor: 'var(--color-surface)', boxShadow: 'var(--shadow-xl)', borderTop: `4px solid ${accent}`, maxHeight: '90vh' }}>
        <div className="flex items-center justify-between gap-3 px-6 pt-4 pb-2">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl flex items-center justify-center" style={{ backgroundColor: accent }}>
              <BarChart3 size={16} style={{ color: inkFor(accent) }} />
            </div>
            <span className="text-[11px] font-bold uppercase tracking-widest" style={{ color: 'var(--color-text-secondary)' }}>
              {open ? 'Poll' : 'Poll closed'}
            </span>
          </div>
          {!locked && (
            <button onClick={close} aria-label="Close" className="p-1.5 rounded-lg hover:bg-bg-secondary" style={{ color: 'var(--color-text-tertiary)' }}><X size={18} /></button>
          )}
        </div>

        <div className="px-6 pb-3 overflow-y-auto">
          {voted && !answering && (
            <p className="flex items-center gap-1.5 text-sm font-semibold mb-3" style={{ color: 'var(--color-success-600, #16a34a)' }}>
              <CheckCircle2 size={16} /> {current.thanks_text || 'Thank you. Your answer is saved.'}
            </p>
          )}
          <PollCard poll={current}
            selected={selected}
            onToggle={answering ? toggle : undefined}
            results={current.results} showResults={showResults}
            comment={note} onComment={answering ? (v) => setNotes(n => ({ ...n, [current.id]: v })) : undefined} />
          {voted && !answering && !current.results && (
            <p className="text-xs mt-3" style={{ color: 'var(--color-text-tertiary)' }}>
              {current.results_visibility === 'after_close' ? 'The result is shown when the poll closes.' : 'The result of this poll is not shown.'}
            </p>
          )}
          {err && <p className="text-sm font-semibold mt-3" style={{ color: 'var(--color-error-600, #dc2626)' }}>{err}</p>}
        </div>

        <div className="flex items-center justify-between gap-3 px-6 py-3.5" style={{ borderTop: '1px solid var(--color-border)' }}>
          <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
            {locked ? 'This poll needs your answer.' : waiting > 0 ? `${waiting} more poll${waiting === 1 ? '' : 's'}` : ''}
          </span>
          <div className="flex items-center gap-2">
            {answering ? (
              <>
                {!locked && (
                  <button onClick={editing ? () => { setEditing(null); setPicks(p => ({ ...p, [current.id]: undefined })); } : close}
                    className="px-4 py-2 rounded-xl font-semibold text-sm" style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}>
                    {editing ? 'Cancel' : 'Later'}
                  </button>
                )}
                <button onClick={vote} disabled={busy || !selected.length}
                  className="px-5 py-2 rounded-xl font-bold text-sm disabled:opacity-50"
                  style={{ backgroundColor: accent, color: inkFor(accent) }}>
                  {busy ? 'Saving…' : (current.button_label || 'Submit answer')}
                </button>
              </>
            ) : (
              <>
                {open && voted && current.allow_change && (
                  <button onClick={() => setEditing(current.id)}
                    className="px-4 py-2 rounded-xl font-semibold text-sm" style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}>
                    Change answer
                  </button>
                )}
                <button onClick={close} className="px-5 py-2 rounded-xl font-bold text-sm" style={{ backgroundColor: accent, color: inkFor(accent) }}>
                  {waiting > 0 ? 'Next' : 'Done'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default PollPopup;
