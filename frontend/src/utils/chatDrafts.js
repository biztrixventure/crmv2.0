// ============================================================================
// chatDrafts — what was typed in a conversation and not sent yet.
//
// The message box is rebuilt each time another conversation is opened, so text
// typed in one chat was lost the moment the next one was clicked.
//
// MEMORY ONLY, on purpose. A draft can hold anything a person pasted, and this
// CRM has already had card numbers pasted into chat (mig 350); writing drafts
// to localStorage would leave them on the PC after sign-out. A draft therefore
// lasts until the page is reloaded or another person signs in.
// ============================================================================
import { htmlToText } from './chatHtml';

let owner = null;
const drafts = new Map();          // conversation id -> html

// Another person on this browser never sees the previous person's drafts.
export function setDraftOwner(userId) {
  if (owner === userId) return;
  owner = userId;
  drafts.clear();
}

export function getDraft(conversationId) {
  return drafts.get(String(conversationId)) || '';
}

export function setDraft(conversationId, html) {
  const key = String(conversationId);
  if (!html || !htmlToText(html)) drafts.delete(key);
  else drafts.set(key, html);
}

export function clearDraft(conversationId) {
  drafts.delete(String(conversationId));
}

// The one line the conversation list prints after "Draft:".
export function draftPreview(conversationId) {
  const html = drafts.get(String(conversationId));
  return html ? htmlToText(html).slice(0, 80) : '';
}
