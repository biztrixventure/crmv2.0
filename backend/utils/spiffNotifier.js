// ============================================================================
// SPIFF notifications.
//
// A SPIFF had none: a campaign appeared on the dashboard widget and nowhere
// else, so the people it was for learned of it only if they looked, and nobody
// was told when the target was reached.
//
//   onSpiffStarted(campaign)  one bell entry per participant when a campaign
//                             goes live (created active, or a draft activated).
//   sweepSpiffTargets()       every 10 minutes: whoever has reached the target
//                             of a campaign that is open RIGHT NOW is told
//                             once, and so is the person who created it.
//
// Both keys are PERMANENT (dedupPermanent): progress is recomputed live, so the
// sweep re-finds the same winner on every run, and a number that dips under the
// target and climbs back must not congratulate anyone twice.
//
// Manual campaigns are skipped by the sweep: their scores are typed by hand and
// getProgress() answers null for them. Never throws.
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const { getProgress, resolveParticipants } = require('./spiffMetrics');
const { notifyUsers } = require('./notificationService');
const logger = require('./logger');

// The description is rich text from the editor; a notification is one line.
const plain = (html) => String(html || '')
  .replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

const rewardOf = (c) => [c.reward_amount != null ? String(c.reward_amount) : '', c.reward_description || '']
  .filter(Boolean).join(' ').trim();

async function onSpiffStarted(campaign) {
  try {
    if (!campaign || campaign.status !== 'active') return;
    if (campaign.ends_at && new Date(campaign.ends_at) <= new Date()) return;   // already over
    const ids = (await resolveParticipants(campaign)).filter(id => id !== campaign.created_by);
    if (!ids.length) return;
    const reward = rewardOf(campaign);
    const about  = plain(campaign.description).slice(0, 200);
    await notifyUsers(ids, {
      type:    'spiff_started',
      title:   `New SPIFF: ${campaign.title}`,
      message: [about, reward ? `Reward: ${reward}.` : ''].filter(Boolean).join(' ') || 'A new SPIFF is open for you.',
      data:    { spiff_id: campaign.id, target_value: campaign.target_value, ends_at: campaign.ends_at },
      dedupBase: `spiff_start_${campaign.id}`, dedupPermanent: true,
    });
  } catch (e) {
    logger.warn('SPIFF', `start notification failed: ${e.message}`);
  }
}

async function sweepSpiffTargets() {
  let checked = 0, hit = 0;
  try {
    const nowIso = new Date().toISOString();
    const { data: campaigns, error } = await supabaseAdmin
      .from('spiff_campaigns').select('*')
      .eq('status', 'active').lte('starts_at', nowIso).gte('ends_at', nowIso);
    if (error) throw new Error(error.message);
    for (const c of campaigns || []) {
      const target = Number(c.target_value);
      if (!(target > 0)) continue;
      const progress = await getProgress(c);
      if (!progress) continue;                       // manual campaign
      checked++;
      const winners = progress.entries.filter(e => Number(e.value) >= target);
      if (!winners.length) continue;
      const reward = rewardOf(c);
      await notifyUsers(winners.map(w => w.user_id), {
        type:    'spiff_target_hit',
        title:   `SPIFF target reached: ${c.title}`,
        message: `You reached the target of ${target}.${reward ? ` Your reward: ${reward}.` : ''}`,
        data:    { spiff_id: c.id, target_value: target },
        dedupBase: `spiff_hit_${c.id}`, dedupPermanent: true,
      });
      // The creator hears of each winner once (the winner's id is in the key).
      for (const w of winners) {
        if (!c.created_by || c.created_by === w.user_id) continue;
        await notifyUsers([c.created_by], {
          type:    'spiff_target_hit',
          title:   `${w.name} reached a SPIFF target`,
          message: `${w.name} reached ${w.value} of ${target} on "${c.title}".${reward ? ` Reward: ${reward}.` : ''}`,
          data:    { spiff_id: c.id, winner_id: w.user_id, target_value: target },
          dedupBase: `spiff_hit_${c.id}_by_${w.user_id}`, dedupPermanent: true,
        });
      }
      hit += winners.length;
    }
  } catch (e) {
    logger.warn('SPIFF', `target sweep failed: ${e.message}`);
  }
  return { checked, hit };
}

module.exports = { onSpiffStarted, sweepSpiffTargets, plain };
