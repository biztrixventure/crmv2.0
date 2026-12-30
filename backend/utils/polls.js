// ============================================================================
// utils/polls.js -- the rules of a poll, with no database in them.
//
// A poll is one question with a list of options. Who it is for is the
// announcement audience (everyone / roles / companies / named people). One row
// per person in poll_responses holds what they picked.
// ============================================================================
const crypto = require('crypto');

const VALID_TARGET = ['global', 'role', 'users', 'company'];
const VISIBILITY = ['always', 'after_vote', 'after_close', 'never'];
const MAX_OPTIONS = 20;
const HEX = /^#[0-9a-f]{6}$/i;

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isUrl = (v) => /^https?:\/\//i.test(String(v || ''));
const isoOrNull = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// The option list as stored. An id that came in is kept (votes point at it);
// a new option gets one. Blank labels are dropped.
function cleanOptions(list) {
  const seen = new Set();
  const out = [];
  for (const o of Array.isArray(list) ? list : []) {
    const label = str(o && o.label, 200);
    if (!label) continue;
    let id = str(o && o.id, 40).replace(/[^a-z0-9_-]/gi, '');
    if (!id || seen.has(id)) id = crypto.randomBytes(6).toString('hex');
    seen.add(id);
    out.push({ id, label, image_url: isUrl(o.image_url) ? str(o.image_url, 1000) : null });
    if (out.length >= MAX_OPTIONS) break;
  }
  return out;
}

// Body of a create / update -> the columns to write, or an error to show.
// partial = an update: only the keys that were sent are touched.
function cleanPoll(body, { partial = false } = {}) {
  const b = body || {};
  const has = (k) => b[k] !== undefined;
  const out = {};

  if (!partial || has('question')) {
    out.question = str(b.question, 300);
    if (!out.question) return { error: 'Write the question.' };
  }
  if (!partial || has('options')) {
    out.options = cleanOptions(b.options);
    if (out.options.length < 2) return { error: 'A poll needs at least two options.' };
  }
  if (!partial || has('description')) out.description = str(b.description, 200000) || null;
  if (!partial || has('image_url')) out.image_url = isUrl(b.image_url) ? str(b.image_url, 1000) : null;

  for (const k of ['allow_multiple', 'allow_comment', 'anonymous', 'required']) {
    if (!partial || has(k)) out[k] = b[k] === true;
  }
  for (const k of ['allow_change', 'show_voters', 'is_active']) {
    if (!partial || has(k)) out[k] = b[k] !== false;
  }
  if (!partial || has('max_choices')) {
    const n = Math.round(Number(b.max_choices));
    out.max_choices = Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_OPTIONS) : null;
  }
  if (!partial || has('reshow_hours')) {
    const n = Math.round(Number(b.reshow_hours));
    out.reshow_hours = Number.isFinite(n) && n >= 1 ? Math.min(n, 720) : null;
  }
  if (!partial || has('results_visibility')) {
    out.results_visibility = VISIBILITY.includes(b.results_visibility) ? b.results_visibility : 'after_vote';
  }
  if (!partial || has('accent')) out.accent = HEX.test(b.accent || '') ? b.accent : '#2563eb';
  if (!partial || has('comment_label')) out.comment_label = str(b.comment_label, 120) || null;
  if (!partial || has('button_label')) out.button_label = str(b.button_label, 40) || null;
  if (!partial || has('thanks_text')) out.thanks_text = str(b.thanks_text, 300) || null;
  if (!partial || has('starts_at')) out.starts_at = isoOrNull(b.starts_at);
  if (!partial || has('closes_at')) out.closes_at = isoOrNull(b.closes_at);

  if (!partial || has('target_type')) {
    const t = VALID_TARGET.includes(b.target_type) ? b.target_type : 'global';
    out.target_type = t;
    out.target_roles = t === 'role' ? (Array.isArray(b.target_roles) ? b.target_roles : []) : null;
    out.target_user_ids = t === 'users' ? (Array.isArray(b.target_user_ids) ? b.target_user_ids : []) : null;
    out.target_company_ids = t === 'company' ? (Array.isArray(b.target_company_ids) ? b.target_company_ids : []) : null;
    if (t === 'role' && !out.target_roles.length) return { error: 'Pick at least one role.' };
    if (t === 'users' && !out.target_user_ids.length) return { error: 'Pick at least one person.' };
    if (t === 'company' && !out.target_company_ids.length) return { error: 'Pick at least one company.' };
  }
  return { value: out };
}

// off = switched off; scheduled = not started yet; open; closed = past closes_at.
function statusOf(poll, now = Date.now()) {
  if (!poll.is_active) return 'off';
  if (poll.starts_at && new Date(poll.starts_at).getTime() > now) return 'scheduled';
  if (poll.closes_at && new Date(poll.closes_at).getTime() <= now) return 'closed';
  return 'open';
}

// What a person sent as their vote -> the option ids to store, or an error.
function cleanVote(poll, optionIds) {
  const valid = new Set((poll.options || []).map(o => o.id));
  const picked = [...new Set((Array.isArray(optionIds) ? optionIds : []).map(String))].filter(id => valid.has(id));
  if (!picked.length) return { error: 'Pick an option.' };
  if (!poll.allow_multiple && picked.length > 1) return { error: 'Pick one option only.' };
  if (poll.allow_multiple && poll.max_choices && picked.length > poll.max_choices) {
    return { error: `Pick at most ${poll.max_choices}.` };
  }
  return { value: picked };
}

// Counts per option. A vote for an option that no longer exists is not
// counted; a person whose every pick is gone is not a voter.
// pct is the share of VOTERS (so several picks each can add up past 100).
function tally(poll, responses) {
  const counts = {};
  const byOption = {};
  for (const o of poll.options || []) { counts[o.id] = 0; byOption[o.id] = []; }
  let voters = 0;
  for (const r of responses || []) {
    if (!r.voted_at) continue;
    const mine = (r.option_ids || []).filter(id => counts[id] !== undefined);
    if (!mine.length) continue;
    voters += 1;
    for (const id of mine) { counts[id] += 1; byOption[id].push(r.user_id); }
  }
  const options = (poll.options || []).map(o => ({
    id: o.id,
    count: counts[o.id],
    pct: voters ? Math.round((counts[o.id] / voters) * 100) : 0,
    user_ids: byOption[o.id],
  }));
  return { voters, options };
}

// May this person see the counts right now?
function canSeeResults(poll, { voted, status }) {
  switch (poll.results_visibility) {
    case 'always': return true;
    case 'after_vote': return !!voted || status === 'closed';
    case 'after_close': return status === 'closed';
    default: return false;
  }
}

// Should the popup come up by itself? Only an open poll the person has not
// answered: never seen it, or put it off and the re-show time has passed.
function isDue(poll, response, now = Date.now()) {
  if (statusOf(poll, now) !== 'open') return false;
  if (response && response.voted_at) return false;
  if (!response || !response.dismissed_at) return true;
  if (!poll.reshow_hours) return false;
  return new Date(response.dismissed_at).getTime() + poll.reshow_hours * 3600000 <= now;
}

module.exports = {
  VALID_TARGET, VISIBILITY, MAX_OPTIONS,
  cleanOptions, cleanPoll, cleanVote, statusOf, tally, canSeeResults, isDue,
};
