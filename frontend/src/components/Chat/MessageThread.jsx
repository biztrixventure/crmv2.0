import { memo, useMemo, useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { downloadUrl } from '../../utils/attachmentUrl';
import { ArrowLeft, Lock, MoreVertical, Pencil, Trash2, Check, CheckCheck, AlertCircle, Megaphone, FileText, Download, Settings, Reply, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { useChat } from '../../hooks/useChat';
import { useLastSeen } from '../../hooks/useLastSeen';
import { formatLastSeen } from '../../utils/lastSeen';
import { sanitizeChatHtml } from '../../utils/chatHtml';
import Avatar from './Avatar';
import PresenceDot from './PresenceDot';
import Composer from './Composer';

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
const Attachment = ({ a, mine }) => {
  if (a.kind === 'image') {
    return (
      <a href={a.url} target="_blank" rel="noopener noreferrer" className="block">
        <img src={a.url} alt={a.name} className="rounded-lg" style={{ maxWidth: MEDIA_MAX, maxHeight: 240, objectFit: 'cover' }} />
      </a>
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

const Bubble = memo(({ m, mine, meId, showName, read, settings = {}, nameOf, onEdit, onDelete, onHide, onReact, onReply, onJumpTo }) => {
  const [menu, setMenu] = useState(false);
  // Which reaction chip is open, showing WHO reacted. One at a time.
  const [whoRx, setWhoRx] = useState(null);
  const mentioned = !mine && Array.isArray(m.mentions) && m.mentions.includes(meId);
  const isTemp = String(m.id).startsWith('temp-');
  const ageMin = (Date.now() - new Date(m.created_at).getTime()) / 60000;
  const within = (min) => !min || min <= 0 || ageMin <= min;   // 0/undefined = unlimited
  const canEdit   = mine && !m.deleted && !isTemp && settings.edit_enabled   && within(settings.edit_window_min);
  const canDelAll = mine && !m.deleted && !isTemp && settings.delete_enabled && within(settings.delete_everyone_window_min);
  const canHide   = !m.deleted && !isTemp;   // "delete for me" — any member, any message
  return (
    <div className={`flex ${mine ? 'justify-end' : 'justify-start'} group`}>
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
          {!m.deleted && (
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
                  <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
                  <div className={`absolute bottom-7 ${mine ? 'right-0' : 'left-0'} z-20 rounded-xl py-1.5 w-44`} style={{ backgroundColor: 'var(--color-surface)', border: '1px solid var(--color-border)', boxShadow: 'var(--shadow-lg)' }}>
                    {!isTemp && (
                      <div className="flex items-center justify-around px-2 pb-1.5 mb-1" style={{ borderBottom: '1px solid var(--color-border)' }}>
                        {QUICK.map(e => <button key={e} onClick={() => { setMenu(false); onReact(m.id, e); }} className="text-lg leading-none hover:scale-125 transition-transform">{e}</button>)}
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
            <div className="rounded-2xl px-3.5 py-2 break-words" style={{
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
              ) : (
                <>
                  {m.body_html
                    ? <div className="bsx-msg text-sm" dangerouslySetInnerHTML={{ __html: sanitizeChatHtml(m.body_html) }} />
                    : m.body ? <span className="text-sm whitespace-pre-wrap">{m.body}</span> : null}
                  {m.attachments?.length > 0 && (
                    <div className="flex flex-col gap-1.5 mt-1.5">
                      {m.attachments.map((a, i) => <Attachment key={i} a={a} mine={mine} />)}
                    </div>
                  )}
                </>
              )}
              <span className="block text-right mt-0.5" style={{ fontSize: 10, opacity: 0.75, color: mine && !m.deleted ? 'rgba(255,255,255,0.85)' : 'var(--color-text-tertiary)' }}>
                {clockTime(m.created_at)}{m.edited && !m.deleted ? ' · edited' : ''}
                {mine && m.error ? <AlertCircle size={11} className="inline ml-1" />
                  : mine && !m.pending && !m.deleted
                    ? (read
                        ? <CheckCheck size={13} className="inline ml-1" style={{ color: '#38bdf8' }} />                  /* read — WhatsApp-blue double tick */
                        : <CheckCheck size={13} className="inline ml-1" style={{ color: 'rgba(255,255,255,0.6)' }} />)    /* delivered — grey double tick */
                    : null}
              </span>
            </div>
          </div>
        </div>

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

const MessageThread = ({ conversation, meId, onlineIds, onBack, banned, msgSettings = {}, onSent, onOpenSettings }) => {
  const nameMap = useMemo(() => {
    const m = {};
    (conversation.members || []).forEach(c => { m[c.id] = c.id === meId ? 'You' : c.name; });
    return m;
  }, [conversation.members, meId]);
  const resolveName = useMemo(() => (id) => nameMap[id] || (id === meId ? 'You' : 'User'), [nameMap, meId]);
  // My REAL name (not the 'You' the resolver substitutes) — peers must see the
  // actual name in the typing indicator, not "You".
  const myName = useMemo(() => (conversation.members || []).find(c => c.id === meId)?.name || 'Someone', [conversation.members, meId]);

  const { messages, loading, loadingOlder, hasMore, typingNames, peerReadAt, sendMessage, editMessage, deleteMessage, hideMessage, addReaction, loadOlder, markRead, sendTyping } =
    useChat(conversation.id, { meId, resolveName, myName });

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

  const [replyTo, setReplyTo] = useState(null);
  useEffect(() => { setReplyTo(null); }, [conversation.id]);
  // Click a quoted message → scroll to the original + flash it.
  const jumpTo = useCallback((id) => {
    const el = scrollRef.current?.querySelector(`[data-mid="${id}"]`);
    if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('bsx-flash'); setTimeout(() => el.classList.remove('bsx-flash'), 1300); }
  }, []);

  useEffect(() => { markRead(); }, [conversation.id, markRead]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prependingRef.current) { el.scrollTop = el.scrollHeight - prevHeightRef.current; prependingRef.current = false; prevHeightRef.current = 0; }
    else if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, typingNames]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 40 && hasMore && !loadingOlder) { prevHeightRef.current = el.scrollHeight; prependingRef.current = true; loadOlder(); }
  };

  const onEdit = useCallback(async (m) => {
    const next = window.prompt('Edit message', m.body);
    if (next != null && next.trim() && next.trim() !== m.body) {
      try { await editMessage(m.id, next); } catch (e) { toast.error(e?.response?.data?.error || 'Could not edit message'); }
    }
  }, [editMessage]);
  const onDelete = useCallback(async (m) => {
    if (!window.confirm('Delete this message for everyone? This cannot be undone.')) return;
    try { await deleteMessage(m.id); } catch (e) { toast.error(e?.response?.data?.error || 'Could not delete message'); }
  }, [deleteMessage]);
  const onHide = useCallback((m) => { hideMessage(m.id); }, [hideMessage]);

  // After a successful send, nudge the parent to refresh the conversation list so
  // a brand-new DM (hidden until it has a message) appears immediately.
  const handleSend = useCallback(async (text) => {
    await sendMessage(text);
    onSent?.();
  }, [sendMessage, onSent]);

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

  return (
    <div className="flex flex-col h-full">
      <style>{`
        @keyframes bsxTyping{0%,80%,100%{transform:translateY(0);opacity:.4}40%{transform:translateY(-3px);opacity:1}}
        .bsx-typing-dot{animation:bsxTyping 1.1s infinite ease-in-out}
        .bsx-msg img{max-width:min(260px,58vw);max-height:240px;border-radius:8px;margin:3px 0}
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
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-3 py-3 space-y-1" style={{ backgroundColor: 'var(--color-bg)' }}>
        {loadingOlder && <div className="flex justify-center py-2"><div className="animate-spin rounded-full h-5 w-5 border-b-2 border-primary-600" /></div>}
        {loading && !visibleMessages.length ? (
          <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-7 w-7 border-b-2 border-primary-600" /></div>
        ) : !visibleMessages.length ? (
          <div className="flex flex-col items-center justify-center h-full gap-2" style={{ color: 'var(--color-text-tertiary)' }}>
            <Avatar name={conversation.title} group={conversation.type !== 'dm'} size={56} />
            <p className="text-sm">{isBroadcast ? 'No announcement yet.' : 'Say hello 👋'}</p>
          </div>
        ) : visibleMessages.map((m, i) => {
          const prev = visibleMessages[i - 1];
          const showDay = !prev || !sameDay(prev.created_at, m.created_at);
          const showName = conversation.type !== 'dm' && (!prev || prev.sender_id !== m.sender_id);
          return (
            <div key={m.id} data-mid={m.id} className="rounded-2xl transition-colors">
              {showDay && (
                <div className="flex justify-center my-3">
                  <span className="text-xs px-3 py-1 rounded-full" style={{ backgroundColor: 'var(--color-bg-secondary)', color: 'var(--color-text-tertiary)' }}>{dayLabel(m.created_at)}</span>
                </div>
              )}
              <Bubble m={m} mine={m.sender_id === meId} meId={meId} showName={showName} settings={msgSettings} nameOf={resolveName}
                read={m.sender_id === meId && !m.pending && !m.deleted && readThrough != null && new Date(m.created_at) <= readThrough}
                onEdit={onEdit} onDelete={onDelete} onHide={onHide} onReact={addReaction} onReply={setReplyTo} onJumpTo={jumpTo} />
            </div>
          );
        })}
      </div>

      <Composer key={conversation.id} onSend={handleSend} onTyping={sendTyping} disabled={!!disabledReason} disabledReason={disabledReason} meId={meId} members={conversation.members} allowAll={conversation.type === 'group'}
        replyTo={replyTo} onClearReply={() => setReplyTo(null)} />
    </div>
  );
};

export default MessageThread;
