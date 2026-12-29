import { memo, useMemo, useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { downloadUrl } from '../../utils/attachmentUrl';
import { ArrowLeft, Lock, MoreVertical, Pencil, Trash2, Check, CheckCheck, AlertCircle, Megaphone, FileText, Download, Settings, Reply, EyeOff, Clock, Plus, ArrowDown, RotateCcw, X, Paperclip } from 'lucide-react';
import { useChat } from '../../hooks/useChat';
import { isTouchKeyboard } from '../../hooks/useTouchKeyboard';
import { useLastSeen } from '../../hooks/useLastSeen';
import { formatLastSeen } from '../../utils/lastSeen';
import { sanitizeChatHtml } from '../../utils/chatHtml';
import Avatar from './Avatar';
import PresenceDot from './PresenceDot';
import Composer from './Composer';
import EmojiGrid from './EmojiGrid';
import ImageViewer from './ImageViewer';

const QUICK = ['👍', '❤️', '😂', '🔥', '✅', '🙏'];

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const dayLabel = (s) => {
  const d = new Date(s); const today = new Date();
  const yest = new Date(); yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};
const clockTime = (s) => new Date(s).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fullTime = (s) => new Date(s).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// Messages from one person a few minutes apart read as ONE block: name once,
// picture once, time once.
const GROUP_GAP_MS = 5 * 60 * 1000;
const sameBlock = (a, b) => !!a && !!b
  && a.sender_id === b.sender_id && (a.guest_id || null) === (b.guest_id || null)
  && sameDay(a.created_at, b.created_at)
  && Math.abs(new Date(b.created_at) - new Date(a.created_at)) < GROUP_GAP_MS;

// Every picture in a message's rich text. DOMParser builds an inert document:
// nothing in it loads or runs.
const inlineImages = (html) => {
  if (!html || html.indexOf('<img') === -1) return [];
  try {
    return [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img')]
      .map(n => n.getAttribute('src')).filter(Boolean);
  } catch { return []; }
};

// Loading rows shaped like a conversation, instead of a spinner on an empty pane.
const ThreadSkeleton = () => (
  <div className="space-y-3 py-2 animate-pulse" aria-hidden="true">
    {[['start', 52], ['start', 34], ['end', 44], ['start', 60], ['end', 28], ['end', 48]].map(([side, w], i) => (
      <div key={i} className={`flex ${side === 'end' ? 'justify-end' : 'justify-start'}`}>
        <div className="h-9 rounded-2xl" style={{ width: `${w}%`, backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }} />
      </div>
    ))}
  </div>
);

const TypingDots = ({ names }) => (
  <div className="flex items-center gap-1.5 px-1 h-5">
    <span className="flex gap-0.5">
      {[0, 1, 2].map(i => (
        <span key={i} className="w-1.5 h-1.5 rounded-full bsx-typing-dot" style={{ backgroundColor: 'var(--color-primary-500)', animationDelay: `${i * 0.16}s` }} />
      ))}
    </span>
    <span className="text-xs truncate" style={{ color: 'var(--color-primary-600)' }}>{names.slice(0, 2).join(', ')} typing…</span>
  </div>
);

// 260px was wider than the bubble it lives in once the viewport hits 320 — the
// image set the bubble's width and pushed the whole row off-screen. min() keeps
// the desktop size and lets the phone clamp it.
const MEDIA_MAX = 'min(260px, 58vw)';
const Attachment = ({ a, mine, onOpenImage }) => {
  if (a.kind === 'image') {
    return (
      <button type="button" onClick={() => onOpenImage?.(a.url, a.name)} className="block text-left" title="Open image" aria-label={`Open image ${a.name || ''}`}>
        <img src={a.url} alt={a.name} className="rounded-lg" style={{ maxWidth: MEDIA_MAX, maxHeight: 240, objectFit: 'cover', cursor: 'zoom-in' }} />
      </button>
    );
  }
  return (
    <a href={downloadUrl(a.url, a.name)} target="_blank" rel="noopener noreferrer" download={a.name}
      className="flex items-center gap-2 px-2.5 py-2 rounded-lg transition-opacity hover:opacity-90"
      style={{ backgroundColor: mine ? 'rgba(255,255,255,0.18)' : 'var(--color-bg-secondary)', border: mine ? 'none' : '1px solid var(--color-border)' }}>
      <FileText size={16} style={{ color: mine ? 'white' : 'var(--color-primary-600)' }} />
      <span className="text-xs truncate" style={{ maxWidth: 'min(170px, 40vw)', color: mine ? 'white' : 'var(--color-text)' }}>{a.name}</span>
      <Download size={13} style={{ color: mine ? 'rgba(255,255,255,0.8)' : 'var(--color-text-tertiary)' }} />
    </a>
  );
};

// The edit box, inside the bubble. Enter saves and Esc cancels on a real
// keyboard; on a phone Enter is the new-line key, so the buttons do it.
const EditBox = ({ m, onSave, onCancel }) => {
  const [text, setText] = useState(m.body || '');
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try { await onSave(m, text); } finally { setBusy(false); }
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
    else if (e.key === 'Enter' && !e.shiftKey && !isTouchKeyboard()) { e.preventDefault(); save(); }
  };
  return (
    <div style={{ minWidth: 'min(260px, 60vw)' }}>
      <textarea ref={ref} value={text} onChange={e => setText(e.target.value)} onKeyDown={onKey} rows={1}
        aria-label="Edit message"
        className="w-full rounded-lg px-2.5 py-1.5 focus:outline-none resize-none"
        style={{ backgroundColor: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', fontSize: 16, lineHeight: 1.35 }} />
      {m.body_html && (
        <p className="mt-1" style={{ fontSize: 11, opacity: 0.85 }}>Bold, lists and links are removed when a message is edited.</p>
      )}
      <div className="flex items-center justify-end gap-1.5 mt-1.5">
        <button type="button" onClick={onCancel} className="px-2.5 py-1 rounded-lg text-xs font-semibold"
          style={{ backgroundColor: 'rgba(255,255,255,0.2)', color: 'inherit' }}>Cancel</button>
        <button type="button" onClick={save} disabled={busy || !text.trim()} className="px-2.5 py-1 rounded-lg text-xs font-bold disabled:opacity-50"
          style={{ backgroundColor: 'var(--color-surface)', color: 'var(--color-primary-700)' }}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  );
};

// tick: 'sent' (one grey tick), 'some' (two grey: seen by part of a group),
// 'all' (two blue: seen by the other person / by everyone in the group).
const TICK_TITLE = { sent: 'Sent', some: 'Seen by some', all: 'Seen' };

const Bubble = memo(({ m, mine, meId, showName, tick, firstInBlock, lastInBlock, withAvatar, editing, settings = {}, nameOf,
  onEdit, onSaveEdit, onCancelEdit, onDelete, onHide, onReact, onReply, onJumpTo, onRetry, onDiscard, onOpenImage }) => {
  const [menu, setMenu] = useState(false);
  const [moreRx, setMoreRx] = useState(false);     // the full emoji list inside the menu
  // Which reaction chip is open, showing WHO reacted. One at a time.
  const [whoRx, setWhoRx] = useState(null);
  const mentioned = !mine && Array.isArray(m.mentions) && m.mentions.includes(meId);
  const isTemp = String(m.id).startsWith('temp-');
  const ageMin = (Date.now() - new Date(m.created_at).getTime()) / 60000;
  const within = (min) => !min || min <= 0 || ageMin <= min;   // 0/undefined = unlimited
  const canEdit   = mine && !m.deleted && !isTemp && settings.edit_enabled   && within(settings.edit_window_min);
  const canDelAll = mine && !m.deleted && !isTemp && settings.delete_enabled && within(settings.delete_everyone_window_min);
  const canHide   = !m.deleted && !isTemp;   // "delete for me" — any member, any message
  // What sits under the text: the time once per block, "edited", and my tick.
  const tickEl = !mine || m.deleted ? null
    : m.error ? <AlertCircle size={11} className="inline ml-1" />
    : m.pending ? <Clock size={11} className="inline ml-1" style={{ opacity: 0.8 }} />
    : tick === 'all' ? <CheckCheck size={13} className="inline ml-1" style={{ color: '#38bdf8' }} />
    : tick === 'some' ? <CheckCheck size={13} className="inline ml-1" style={{ color: 'rgba(255,255,255,0.6)' }} />
    : <Check size={13} className="inline ml-1" style={{ color: 'rgba(255,255,255,0.6)' }} />;
  const editedTxt = m.edited && !m.deleted ? 'edited' : '';
  const showMeta = lastInBlock || !!editedTxt || !!tickEl;
  const closeMenu = () => { setMenu(false); setMoreRx(false); };
  return (
    <div className={`flex ${mine ? 'justify-end' : 'justify-start'} gap-2 group`}>
      {/* In a group, the sender's picture sits beside the LAST bubble of their block. */}
      {withAvatar && (
        <div className="flex-shrink-0 self-end" style={{ width: 28 }}>
          {lastInBlock && <Avatar name={m.sender_name} size={28} />}
        </div>
      )}
      <div className={`max-w-[85%] sm:max-w-[80%] min-w-0 flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
        {/* Sender name takes the per-user font color (Chat Control → Font
            Colors) when set, falling back to the system primary. */}
        {showName && !mine && (
          <p className="text-xs font-semibold mb-0.5 px-1 flex items-center gap-1.5"
            style={{ color: m.is_guest ? '#0891b2' : (m.sender_font_color || 'var(--color-primary-600)') }}>
            {m.sender_name}
            {m.is_guest && (
              <span className="text-[11px] sm:text-[9px] font-bold px-1.5 py-0.5 rounded uppercase tracking-wide"
                style={{ backgroundColor: 'rgba(8,145,178,0.12)', color: '#0891b2' }}>Guest</span>
            )}
          </p>
        )}
        <div className="relative flex items-end gap-1">
          {/* ONE hover menu — react row + reply + edit/delete. (Replaces the
              separate react launcher that overlapped the menu.) */}
          {!m.deleted && !isTemp && !editing && (
            <div className={`relative self-center ${mine ? 'order-first' : 'order-last'}`}>
              {/* Reply / react / edit / delete lived behind :hover ONLY. A phone
                  has no hover, so on mobile this button never appeared and every
                  message action was unreachable — the single worst thing about
                  chat on a phone. Visible by default, hover-revealed from lg up
                  where the original quiet-until-hover look still applies. */}
              <button onClick={() => setMenu(v => !v)}
                className="opacity-70 lg:opacity-0 lg:group-hover:opacity-100 p-2 lg:p-1 rounded transition-opacity"
                style={{ color: 'var(--color-text-tertiary)' }} title="Message actions" aria-label="Message actions"><MoreVertical size={14} /></button>
              {menu && (
                <>
                  <div className="fixed inset-0 z-10" onClick={closeMenu} />
                  <div className={`absolute bottom-7 ${mine ? 'right-0' : 'left-0'} z-20 rounded-xl py-1.5 w-52`} style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-lg)' }}>
                    <div className="flex items-center justify-around px-2 pb-1.5 mb-1" style={{ borderBottom: '1px solid var(--color-border)' }}>
                      {QUICK.map(e => <button key={e} onClick={() => { closeMenu(); onReact(m.id, e); }} className="text-lg leading-none hover:scale-125 transition-transform">{e}</button>)}
                      <button onClick={() => setMoreRx(v => !v)} title="More emoji" aria-label="More emoji" aria-expanded={moreRx}
                        className="w-6 h-6 rounded-full flex items-center justify-center hover:bg-bg-secondary"
                        style={{ color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}><Plus size={13} /></button>
                    </div>
                    {moreRx && (
                      <div className="max-h-40 overflow-y-auto mb-1" style={{ borderBottom: '1px solid var(--color-border)' }}>
                        <EmojiGrid cols={6} onPick={(e) => { closeMenu(); onReact(m.id, e); }} />
                      </div>
                    )}
                    <button onClick={() => { setMenu(false); onReply(m); }} className="w-full flex items-center gap-2 px-3 py-2 lg:py-1.5 text-xs hover:bg-bg-secondary" style={{ color: 'var(--color-text)' }}><Reply size={13} /> Reply</button>
                    {canEdit   && <button onClick={() => { setMenu(false); onEdit(m); }} className="w-full flex items-center gap-2 px-3 py-2 lg:py-1.5 text-xs hover:bg-bg-secondary" style={{ color: 'var(--color-text)' }}><Pencil size={13} /> Edit</button>}
                    {canHide   && <button onClick={() => { setMenu(false); onHide(m); }} className="w-full flex items-center gap-2 px-3 py-2 lg:py-1.5 text-xs hover:bg-bg-secondary" style={{ color: 'var(--color-text)' }}><EyeOff size={13} /> Delete for me</button>}
                    {canDelAll && <button onClick={() => { setMenu(false); onDelete(m); }} className="w-full flex items-center gap-2 px-3 py-2 lg:py-1.5 text-xs hover:bg-error-50" style={{ color: 'var(--color-error-600)' }}><Trash2 size={13} /> Delete for everyone</button>}
                  </div>
                </>
              )}
            </div>
          )}

          <div className="relative">
            <div className="rounded-2xl px-3.5 py-2 break-words" title={fullTime(m.created_at)} style={{
              background: m.deleted ? 'transparent' : mine ? 'var(--gradient-sidebar)' : 'var(--color-surface)',
              color: m.deleted ? 'var(--color-text-tertiary)' : mine ? 'white' : 'var(--color-text)',
              border: m.deleted ? '1px dashed var(--color-border)' : mine ? 'none' : '1px solid var(--color-border)',
              borderBottomRightRadius: mine ? 4 : 16, borderBottomLeftRadius: mine ? 16 : 4,
              opacity: m.pending ? 0.6 : 1,
              boxShadow: m.deleted ? 'none' : mentioned ? '0 0 0 2px var(--color-primary-400)' : 'var(--shadow-xs, 0 1px 2px rgba(0,0,0,0.06))',
            }}>
              {/* Quoted message (WhatsApp-style) — click to jump to the original. */}
              {!m.deleted && m.reply_preview && (
                <button onClick={() => onJumpTo?.(m.reply_preview.id)}
                  className="block w-full text-left mb-1.5 rounded-lg pl-2 pr-2.5 py-1 transition-opacity hover:opacity-90"
                  style={{ borderLeft: `3px solid ${mine ? 'rgba(255,255,255,0.7)' : 'var(--color-primary-500)'}`,
                    backgroundColor: mine ? 'rgba(255,255,255,0.15)' : 'var(--color-bg-secondary)' }}>
                  <span className="block text-[11px] font-bold truncate" style={{ color: mine ? 'rgba(255,255,255,0.95)' : 'var(--color-primary-600)' }}>
                    {m.reply_preview.sender_id === meId ? 'You' : m.reply_preview.sender_name}
                  </span>
                  <span className="block text-xs truncate" style={{ maxWidth: 'min(240px, 55vw)', color: mine ? 'rgba(255,255,255,0.85)' : 'var(--color-text-secondary)', fontStyle: m.reply_preview.deleted ? 'italic' : 'normal' }}>
                    {m.reply_preview.deleted ? 'message deleted' : (m.reply_preview.body || 'Attachment')}
                  </span>
                </button>
              )}
              {m.deleted ? (
                <span className="text-sm italic">message deleted</span>
              ) : editing ? (
                <EditBox m={m} onSave={onSaveEdit} onCancel={onCancelEdit} />
              ) : (
                <>
                  {m.body_html
                    ? <div className="bsx-msg text-sm" dangerouslySetInnerHTML={{ __html: sanitizeChatHtml(m.body_html) }}
                        onClick={(e) => {
                          // A picture inside the text opens in the viewer, like an attached one.
                          if (e.target?.tagName === 'IMG') { e.preventDefault(); onOpenImage?.(e.target.getAttribute('src')); }
                        }} />
                    : m.body ? <span className="text-sm whitespace-pre-wrap">{m.body}</span> : null}
                  {m.attachments?.length > 0 && (
                    <div className="flex flex-col gap-1.5 mt-1.5">
                      {m.attachments.map((a, i) => <Attachment key={i} a={a} mine={mine} onOpenImage={onOpenImage} />)}
                    </div>
                  )}
                </>
              )}
              {showMeta && !editing && (
                <span className="block text-right mt-0.5" style={{ fontSize: 10, opacity: 0.75, color: mine && !m.deleted ? 'rgba(255,255,255,0.85)' : 'var(--color-text-tertiary)' }}>
                  {lastInBlock ? clockTime(m.created_at) : ''}{editedTxt ? `${lastInBlock ? ' · ' : ''}${editedTxt}` : ''}
                  {tickEl && <span title={m.error ? 'Not sent' : m.pending ? 'Sending' : TICK_TITLE[tick] || 'Sent'}>{tickEl}</span>}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* A message that did not go: say so, and offer the two things to do. */}
        {mine && m.error && (
          <div className="flex items-center gap-2 mt-1 text-xs" style={{ color: 'var(--color-error-600)' }}>
            <span className="truncate" style={{ maxWidth: 'min(220px, 50vw)' }}>{m.error_text || 'Not sent'}</span>
            <button type="button" onClick={() => onRetry?.(m.id)} className="flex items-center gap-1 font-bold underline"><RotateCcw size={11} /> Retry</button>
            <button type="button" onClick={() => onDiscard?.(m.id)} className="font-semibold underline" style={{ color: 'var(--color-text-tertiary)' }}>Remove</button>
          </div>
        )}

        {/* Reaction chips. A TAP OPENS THE LIST OF WHO REACTED -- the count alone
            never said who, and on a phone there is no hover to reveal it. The
            same panel carries the add/remove button, so tapping a chip can no
            longer toggle your own reaction by accident. */}
        {m.reactions?.length > 0 && (
          <div className={`flex flex-wrap gap-1 mt-1 ${mine ? 'justify-end' : ''}`}>
            {m.reactions.map(r => {
              const mineR = r.user_ids.includes(meId);
              const open = whoRx === r.emoji;
              const names = r.user_ids.map(id => (nameOf ? nameOf(id) : (id === meId ? 'You' : 'User')));
              return (
                <div key={r.emoji} className="relative">
                  <button onClick={() => setWhoRx(open ? null : r.emoji)}
                    title={`${names.join(', ')} reacted with ${r.emoji}`}
                    aria-label={`${r.emoji} ${r.user_ids.length}. Show who reacted`}
                    className="flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs transition-transform hover:scale-105"
                    style={{ backgroundColor: mineR ? 'var(--color-primary-100)' : 'var(--color-bg-secondary)', border: `1px solid ${mineR ? 'var(--color-primary-300)' : 'var(--color-border)'}` }}>
                    <span>{r.emoji}</span><span style={{ color: 'var(--color-text-secondary)', fontWeight: 600 }}>{r.user_ids.length}</span>
                  </button>
                  {open && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setWhoRx(null)} />
                      <div className={`absolute bottom-7 ${mine ? 'right-0' : 'left-0'} z-20 rounded-xl py-1.5 w-52`}
                        style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-lg)' }}>
                        <p className="px-3 pb-1.5 text-[11px] font-bold uppercase tracking-wide flex items-center gap-1.5"
                          style={{ borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-tertiary)' }}>
                          <span className="text-sm">{r.emoji}</span>
                          {r.user_ids.length} {r.user_ids.length === 1 ? 'reaction' : 'reactions'}
                        </p>
                        <div className="max-h-40 overflow-y-auto py-1">
                          {names.map((n, i) => (
                            <p key={`${r.user_ids[i]}-${i}`} className="px-3 py-1 text-xs truncate" style={{ color: 'var(--color-text)' }}>{n}</p>
                          ))}
                        </div>
                        <button onClick={() => { setWhoRx(null); onReact(m.id, r.emoji); }}
                          className="w-full text-left px-3 py-2 lg:py-1.5 text-xs font-semibold hover:bg-bg-secondary"
                          style={{ borderTop: '1px solid var(--color-border)', color: 'var(--color-primary-600)' }}>
                          {mineR ? `Remove my ${r.emoji}` : `React with ${r.emoji}`}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});

const MessageThread = ({ conversation, meId, onlineIds, onBack, banned, msgSettings = {}, onSent, onOpenSettings, onActivity }) => {
  const nameMap = useMemo(() => {
    const m = {};
    (conversation.members || []).forEach(c => { m[c.id] = c.id === meId ? 'You' : c.name; });
    return m;
  }, [conversation.members, meId]);
  const resolveName = useMemo(() => (id) => nameMap[id] || (id === meId ? 'You' : 'User'), [nameMap, meId]);
  // My REAL name (not the 'You' the resolver substitutes) — peers must see the
  // actual name in the typing indicator, not "You".
  const myName = useMemo(() => (conversation.members || []).find(c => c.id === meId)?.name || 'Someone', [conversation.members, meId]);

  const { messages, loading, loadingOlder, hasMore, typingNames, peerReadAt, peerReads, sendMessage, retryMessage, discardMessage, editMessage, deleteMessage, hideMessage, undoHide, addReaction, loadOlder, loadUntil, markRead, sendTyping } =
    useChat(conversation.id, { meId, resolveName, myName, onActivity });

  // Hard guarantee against cross-conversation bleed: only ever render messages
  // that belong to THIS conversation, no matter what's transiently in state.
  const visibleMessages = useMemo(
    () => messages.filter(m => !m.conversation_id || m.conversation_id === conversation.id),
    [messages, conversation.id],
  );

  const scrollRef = useRef(null);
  const nearBottomRef = useRef(true);
  const prevHeightRef = useRef(0);
  const prependingRef = useRef(false);
  const lastTailRef = useRef(null);            // { id, at } of the newest message drawn

  // Scrolled up reading older messages: a button to come back, counting what
  // arrived meanwhile. Before, a new message landed below the fold in silence.
  const [away, setAway] = useState(false);
  const [newCount, setNewCount] = useState(0);

  // A line of feedback above the message box (undo, "could not edit", ...).
  // NOT a toast: the chat panel sits on the highest layer there is, so a toast
  // is drawn underneath it and nobody sees it.
  const [notice, setNotice] = useState(null);  // { text, tone, actionLabel, onAction }
  const noticeTimer = useRef(null);
  const say = useCallback((n, ms = 5000) => {
    clearTimeout(noticeTimer.current);
    setNotice(n);
    if (n && ms) noticeTimer.current = setTimeout(() => setNotice(null), ms);
  }, []);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  const [replyTo, setReplyTo] = useState(null);
  useEffect(() => { setReplyTo(null); }, [conversation.id]);

  const [editingId, setEditingId] = useState(null);

  const flash = (el) => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('bsx-flash');
    setTimeout(() => el.classList.remove('bsx-flash'), 1300);
  };
  const findRow = (id) => scrollRef.current?.querySelector(`[data-mid="${id}"]`);
  // Click a quoted message → scroll to the original + flash it. When the
  // original is further back than what is loaded, load back to it first.
  const missedRef = useRef(new Set());         // originals already looked for and not found
  const jumpTo = useCallback(async (id) => {
    const el = findRow(id);
    if (el) { flash(el); return; }
    const missText = 'That message is too far back to show, or was deleted for you.';
    if (missedRef.current.has(id)) { say({ text: missText }); return; }   // do not load back again for it
    const wasNear = nearBottomRef.current;
    nearBottomRef.current = false;             // do not snap to the bottom while loading back
    prependingRef.current = false;
    const found = await loadUntil(id);
    if (!found) {
      missedRef.current.add(id);
      say({ text: missText });
      // Put the reader back where they were: at the newest message if that is
      // where they stood, otherwise with the "go to newest" button showing.
      requestAnimationFrame(() => {
        const box = scrollRef.current;
        if (!box) return;
        if (wasNear) { nearBottomRef.current = true; box.scrollTop = box.scrollHeight; setAway(false); setNewCount(0); }
        else setAway(true);
      });
      return;
    }
    setAway(true);
    requestAnimationFrame(() => requestAnimationFrame(() => { const row = findRow(id); if (row) flash(row); }));
  }, [loadUntil, say]);

  useEffect(() => { markRead(); }, [conversation.id, markRead]);

  // "New messages" line: where this person had read up to when the chat was
  // opened. Worked out ONCE, from the unread count the list gave, so it does not
  // move while they read.
  const initialUnread = useRef(conversation.unread || 0);
  const dividerDone = useRef(false);
  const [dividerId, setDividerId] = useState(null);
  useEffect(() => {
    if (dividerDone.current || !visibleMessages.length) return;
    dividerDone.current = true;
    const n = initialUnread.current;
    if (!n) return;
    const theirs = visibleMessages.filter(m => m.sender_id !== meId && !m.deleted);
    const first = theirs[Math.max(0, theirs.length - n)];
    if (first) setDividerId(first.id);
  }, [visibleMessages, meId]);
  // Open on the line when the unread part is taller than the screen.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const line = dividerId && el?.querySelector('[data-divider]');
    if (!line) return;
    const top = line.offsetTop - 8;
    if (top < el.scrollHeight - el.clientHeight) { el.scrollTop = top; nearBottomRef.current = false; setAway(true); }
  }, [dividerId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A NEWER message at the end (not older ones loaded above, not one removed).
    const tail = visibleMessages[visibleMessages.length - 1];
    const prevTail = lastTailRef.current;
    if (tail && tail.id !== prevTail?.id) {
      const newer = prevTail && new Date(tail.created_at) > new Date(prevTail.at);
      lastTailRef.current = { id: tail.id, at: tail.created_at };
      if (newer) {
        if (tail.sender_id === meId) nearBottomRef.current = true;        // my own message: always show it
        else if (!nearBottomRef.current) setNewCount(c => c + 1);
      }
    }
    if (prependingRef.current) { el.scrollTop = el.scrollHeight - prevHeightRef.current; prependingRef.current = false; prevHeightRef.current = 0; }
    else if (nearBottomRef.current) { el.scrollTop = el.scrollHeight; setAway(false); setNewCount(0); }
  }, [messages, typingNames]); // eslint-disable-line react-hooks/exhaustive-deps

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    nearBottomRef.current = near;
    setAway(!near);
    if (near) setNewCount(0);
    if (el.scrollTop < 40 && hasMore && !loadingOlder) { prevHeightRef.current = el.scrollHeight; prependingRef.current = true; loadOlder(); }
  };
  const toBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setAway(false); setNewCount(0);
  };

  // Edit happens INSIDE the bubble (it was a browser prompt box).
  const onEdit = useCallback((m) => { setEditingId(m.id); }, []);
  const onCancelEdit = useCallback(() => setEditingId(null), []);
  const onSaveEdit = useCallback(async (m, text) => {
    const next = (text || '').trim();
    if (!next || next === m.body) { setEditingId(null); return; }
    try { await editMessage(m.id, next); setEditingId(null); }
    catch (e) { say({ text: e?.response?.data?.error || 'Could not edit message', tone: 'error' }); }
  }, [editMessage, say]);
  const onDelete = useCallback(async (m) => {
    if (!window.confirm('Delete this message for everyone? This cannot be undone.')) return;
    try { await deleteMessage(m.id); } catch (e) { say({ text: e?.response?.data?.error || 'Could not delete message', tone: 'error' }); }
  }, [deleteMessage, say]);
  // Delete for me can be taken back for a few seconds.
  const onHide = useCallback((m) => {
    hideMessage(m.id);
    say({ text: 'Message deleted for you.', actionLabel: 'Undo', onAction: () => { undoHide(m.id); setNotice(null); } });
  }, [hideMessage, undoHide, say]);
  const onRetry = useCallback((id) => { retryMessage(id).catch(() => {}); }, [retryMessage]);

  // Up arrow in an empty message box = edit my last message (when it still can be).
  const editLast = useCallback(() => {
    if (!msgSettings.edit_enabled) return false;
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const m = visibleMessages[i];
      if (m.sender_id !== meId || m.deleted || String(m.id).startsWith('temp-')) continue;
      const ageMin = (Date.now() - new Date(m.created_at).getTime()) / 60000;
      const win = msgSettings.edit_window_min;
      if (win && win > 0 && ageMin > win) return false;
      setEditingId(m.id);
      requestAnimationFrame(() => findRow(m.id)?.scrollIntoView({ block: 'nearest' }));
      return true;
    }
    return false;
  }, [visibleMessages, meId, msgSettings.edit_enabled, msgSettings.edit_window_min]);

  // The message box clears the moment Send is pressed; a message that does not
  // go stays in the thread with Retry / Remove. After a successful send, nudge
  // the parent to refresh the conversation list so a brand-new DM (hidden until
  // it has a message) appears immediately.
  // A failure is thrown on to the message box: if this chat is no longer on
  // screen there is no bubble to show it, and the box puts the text back as a draft.
  const handleSend = useCallback(async (payload) => {
    await sendMessage(payload);
    onSent?.();
  }, [sendMessage, onSent]);

  // Every picture in the loaded part of the chat, for the viewer's next / previous.
  const images = useMemo(() => {
    const out = [];
    for (const m of visibleMessages) {
      if (m.deleted) continue;
      for (const src of inlineImages(m.body_html)) out.push({ url: src, name: '' });
      for (const a of (m.attachments || [])) if (a.kind === 'image') out.push({ url: a.url, name: a.name });
    }
    return out;
  }, [visibleMessages]);
  const imagesRef = useRef(images); imagesRef.current = images;
  const [viewer, setViewer] = useState(null);   // { list, index }
  const openImage = useCallback((url, name) => {
    if (!url) return;
    const list = imagesRef.current;
    const i = list.findIndex(x => x.url === url);
    setViewer(i >= 0 ? { list, index: i } : { list: [{ url, name: name || '' }], index: 0 });
  }, []);

  // Drop files anywhere on the conversation to attach them.
  const uploadRef = useRef(null);               // the message box puts its upload function here
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');

  const isBroadcast = conversation.type === 'broadcast';
  // The newest "read by recipients" timestamp. Two sources, take the latest:
  //  - conversation.read_at: persisted last_read_at from the list (covers
  //    history + when the thread was opened cold).
  //  - peerReadAt: a live broadcast the recipient fires the instant they read,
  //    so the blue double tick flips immediately (WhatsApp-style), no DB wait.
  const readThrough = useMemo(() => {
    const a = conversation.read_at ? new Date(conversation.read_at) : null;
    const b = peerReadAt ? new Date(peerReadAt) : null;
    return (a && b) ? (a > b ? a : b) : (a || b);
  }, [conversation.read_at, peerReadAt]);
  // Who has read up to when, per person: what the list said when the chat was
  // opened, overtaken by anything a person has read live since. Empty for a
  // server that does not send it yet, and then the old single time decides.
  const reads = useMemo(() => {
    const base = conversation.reads || {};
    const out = { ...base };
    for (const [uid, at] of Object.entries(peerReads || {})) {
      if (!out[uid] || at > out[uid]) out[uid] = at;
    }
    return out;
  }, [conversation.reads, peerReads]);
  const readerIds = useMemo(() => Object.keys(reads).filter(id => id !== meId), [reads, meId]);
  const tickFor = (m) => {
    const at = new Date(m.created_at);
    if (conversation.type === 'dm' || !readerIds.length) return (readThrough != null && at <= readThrough) ? 'all' : 'sent';
    let seen = 0;
    for (const id of readerIds) if (reads[id] && at <= new Date(reads[id])) seen++;
    return seen === 0 ? 'sent' : seen === readerIds.length ? 'all' : 'some';
  };
  const online = conversation.other && onlineIds?.has(conversation.other.id);
  // Last-seen timestamp for the DM partner — shown instead of a bare "Offline".
  const lastSeenMap = useLastSeen(conversation.type === 'dm' && conversation.other && !online ? [conversation.other.id] : []);
  const lastSeenStr = conversation.other ? formatLastSeen(lastSeenMap[conversation.other.id]) : null;
  const disabledReason = banned ? 'You are banned from chat'
    : isBroadcast ? 'Broadcast announcement — read only'
    : conversation.is_locked ? 'This room is locked by an admin'
    : conversation.is_muted ? 'You are muted in this conversation'
    : (conversation.type === 'group' && conversation.only_admins_post && conversation.my_role !== 'admin') ? 'Only admins can post in this group' : null;

  const subtitle = typingNames.length ? null
    : isBroadcast ? 'Announcement'
    : conversation.type === 'dm' ? (online ? 'Active now' : (lastSeenStr || 'Offline'))
    : `${(conversation.members || []).length} members`;

  const canDrop = !disabledReason;
  const onDragEnter = (e) => { if (!canDrop || !hasFiles(e)) return; e.preventDefault(); dragDepth.current += 1; setDragging(true); };
  const onDragOver  = (e) => { if (!canDrop || !hasFiles(e)) return; e.preventDefault(); };
  const onDragLeave = (e) => { if (!canDrop || !hasFiles(e)) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); };
  const onDrop = (e) => {
    if (!canDrop || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0; setDragging(false);
    const files = [...(e.dataTransfer.files || [])];
    if (files.length) uploadRef.current?.(files);
  };

  const withAvatars = conversation.type !== 'dm';

  return (
    <div className="relative flex flex-col h-full" onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      {dragging && (
        <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 pointer-events-none"
          style={{ backgroundColor: 'color-mix(in srgb, var(--color-primary-600) 14%, var(--color-surface))', border: '2px dashed var(--color-primary-500)' }}>
          <Paperclip size={28} style={{ color: 'var(--color-primary-600)' }} />
          <p className="text-sm font-bold" style={{ color: 'var(--color-primary-700)' }}>Drop files to attach</p>
        </div>
      )}
      <style>{`
        @keyframes bsxTyping{0%,80%,100%{transform:translateY(0);opacity:.4}40%{transform:translateY(-3px);opacity:1}}
        .bsx-typing-dot{animation:bsxTyping 1.1s infinite ease-in-out}
        .bsx-msg img{max-width:min(260px,58vw);max-height:240px;border-radius:8px;margin:3px 0;cursor:zoom-in}
        .bsx-msg a{color:inherit;text-decoration:underline}
        .bsx-msg ul{list-style:disc;padding-left:1.15rem;margin:2px 0}
        .bsx-msg ol{list-style:decimal;padding-left:1.15rem;margin:2px 0}
        .bsx-msg p{margin:2px 0}
        .bsx-msg .bsx-mention{background:var(--color-primary-100);color:var(--color-primary-700);border-radius:5px;padding:0 3px;font-weight:600}
        @keyframes bsxFlash{0%,100%{background:transparent}30%{background:var(--color-primary-100,#ede9fe)}}
        .bsx-flash{animation:bsxFlash 1.3s ease-in-out}
      `}</style>

      {/* Header */}
      <div className="flex items-center gap-3 px-3 py-2.5 flex-shrink-0" style={{ borderBottom: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
        <button onClick={onBack} className="p-1.5 rounded-lg transition-colors flex-shrink-0" style={{ color: 'var(--color-text-secondary)' }}
          onMouseEnter={e => e.currentTarget.style.backgroundColor = 'var(--color-bg-secondary)'} onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'} title="Back to conversations">
          <ArrowLeft size={18} />
        </button>
        <div className="relative flex-shrink-0">
          <Avatar name={conversation.title} group={conversation.type !== 'dm'} src={conversation.type === 'group' ? conversation.image_url : null} size={38} />
          {conversation.type === 'dm' && <span className="absolute -bottom-0.5 -right-0.5"><PresenceDot online={online} size={11} /></span>}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold truncate flex items-center gap-1.5" style={{ color: 'var(--color-text)' }}>
            {isBroadcast && <Megaphone size={13} style={{ color: 'var(--color-primary-600)' }} />}
            {conversation.title}{conversation.is_locked && <Lock size={13} style={{ color: 'var(--color-text-tertiary)' }} />}
            {isBroadcast && (
              <span className="text-[11px] sm:text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full flex-shrink-0"
                style={{ backgroundColor: 'var(--color-primary-100)', color: 'var(--color-primary-700)' }}>Official</span>
            )}
          </p>
          {typingNames.length ? <TypingDots names={typingNames} /> : <p className="text-xs truncate" style={{ color: 'var(--color-text-tertiary)' }}>{subtitle}</p>}
        </div>
        {conversation.type === 'group' && (
          <button onClick={() => onOpenSettings?.(conversation)} title="Group settings"
            className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 transition-colors"
            style={{ backgroundColor: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
            <Settings size={17} />
          </button>
        )}
      </div>

      {/* Official-communication banner — makes a broadcast unmistakable. */}
      {isBroadcast && (
        <div className="flex items-center gap-2 px-4 py-2 flex-shrink-0 text-xs font-semibold"
          style={{ backgroundColor: 'var(--color-primary-50, #eef2ff)', color: 'var(--color-primary-700)', borderBottom: '1px solid var(--color-primary-200, #c7d2fe)' }}>
          <Megaphone size={13} /> Official announcement from administration
        </div>
      )}

      {/* Messages */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="relative flex-1 overflow-y-auto px-3 py-3" style={{ backgroundColor: 'var(--color-bg)' }}>
        {loadingOlder && <div className="flex justify-center py-2"><div className="animate-spin rounded-full h-5 w-5 border-b-2 border-primary-600" /></div>}
        {loading && !visibleMessages.length ? (
          <ThreadSkeleton />
        ) : !visibleMessages.length ? (
          <div className="flex flex-col items-center justify-center h-full gap-2" style={{ color: 'var(--color-text-tertiary)' }}>
            <Avatar name={conversation.title} group={conversation.type !== 'dm'} size={56} />
            <p className="text-sm">{isBroadcast ? 'No announcement yet.' : 'Say hello 👋'}</p>
          </div>
        ) : visibleMessages.map((m, i) => {
          const prev = visibleMessages[i - 1];
          const next = visibleMessages[i + 1];
          const mine = m.sender_id === meId;
          const showDay = !prev || !sameDay(prev.created_at, m.created_at);
          const showLine = m.id === dividerId;
          // A day label or the "New messages" line starts a new block too.
          const first = showDay || showLine || !sameBlock(prev, m);
          const last = !next || next.id === dividerId || !sameBlock(m, next);
          const showName = withAvatars && first;
          return (
            <div key={m.id} data-mid={m.id} className={`rounded-2xl transition-colors ${i === 0 ? '' : first ? 'mt-2.5' : 'mt-0.5'}`}>
              {showDay && (
                <div className="flex justify-center my-3">
                  <span className="text-xs px-3 py-1 rounded-full" style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text-tertiary)' }}>{dayLabel(m.created_at)}</span>
                </div>
              )}
              {showLine && (
                <div data-divider className="flex items-center gap-2 my-2.5" role="separator" aria-label="New messages">
                  <span className="flex-1 h-px" style={{ backgroundColor: 'var(--color-primary-300, #a5b4fc)' }} />
                  <span className="text-[11px] font-bold uppercase tracking-wide" style={{ color: 'var(--color-primary-600)' }}>New messages</span>
                  <span className="flex-1 h-px" style={{ backgroundColor: 'var(--color-primary-300, #a5b4fc)' }} />
                </div>
              )}
              <Bubble m={m} mine={mine} meId={meId} showName={showName} settings={msgSettings} nameOf={resolveName}
                firstInBlock={first} lastInBlock={last} withAvatar={withAvatars && !mine}
                tick={mine && !m.pending && !m.deleted ? tickFor(m) : null}
                editing={editingId === m.id} onSaveEdit={onSaveEdit} onCancelEdit={onCancelEdit}
                onRetry={onRetry} onDiscard={discardMessage} onOpenImage={openImage}
                onEdit={onEdit} onDelete={onDelete} onHide={onHide} onReact={addReaction} onReply={setReplyTo} onJumpTo={jumpTo} />
            </div>
          );
        })}
      </div>

      {/* Back to the newest message, with a count of what arrived meanwhile. */}
      {away && visibleMessages.length > 0 && (
        <button type="button" onClick={toBottom}
          className="absolute right-3 bottom-3 z-10 flex items-center gap-1.5 rounded-full text-xs font-bold shadow-lg"
          style={{
            padding: newCount ? '8px 12px' : '8px',
            backgroundColor: newCount ? 'var(--color-primary-600)' : 'var(--color-surface)',
            color: newCount ? '#fff' : 'var(--color-text-secondary)',
            border: `1px solid ${newCount ? 'var(--color-primary-600)' : 'var(--color-border)'}`,
          }}
          aria-label={newCount ? `${newCount} new ${newCount === 1 ? 'message' : 'messages'}, go to the newest` : 'Go to the newest message'}
          title="Go to the newest message">
          {newCount > 0 && <span>{newCount > 99 ? '99+' : newCount} new {newCount === 1 ? 'message' : 'messages'}</span>}
          <ArrowDown size={15} />
        </button>
      )}
      </div>

      {notice && (
        <div className="flex items-center gap-2 px-3 py-2 flex-shrink-0 text-xs" role="status"
          style={{
            borderTop: '1px solid var(--color-border)',
            backgroundColor: notice.tone === 'error' ? 'color-mix(in srgb, var(--color-error-600) 10%, var(--color-surface))' : 'var(--color-bg-secondary)',
            color: notice.tone === 'error' ? 'var(--color-error-600)' : 'var(--color-text)',
          }}>
          <span className="flex-1 min-w-0">{notice.text}</span>
          {notice.actionLabel && (
            <button type="button" onClick={notice.onAction} className="font-bold underline flex-shrink-0" style={{ color: 'var(--color-primary-600)' }}>{notice.actionLabel}</button>
          )}
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="p-1 rounded flex-shrink-0" style={{ color: 'var(--color-text-tertiary)' }}><X size={13} /></button>
        </div>
      )}

      <Composer key={conversation.id} onSend={handleSend} onTyping={sendTyping} disabled={!!disabledReason} disabledReason={disabledReason} meId={meId} members={conversation.members} allowAll={conversation.type === 'group'}
        replyTo={replyTo} onClearReply={() => setReplyTo(null)}
        conversationId={conversation.id} uploadRef={uploadRef} onEditLast={editLast} onProblem={(text) => say({ text, tone: 'error' })} />

      {viewer && (
        <ImageViewer images={viewer.list} index={viewer.index}
          onIndex={(i) => setViewer(v => (v ? { ...v, index: i } : v))} onClose={() => setViewer(null)} />
      )}
    </div>
  );
};

export default MessageThread;
