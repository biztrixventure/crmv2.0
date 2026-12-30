// ============================================================================
// routes/polls.js -- polls: asked in a popup, answered by the audience, read
// by the admin. Mig 379. Rules with no database in them live in utils/polls.js.
//
//   everyone      GET  /polls                the polls put to me + my answer
//                 POST /polls/:id/vote       { option_ids, comment }
//                 POST /polls/:id/dismiss    "later" (comes back per reshow_hours)
//   superadmin    GET  /polls/manage         every poll + how many answered
//                 GET  /polls/:id/results    who picked what, who has not answered
//                 POST /polls   PUT /polls/:id   DELETE /polls/:id
//                 POST /polls/:id/remind     ring the people who have not answered
//                 POST /polls/:id/reset      delete every answer (a test run)
//                 POST /polls/upload         a picture for the poll or an option
//
// An ANONYMOUS poll still stores who voted (one vote per person needs it), but
// no answer of this API ever names them: not to the floor, not to the admin.
// ============================================================================
const express = require('express');
const { supabaseAdmin } = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { isSuperAdmin } = require('../models/helpers');
const { announcementMatches } = require('../utils/audienceTargeting');
const { notifyUsers } = require('../utils/notificationService');
const logger = require('../utils/logger');
const P = require('../utils/polls');

const router = express.Router();
const BUCKET = 'poll-media';

// roReadsAll: a readonly admin's GET only -- they see the results, never change a poll.
const adminOnly = asyncHandler(async (req, res, next) => {
  if (await isSuperAdmin(req.user.id)) return next();
  if (await require('../utils/readonlyGovernance').roReadsAll(req)) return next();
  res.status(403).json({ error: 'Superadmin access required' });
});

const viewerOf = (req) => ({ id: req.user.id, role: req.user.role, company_id: req.user.company_id });
const stripTags = (html) => String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// Every person a poll is put to. Unlike an announcement, "everyone" is
// resolved to real people: the result needs to say who has NOT answered.
async function audienceIds(poll) {
  if (poll.target_type === 'users') return [...new Set(poll.target_user_ids || [])];
  let q = supabaseAdmin.from('user_company_roles').select('user_id, custom_roles(level)').eq('is_active', true);
  if (poll.target_type === 'company') q = q.in('company_id', poll.target_company_ids || []);
  const { data } = await q.limit(10000);
  let rows = (data || []).filter(r => r.custom_roles?.level !== 'readonly_admin');
  if (poll.target_type === 'role') rows = rows.filter(r => (poll.target_roles || []).includes(r.custom_roles?.level));
  return [...new Set(rows.map(r => r.user_id))];
}

// id -> { name, company, role } for the result lists.
async function peopleOf(ids) {
  const out = {};
  const list = [...new Set(ids)].filter(Boolean);
  for (let i = 0; i < list.length; i += 200) {
    const part = list.slice(i, i + 200);
    const [{ data: profiles }, { data: roles }] = await Promise.all([
      supabaseAdmin.from('user_profiles').select('user_id, first_name, last_name').in('user_id', part),
      supabaseAdmin.from('user_company_roles').select('user_id, companies(name), custom_roles(level)').in('user_id', part).eq('is_active', true),
    ]);
    (profiles || []).forEach(p => {
      out[p.user_id] = { name: `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Unknown', company: null, role: null };
    });
    (roles || []).forEach(r => {
      const o = out[r.user_id] || (out[r.user_id] = { name: 'Unknown', company: null, role: null });
      if (!o.company) o.company = r.companies?.name || null;
      if (!o.role) o.role = r.custom_roles?.level || null;
    });
  }
  return out;
}

async function responsesOf(pollIds) {
  if (!pollIds.length) return [];
  const { data } = await supabaseAdmin.from('poll_responses')
    .select('poll_id, user_id, option_ids, comment, voted_at, dismissed_at').in('poll_id', pollIds).limit(50000);
  return data || [];
}

async function ring(poll, ids, title) {
  if (!ids.length) return;
  try {
    await notifyUsers(ids, {
      type: 'poll',
      title,
      message: poll.question.slice(0, 200),
      data: { poll_id: poll.id },
    });
  } catch (e) { logger.warn('POLLS', `notify: ${e.message}`); }
}

// ── GET /polls/manage ────────────────────────────────────────────────────────
router.get('/manage', adminOnly, asyncHandler(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('polls').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const polls = data || [];
  const responses = await responsesOf(polls.map(p => p.id));
  const byPoll = {};
  responses.forEach(r => { (byPoll[r.poll_id] = byPoll[r.poll_id] || []).push(r); });
  res.json({
    polls: polls.map(p => {
      const t = P.tally(p, byPoll[p.id]);
      return { ...p, status: P.statusOf(p), voters: t.voters, counts: t.options.map(o => ({ id: o.id, count: o.count, pct: o.pct })) };
    }),
  });
}));

// ── GET /polls/:id/results ───────────────────────────────────────────────────
router.get('/:id/results', adminOnly, asyncHandler(async (req, res) => {
  const { data: poll } = await supabaseAdmin.from('polls').select('*').eq('id', req.params.id).maybeSingle();
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  const [responses, audience] = await Promise.all([responsesOf([poll.id]), audienceIds(poll)]);
  const t = P.tally(poll, responses);
  const voted = responses.filter(r => r.voted_at);
  const votedIds = new Set(voted.map(r => r.user_id));
  // Someone who answered and was later taken out of the audience still counts.
  const everyone = [...new Set([...audience, ...votedIds])];
  const out = {
    poll: { ...poll, status: P.statusOf(poll) },
    audience: everyone.length,
    voters: t.voters,
    options: t.options.map(o => ({ id: o.id, count: o.count, pct: o.pct })),
    anonymous: poll.anonymous,
  };
  if (poll.anonymous) {
    // Counts and the comments, with no name on either.
    out.comments = voted.filter(r => r.comment).map(r => ({ comment: r.comment, at: r.voted_at }));
    out.not_answered_count = everyone.length - votedIds.size;
    return res.json(out);
  }
  const people = await peopleOf(everyone);
  const labelOf = Object.fromEntries((poll.options || []).map(o => [o.id, o.label]));
  const who = (id) => ({ user_id: id, ...(people[id] || { name: 'Unknown', company: null, role: null }) });
  out.answers = voted.map(r => ({
    ...who(r.user_id),
    option_ids: (r.option_ids || []).filter(id => labelOf[id]),
    comment: r.comment || null,
    at: r.voted_at,
  })).filter(a => a.option_ids.length).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  out.not_answered = everyone.filter(id => !votedIds.has(id)).map(who).sort((a, b) => a.name.localeCompare(b.name));
  out.not_answered_count = out.not_answered.length;
  res.json(out);
}));

// ── GET /polls -- the polls put to me ────────────────────────────────────────
router.get('/', asyncHandler(async (req, res) => {
  // A readonly admin cannot write, so cannot vote: they are never asked.
  if (req.user.role === 'readonly_admin') return res.json({ polls: [] });
  const viewer = viewerOf(req);
  const { data, error } = await supabaseAdmin.from('polls').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });

  const now = Date.now();
  const weekAgo = now - 7 * 86400000;
  const mine = (data || []).filter(p => {
    const st = P.statusOf(p, now);
    if (st === 'scheduled' || st === 'off') return false;
    // A closed poll stays readable for a week, then leaves the list.
    if (st === 'closed' && new Date(p.closes_at).getTime() < weekAgo) return false;
    return announcementMatches(p, viewer);
  });
  if (!mine.length) return res.json({ polls: [] });

  const { data: myRows } = await supabaseAdmin.from('poll_responses')
    .select('poll_id, option_ids, comment, voted_at, dismissed_at').eq('user_id', viewer.id).in('poll_id', mine.map(p => p.id));
  const myBy = Object.fromEntries((myRows || []).map(r => [r.poll_id, r]));

  // Counts only for the polls whose result this person may see right now.
  const open = mine.filter(p => P.canSeeResults(p, { voted: !!myBy[p.id]?.voted_at, status: P.statusOf(p, now) }));
  const all = await responsesOf(open.map(p => p.id));
  const byPoll = {};
  all.forEach(r => { (byPoll[r.poll_id] = byPoll[r.poll_id] || []).push(r); });
  const nameIds = [];
  const tallies = {};
  for (const p of open) {
    tallies[p.id] = P.tally(p, byPoll[p.id]);
    if (p.show_voters && !p.anonymous) tallies[p.id].options.forEach(o => nameIds.push(...o.user_ids));
  }
  const people = nameIds.length ? await peopleOf(nameIds) : {};

  res.json({
    polls: mine.map(p => {
      const my = myBy[p.id] || null;
      const status = P.statusOf(p, now);
      const t = tallies[p.id];
      const named = p.show_voters && !p.anonymous;
      return {
        id: p.id, question: p.question, description: p.description, image_url: p.image_url,
        options: p.options, allow_multiple: p.allow_multiple, max_choices: p.max_choices,
        allow_change: p.allow_change, allow_comment: p.allow_comment, comment_label: p.comment_label,
        anonymous: p.anonymous, required: p.required, accent: p.accent,
        button_label: p.button_label, thanks_text: p.thanks_text,
        results_visibility: p.results_visibility, closes_at: p.closes_at, created_at: p.created_at,
        status,
        my: my && my.voted_at ? { option_ids: my.option_ids || [], comment: my.comment || '', voted_at: my.voted_at } : null,
        due: P.isDue(p, my, now),
        results: t ? {
          voters: t.voters,
          options: t.options.map(o => ({
            id: o.id, count: o.count, pct: o.pct,
            ...(named ? { names: o.user_ids.map(id => people[id]?.name || 'Unknown') } : {}),
          })),
        } : null,
      };
    }),
  });
}));

// The poll, if it is put to this person and can still be answered.
async function myOpenPoll(req, res) {
  if (req.user.role === 'readonly_admin') { res.status(403).json({ error: 'A readonly admin cannot answer a poll.' }); return null; }
  const { data: poll } = await supabaseAdmin.from('polls').select('*').eq('id', req.params.id).maybeSingle();
  if (!poll || !announcementMatches(poll, viewerOf(req))) { res.status(404).json({ error: 'Poll not found' }); return null; }
  const st = P.statusOf(poll);
  if (st !== 'open') { res.status(409).json({ error: st === 'closed' ? 'This poll is closed.' : 'This poll is not open.', code: 'POLL_NOT_OPEN' }); return null; }
  return poll;
}

// ── POST /polls/:id/vote ─────────────────────────────────────────────────────
router.post('/:id/vote', asyncHandler(async (req, res) => {
  const poll = await myOpenPoll(req, res);
  if (!poll) return;
  const v = P.cleanVote(poll, req.body?.option_ids);
  if (v.error) return res.status(400).json({ error: v.error });

  const { data: mine } = await supabaseAdmin.from('poll_responses')
    .select('voted_at').eq('poll_id', poll.id).eq('user_id', req.user.id).maybeSingle();
  if (mine?.voted_at && !poll.allow_change) {
    return res.status(409).json({ error: 'Your answer is already in and cannot be changed.', code: 'NO_CHANGE' });
  }
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from('poll_responses').upsert({
    poll_id: poll.id,
    user_id: req.user.id,
    option_ids: v.value,
    comment: poll.allow_comment ? (String(req.body?.comment || '').trim().slice(0, 1000) || null) : null,
    voted_at: mine?.voted_at || now,
    updated_at: now,
  }, { onConflict: 'poll_id,user_id' });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
}));

// ── POST /polls/:id/dismiss -- "later" ───────────────────────────────────────
router.post('/:id/dismiss', asyncHandler(async (req, res) => {
  const poll = await myOpenPoll(req, res);
  if (!poll) return;
  if (poll.required) return res.status(409).json({ error: 'This poll needs an answer.', code: 'REQUIRED' });
  const now = new Date().toISOString();
  const { data: mine } = await supabaseAdmin.from('poll_responses')
    .select('voted_at').eq('poll_id', poll.id).eq('user_id', req.user.id).maybeSingle();
  if (mine) {
    await supabaseAdmin.from('poll_responses').update({ dismissed_at: now, updated_at: now }).eq('poll_id', poll.id).eq('user_id', req.user.id);
  } else {
    await supabaseAdmin.from('poll_responses').insert({ poll_id: poll.id, user_id: req.user.id, dismissed_at: now, updated_at: now });
  }
  res.json({ ok: true });
}));

// ── POST /polls ──────────────────────────────────────────────────────────────
router.post('/', adminOnly, asyncHandler(async (req, res) => {
  const c = P.cleanPoll(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  const { data, error } = await supabaseAdmin.from('polls').insert({ ...c.value, created_by: req.user.id }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  if (P.statusOf(data) === 'open') audienceIds(data).then(ids => ring(data, ids.filter(id => id !== req.user.id), 'New poll')).catch(() => {});
  res.status(201).json({ poll: data });
}));

// ── PUT /polls/:id ───────────────────────────────────────────────────────────
router.put('/:id', adminOnly, asyncHandler(async (req, res) => {
  const c = P.cleanPoll(req.body, { partial: true });
  if (c.error) return res.status(400).json({ error: c.error });
  const { data, error } = await supabaseAdmin.from('polls')
    .update({ ...c.value, updated_at: new Date().toISOString() }).eq('id', req.params.id).select().maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'Poll not found' });
  res.json({ poll: data });
}));

// ── DELETE /polls/:id ────────────────────────────────────────────────────────
router.delete('/:id', adminOnly, asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('polls').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
}));

// ── POST /polls/:id/remind -- ring whoever has not answered ──────────────────
router.post('/:id/remind', adminOnly, asyncHandler(async (req, res) => {
  const { data: poll } = await supabaseAdmin.from('polls').select('*').eq('id', req.params.id).maybeSingle();
  if (!poll) return res.status(404).json({ error: 'Poll not found' });
  if (P.statusOf(poll) !== 'open') return res.status(409).json({ error: 'Only an open poll can send a reminder.' });
  const [audience, responses] = await Promise.all([audienceIds(poll), responsesOf([poll.id])]);
  const voted = new Set(responses.filter(r => r.voted_at).map(r => r.user_id));
  const ids = audience.filter(id => !voted.has(id));
  // The popup comes back for them too, not only the bell.
  if (ids.length) {
    await supabaseAdmin.from('poll_responses').update({ dismissed_at: null }).eq('poll_id', poll.id).is('voted_at', null);
  }
  await ring(poll, ids, 'Poll: your answer is needed');
  res.json({ ok: true, reminded: ids.length });
}));

// ── POST /polls/:id/reset -- delete every answer ─────────────────────────────
router.post('/:id/reset', adminOnly, asyncHandler(async (req, res) => {
  const { error } = await supabaseAdmin.from('poll_responses').delete().eq('poll_id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
}));

// ── POST /polls/upload -- a picture (base64 JSON, like branding) ─────────────
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
async function ensureBucket() {
  try { const { data } = await supabaseAdmin.storage.getBucket(BUCKET); if (data) return; } catch { /* not found -> create */ }
  const { error } = await supabaseAdmin.storage.createBucket(BUCKET, {
    public: true, fileSizeLimit: '5MB', allowedMimeTypes: Object.keys(EXT),
  });
  if (error && !/already exists/i.test(error.message || '')) throw new Error(error.message);
}
router.post('/upload', adminOnly, asyncHandler(async (req, res) => {
  const contentType = String(req.body?.content_type || '');
  const ext = EXT[contentType];
  if (!ext) return res.status(400).json({ error: 'Use a PNG, JPG, WEBP or GIF picture.' });
  let buf;
  try { buf = Buffer.from(String(req.body?.data_base64 || '').replace(/^data:[^,]+,/, ''), 'base64'); }
  catch { return res.status(400).json({ error: 'The picture could not be read.' }); }
  if (!buf.length || buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'The picture must be under 5 MB.' });
  try { await ensureBucket(); } catch (e) { return res.status(500).json({ error: `Storage: ${e.message}` }); }
  const path = `${Date.now()}-${require('crypto').randomBytes(5).toString('hex')}.${ext}`;
  const { error } = await supabaseAdmin.storage.from(BUCKET).upload(path, buf, { contentType, upsert: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ url: supabaseAdmin.storage.from(BUCKET).getPublicUrl(path).data.publicUrl });
}));

module.exports = router;
