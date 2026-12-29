import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { X, AlertTriangle, MessagesSquare } from 'lucide-react';
import { toast } from 'sonner';
import client from '../../api/client';
import { usePresence } from '../../hooks/usePresence';
import { useChatPush } from '../../hooks/useChatPush';
import { setDraftOwner } from '../../utils/chatDrafts';
import ConversationList from './ConversationList';
import MessageThread from './MessageThread';
import NewChatPicker from './NewChatPicker';
import InvitesBanner from './InvitesBanner';
import GroupSettingsModal from './GroupSettingsModal';

// Full chat window: dim backdrop + opaque docked panel. On large screens it's a
// two-pane layout (conversation list always visible alongside the open thread,
// so going back is one click); on mobile it's single-pane with a back button.
//
// MOBILE BACK. The panel is an overlay, not a route, so on a phone it had no
// relationship to the back gesture at all: an edge swipe with a thread open went
// straight past both the thread and the panel, and in an installed PWA (no
// browser chrome) that swipe is the ONLY back control there is — it fell through
// to the iOS system gesture and dismissed the app. useHistoryTab documents that
// exact failure for shell tabs; the fix here is the same shape, and deliberately
// goes through react-router's navigate() rather than a raw pushState, because
// the router keeps its own idx/key bookkeeping in window.history.state and
// stamping over that by hand desynchronises it.
//
// Two entries, so back unwinds in the order the user built it:
//   ?chat=1            panel open, conversation list
//   ?chat=<convId>     a thread open
// Back from a thread returns to the list; back from the list closes the panel;
// only then does back leave the app. The `chat` param is additive — useHistoryTab
// reads only `t` and rebuilds the query from the live search string, so the two
// never clobber each other.
const ChatPanel = ({ open, onClose, meId, banned, focusConversationId = null, onFocusConsumed, onUnreadTotal }) => {
  // Drafts belong to one person; another sign-in on this browser starts empty.
  setDraftOwner(meId);
  const [conversations, setConversations] = useState([]);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState('list');   // 'list' | 'new'
  const [active, setActive] = useState(null);
  const [invites, setInvites] = useState([]);
  const [inviteBusy, setInviteBusy] = useState(null);
  const [settingsConv, setSettingsConv] = useState(null);   // group settings modal
  const [msgSettings, setMsgSettings] = useState({ edit_enabled: true, delete_enabled: true, edit_window_min: 15, delete_everyone_window_min: 60 });
  const pollRef = useRef(null);
  const onlineIds = usePresence(open);

  // ── back-gesture wiring (see the header comment) ──────────────────────────
  const navigate  = useNavigate();
  const location  = useLocation();
  const chatParam = new URLSearchParams(location.search).get('chat');
  const pushedRef = useRef(0);          // how many entries WE put on the stack
  const skipMirrorRef = useRef(false);  // a URL-driven change is being applied
  const armedRef  = useRef(false);      // our param is on the URL — pops are real
  const activeRef  = useRef(active);   activeRef.current  = active;
  const onCloseRef = useRef(onClose);  onCloseRef.current = onClose;

  // 1) URL → state. Declared FIRST on purpose: on a back gesture both this and
  //    the mirror below run in the same commit, and the mirror would otherwise
  //    push the thread straight back on — making the swipe look like a no-op.
  //
  //    armedRef is what makes "no chat param" mean "the user went back" instead
  //    of "we haven't written one yet". On the commit where `open` first flips
  //    true the param is still absent, and without the latch this effect read
  //    that as a pop and closed the panel the instant it opened.
  //
  //    It does NOT need to guard against `active` changing under it: the deps
  //    are [chatParam, open], so opening a thread doesn't re-run this at all.
  useEffect(() => {
    if (!open || !armedRef.current) return;
    if (chatParam == null) {                       // popped past the panel
      skipMirrorRef.current = true;
      armedRef.current = false;
      pushedRef.current = 0;
      onCloseRef.current?.();
    } else if (chatParam === '1' && activeRef.current) {   // popped back to the list
      skipMirrorRef.current = true;
      pushedRef.current = Math.max(0, pushedRef.current - 1);
      setActive(null);
    }
  }, [chatParam, open]);

  // 2) state → URL. Pushes going deeper (closed → list → thread) so each level
  //    has its own entry; swapping between threads on the two-pane desktop
  //    layout replaces instead, or every click would pile up an entry.
  useEffect(() => {
    if (!open) { pushedRef.current = 0; armedRef.current = false; return; }
    if (skipMirrorRef.current) { skipMirrorRef.current = false; return; }
    const want = active ? String(active.id) : '1';
    if (chatParam === want) { armedRef.current = true; return; }
    const deeper = chatParam == null || chatParam === '1';
    const sp = new URLSearchParams(window.location.search);
    sp.set('chat', want);
    if (deeper) pushedRef.current += 1;
    armedRef.current = true;
    navigate({ search: `?${sp.toString()}` }, { replace: !deeper, state: location.state });
  }, [open, active, chatParam, navigate, location.state]);

  // Closing from the X / backdrop unwinds our own entries rather than leaving
  // them in the forward stack, where a stray back would re-open the panel. With
  // nothing pushed (a reload that already carried ?chat=…) strip the param
  // instead, so a later back doesn't land on a URL that reopens chat.
  const closePanel = useCallback(() => {
    if (pushedRef.current > 0) { navigate(-pushedRef.current); return; }   // effect 1 then closes
    const sp = new URLSearchParams(window.location.search);
    if (sp.has('chat')) {
      sp.delete('chat');
      const s = sp.toString();
      navigate({ search: s ? `?${s}` : '' }, { replace: true, state: location.state });
    }
    armedRef.current = false;
    onClose?.();
  }, [navigate, onClose, location.state]);

  // The thread's back arrow is a real history pop, so the on-screen control and
  // the edge swipe do exactly the same thing.
  const backToList = useCallback(() => {
    if (pushedRef.current > 1) navigate(-1);
    else setActive(null);
  }, [navigate]);

  // `active` outlives a close of the panel, and the thread is rebuilt when the
  // panel opens again. The unread count it was opened with has been read by
  // then, so it must not draw a "New messages" line a second time.
  useEffect(() => {
    if (!open) setActive(a => (a && a.unread ? { ...a, unread: 0 } : a));
  }, [open]);

  // Edit/delete controls (superadmin-configured) — fetched once per open.
  useEffect(() => { if (open) client.get('chat/settings').then(r => setMsgSettings(r.data)).catch(() => {}); }, [open]);

  const listedRef = useRef(false);        // the list has been read since the panel opened
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await client.get('chat/conversations'); const list = r.data.conversations || [];
      // The chat on screen is being read as it arrives: its count is 0 here
      // whatever the server counted a moment ago.
      const openId = activeRef.current?.id;
      listedRef.current = true;
      setConversations(openId ? list.map(c => (c.id === openId ? { ...c, unread: 0 } : c)) : list);
      // Keep the OPEN thread's read receipt fresh without resetting it — merge
      // only the read times (id stays the same, so useChat doesn't reload).
      setActive(a => {
        if (!a) return a;
        const fresh = list.find(c => c.id === a.id);
        return fresh ? { ...a, read_at: fresh.read_at, reads: fresh.reads } : a;
      });
      return list;
    }
    catch { return null; }
    finally { setLoading(false); }
  }, []);

  // A message in the OPEN chat (sent or received) moves its row to the top and
  // updates its preview with no request at all.
  const onActivity = useCallback((msg) => {
    if (!msg?.conversation_id) return;
    setConversations(prev => {
      const i = prev.findIndex(c => c.id === msg.conversation_id);
      if (i < 0) return prev;
      const row = {
        ...prev[i],
        last_message_at: msg.created_at,
        last_message: { body: msg.deleted ? null : (msg.body || null), created_at: msg.created_at, sender_id: msg.sender_id, deleted: !!msg.deleted },
        unread: 0,
      };
      return [row, ...prev.slice(0, i), ...prev.slice(i + 1)];
    });
  }, []);

  // A message in ANY chat: the server already pushed it and the service worker
  // already told this tab, so the list refreshes then instead of up to 45
  // seconds later. No polling added; without push permission the poll remains.
  const skipOpenChat = useCallback((convId) => !!convId && String(convId) === String(activeRef.current?.id), []);
  useChatPush(load, open, { minGapMs: 5_000, skip: skipOpenChat });

  // The header badge follows the list while the panel is open (it had its own
  // 60-second poll, so it kept showing a count the person had already read).
  // Only after the list has really been read: before that `conversations` is
  // empty or left over from the last time the panel was open, and reporting it
  // would blank the badge.
  const unreadTotal = conversations.reduce((n, c) => n + (c.unread || 0), 0);
  useEffect(() => {
    if (!open) { listedRef.current = false; return; }
    if (!listedRef.current) return;
    onUnreadTotal?.(unreadTotal);
  }, [open, conversations, unreadTotal]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadInvites = useCallback(async () => {
    try { const r = await client.get('chat/invites'); setInvites(r.data.invites || []); }
    catch { /* non-critical */ }
  }, []);

  const acceptInvite = useCallback(async (inv) => {
    setInviteBusy(inv.id);
    try {
      const r = await client.post(`chat/invites/${inv.id}/accept`);
      setInvites(prev => prev.filter(i => i.id !== inv.id));
      const list = await load();
      const conv = list?.find(c => c.id === inv.conversation_id);
      setActive(conv || (r.data.conversation ? { ...r.data.conversation, my_role: 'member' } : null));
      setView('list');
    } catch (e) { toast.error(e.response?.data?.error || 'Could not accept invite'); }
    finally { setInviteBusy(null); }
  }, [load]);

  const declineInvite = useCallback(async (inv) => {
    setInviteBusy(inv.id);
    try { await client.post(`chat/invites/${inv.id}/decline`); setInvites(prev => prev.filter(i => i.id !== inv.id)); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not decline invite'); }
    finally { setInviteBusy(null); }
  }, []);

  // Refresh the LIST on a slow cadence while open. Intentionally does NOT touch
  // the open `active` conversation — that kept re-rendering the thread and made
  // messages flicker. Lock/mute changes apply on next open.
  useEffect(() => {
    if (!open) { clearInterval(pollRef.current); return; }
    const refresh = () => { load(); loadInvites(); };
    refresh();
    // Slow fallback (messages arrive live over realtime); skip hidden tabs and
    // refresh on return so a backgrounded chat costs nothing.
    pollRef.current = setInterval(() => { if (!document.hidden) refresh(); }, 45_000);
    const onVis = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(pollRef.current); document.removeEventListener('visibilitychange', onVis); };
  }, [open, load, loadInvites]);

  const openConversation = (c) => {
    setConversations(prev => prev.map(x => x.id === c.id ? { ...x, unread: 0 } : x));
    setView('list');
    setActive(c);
  };

  // Deep-link from a chat notification → open that conversation ONCE, then clear
  // the focus. Critical: without consuming it, every later `conversations` update
  // (the 45s poll, or the unread-reset that openConversation itself triggers)
  // re-ran this and yanked the user back to the focused chat — so opening ANY
  // other conversation snapped straight back and looked like "the other chat
  // won't open". Clearing focus after the first open fixes that; a fresh
  // notification click sets a new focus and re-opens as expected.
  useEffect(() => {
    if (!open || !focusConversationId) return;
    const c = conversations.find(x => String(x.id) === String(focusConversationId));
    if (c) { openConversation(c); onFocusConsumed?.(); }
  }, [open, focusConversationId, conversations]); // eslint-disable-line react-hooks/exhaustive-deps
  const onNewGroup = () => { setActive(null); setView('new'); };

  // Open the conversation straight from the picker's response. A new DM has no
  // messages yet, so it's intentionally absent from the list (it appears once a
  // message is sent) — we build the active thread from the picker selection so it
  // still opens with the right title/members. The background load() refreshes the
  // list for existing/group conversations.
  const onCreated = (conv, otherUser, groupMembers) => {
    const meCard = { id: meId, name: 'You' };
    const active = conv.type === 'group'
      ? {
          id: conv.id, type: 'group', title: conv.title || 'Group', is_locked: conv.is_locked, my_role: 'admin',
          description: conv.description || null, image_url: conv.image_url || null, only_admins_post: !!conv.only_admins_post,
          members: [meCard, ...(groupMembers || []).map(s => ({ id: s.id, name: s.name }))], other: null,
        }
      : {
          id: conv.id, type: 'dm', title: otherUser?.name || 'Direct message', is_locked: conv.is_locked,
          members: otherUser ? [meCard, { id: otherUser.id, name: otherUser.name }] : [meCard],
          other: otherUser ? { id: otherUser.id, name: otherUser.name } : null,
        };
    setActive(active);
    setView('list');
    load();
  };

  // Start (or reopen) a DM straight from the conversation-list search — no
  // separate "New" screen. The DM appears in the list once a message is sent.
  const startDM = async (user) => {
    try {
      const r = await client.post('chat/conversations', { type: 'dm', member_ids: [user.id] });
      onCreated(r.data.conversation, user);
    } catch (e) { toast.error(e.response?.data?.error || 'Could not start chat'); }
  };

  if (!open) return null;

  // Portal to <body> so the panel escapes the header's stacking context
  // (AdminHeader's backdrop-filter would otherwise trap it behind the page).
  return createPortal(
    <>
      {/* Dim backdrop on all sizes (fixes the see-through look) */}
      <div className="fixed inset-0 z-[2147483646]" style={{ backgroundColor: 'rgba(15,23,42,0.55)', backdropFilter: 'blur(2px)' }} onClick={closePanel} />

      {/* max-w-full so the lg width can never exceed a narrow viewport, and
          safe-area padding so the title bar clears an iPhone notch and the
          composer clears the home indicator when installed as a PWA. */}
      <aside className="fixed top-0 right-0 z-[2147483647] h-full flex flex-col w-full max-w-full lg:w-[920px] animate-slide-in-right"
        style={{
          backgroundColor: 'var(--color-surface)', borderLeft: '1px solid var(--color-border)', boxShadow: 'var(--shadow-xl)',
          paddingTop: 'env(safe-area-inset-top, 0px)', paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}>
        {/* Title bar */}
        <div className="flex items-center justify-between px-3 sm:px-4 h-14 flex-shrink-0" style={{ background: 'var(--gradient-sidebar)' }}>
          <span className="flex items-center gap-2 font-bold text-white truncate" style={{ fontFamily: 'var(--font-display)' }}><MessagesSquare size={18} className="flex-shrink-0" /> Chat</span>
          {/* No explicit size: global.css's `pointer: coarse` block already
              floors an icon-only button to 44x44 on touch. */}
          <button onClick={closePanel} aria-label="Close chat"
            className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30 flex-shrink-0"><X size={18} className="text-white" /></button>
        </div>

        {banned && (
          <div className="flex items-center gap-2 px-4 py-2.5 flex-shrink-0"
            style={{ backgroundColor: 'color-mix(in srgb, var(--color-error-600) 12%, transparent)', borderBottom: '1px solid var(--color-border)' }}>
            <AlertTriangle size={15} className="flex-shrink-0" style={{ color: 'var(--color-error-600)' }} />
            <span className="text-xs" style={{ color: 'var(--color-error-600)' }}>You are banned from chat. You can read but not send messages.</span>
          </div>
        )}

        <div className="flex flex-1 min-h-0">
          {/* LEFT — list / new chat (hidden on mobile once a thread is open) */}
          <div className={`flex-col w-full lg:w-[330px] lg:flex-shrink-0 ${active ? 'hidden lg:flex' : 'flex'}`}
            style={{ borderRight: '1px solid var(--color-border)', backgroundColor: 'var(--color-surface)' }}>
            {view === 'new'
              ? <NewChatPicker onClose={() => setView('list')} onCreated={onCreated} groupOnly />
              : <>
                  <InvitesBanner invites={invites} onAccept={acceptInvite} onDecline={declineInvite} busyId={inviteBusy} />
                  <ConversationList conversations={conversations} onlineIds={onlineIds} meId={meId}
                    activeId={active?.id} onSelect={openConversation} onStartDM={startDM} onNewGroup={onNewGroup} loading={loading} />
                </>}
          </div>

          {/* RIGHT — open thread (or empty state on large screens) */}
          <div className={`flex-1 min-w-0 flex-col ${active ? 'flex' : 'hidden lg:flex'}`} style={{ backgroundColor: 'var(--color-bg)' }}>
            {active
              ? <MessageThread key={active.id} conversation={active} meId={meId} onlineIds={onlineIds} banned={banned} msgSettings={msgSettings} onBack={backToList} onSent={load} onOpenSettings={setSettingsConv} onActivity={onActivity} />
              : (
                <div className="flex flex-col items-center justify-center h-full gap-3 px-8 text-center">
                  <div className="w-16 h-16 rounded-2xl flex items-center justify-center" style={{ background: 'var(--gradient-sidebar)', opacity: 0.9 }}>
                    <MessagesSquare size={28} className="text-white" />
                  </div>
                  <p className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>Select a conversation</p>
                  <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Pick a chat on the left, or start a new one to message anyone across the company.</p>
                </div>
              )}
          </div>
        </div>
      </aside>

      {settingsConv && (
        <GroupSettingsModal
          conversation={settingsConv}
          meId={meId}
          onClose={() => setSettingsConv(null)}
          onUpdated={(fields) => {
            setActive(a => (a && a.id === settingsConv.id ? { ...a, ...fields } : a));
            setSettingsConv(s => (s ? { ...s, ...fields } : s));
            load();
          }}
          onLeft={() => { const id = settingsConv.id; setSettingsConv(null); setActive(a => (a?.id === id ? null : a)); load(); }}
          onDeleted={() => { const id = settingsConv.id; setSettingsConv(null); setActive(a => (a?.id === id ? null : a)); load(); }}
        />
      )}
    </>,
    document.body,
  );
};

export default ChatPanel;
