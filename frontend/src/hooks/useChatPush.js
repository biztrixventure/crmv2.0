// ============================================================================
// useChatPush — "a chat message just arrived", heard from the push that
// already came.
//
// A chat message writes no bell notification, so the realtime channel the bell
// uses says nothing about chat. But the SERVER already sends a web push for
// every message, and the service worker already forwards each push to every
// open tab (PUSH_RECEIVED, public/sw.js). Listening for that costs nothing: no
// polling, no extra channel, no database work.
//
// It only helps a person who has allowed notifications; everyone else keeps the
// slow poll they had. That is why the polls are NOT removed.
// ============================================================================
import { useEffect, useRef } from 'react';

const CHAT_TYPES = new Set(['chat', 'chat_mention']);
const COALESCE_MS = 800;           // a burst of messages = one refresh
const JITTER_MS = 3_000;           // members of one group must not all ask in the same second

// minGapMs: never refresh more often than this. A busy group pushes every
// message to every member; without the gap each of them would ask for the list
// once per message, which is the request volume the chat polls were slowed
// down to avoid.
// skip(conversationId): return true to ignore a push (e.g. for the open chat,
// which is already live).
export function useChatPush(onChat, enabled = true, { minGapMs = 10_000, skip = null } = {}) {
  const cbRef = useRef(onChat);
  useEffect(() => { cbRef.current = onChat; }, [onChat]);
  const skipRef = useRef(skip);
  useEffect(() => { skipRef.current = skip; }, [skip]);

  useEffect(() => {
    if (!enabled || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    let timer = null;
    let owed = false;              // one arrived while the tab was hidden
    let lastRun = 0;
    const fire = () => {
      // One already on its way covers this push too. NOT restarted: a steady
      // stream of messages would otherwise keep pushing the refresh back.
      if (timer) return;
      const wait = Math.max(COALESCE_MS, lastRun + minGapMs - Date.now()) + Math.random() * JITTER_MS;
      timer = setTimeout(() => {
        timer = null;
        if (document.hidden) { owed = true; return; }
        lastRun = Date.now();
        try { cbRef.current?.(); } catch { /* the caller reports its own errors */ }
      }, wait);
    };
    const onMessage = ({ data }) => {
      if (data?.type !== 'PUSH_RECEIVED') return;
      if (!CHAT_TYPES.has(data.payload?.data?.type)) return;
      if (skipRef.current?.(data.payload?.data?.conversation_id)) return;
      if (document.hidden) { owed = true; return; }
      fire();
    };
    const onVisible = () => { if (!document.hidden && owed) { owed = false; fire(); } };
    navigator.serviceWorker.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, minGapMs]);
}

export default useChatPush;
