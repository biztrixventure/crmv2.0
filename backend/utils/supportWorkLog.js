// ============================================================================
// supportWorkLog -- everything that was done on the support desk, as ONE list.
//
// Each line answers: WHEN, WHO, WHERE (which part of the desk + which policy),
// WHAT was done, what it was BEFORE and AFTER, and WHY (the note typed).
//
// Nothing is stored for this. Every part of the desk already records its own
// work; this reads those records and puts them in one shape:
//
//   retention_calls            a retention call was logged
//   retention_cases            a case was opened / saved / closed as not saved
//   retention_tags             a closer was tagged / the closer replied
//   first_monthly_step_log     a follow-up or the 1st Monthly Status was set or
//                              changed (old -> new), by an agent or by a report
//   first_monthly_steps        the same, for a step written before the log
//                              existed (mig 364) -- only when it has NO log line,
//                              so one write is never listed twice
//   support_notes              comment / policy update call / follow-up call
//                              (moving the 1st monthly date writes one of these)
//   policy_events              a policy cancelled by a support agent
//   sale_card_views            someone opened a locked payment number
//   support_report_uploads     a report file uploaded / undone
//   support_agent_clients      a client given to an agent
//
// A source that fails (a table from a later migration, a timeout) is left out
// and named in `skipped`; the rest of the log is still served.
//
// SCOPE is the caller's job, passed in:
//   mine     a user id  -> only that person's own work (an agent's view), plus
//                          a closer's reply to a tag that person wrote
//   clients  null | []  -> for the admin view: only policies of these clients.
//                          Lines with no policy (a report upload) are kept.
//   admin    true       -> also the lines only an admin should see (report
//                          files, client assignments)
// ============================================================================
const { supabaseAdmin } = require('../config/database');
const fm = require('./firstMonthly');

const PER_SOURCE = 20000;          // rows read from one source for one request
const pretty = (s) => (s ? String(s).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : '');

// The kinds a line can be. `area` is WHERE on the desk it happened.
const KINDS = {
  call:            { label: 'Retention call',            area: 'Retention' },
  case_opened:     { label: 'Case opened',               area: 'Retention' },
  case_saved:      { label: 'Marked Saved',              area: 'Retention' },
  case_lost:       { label: 'Marked Not Saved',          area: 'Retention' },
  tag:             { label: 'Closer tagged',             area: 'Closer tag' },
  tag_done:        { label: 'Closer replied',            area: 'Closer tag' },
  fm_followup:     { label: 'First monthly follow-up',   area: 'First Monthly' },
  fm_status:       { label: '1st Monthly Status',        area: 'First Monthly' },
  comment:         { label: 'Comment',                   area: 'Notes' },
  policy_update:   { label: 'Policy update call',        area: 'Notes' },
  follow_up_call:  { label: 'Follow-up call',            area: 'Notes' },
  policy_cancel:   { label: 'Policy cancelled',          area: 'Policy' },
  card_view:       { label: 'Payment number viewed',     area: 'Payment details' },
  report_upload:   { label: 'Report file uploaded',      area: 'Report Files' },
  report_undo:     { label: 'Report upload undone',      area: 'Report Files' },
  client_assigned: { label: 'Client given to agent',     area: 'Agents & Clients' },
};

// ── pure mappers (tested) ────────────────────────────────────────────────────
const line = (kind, at, actorId, o = {}) => ({
  id: `${kind}:${o.key}`, kind, kind_label: KINDS[kind].label, area: KINDS[kind].area,
  at, actor_id: actorId || null, actor_label: o.actor_label || null,
  sale_id: o.sale_id || null,
  // Snapshots the source kept, for a policy that has since been deleted.
  snap: { client: o.client || null, customer: o.customer || null, policy: o.policy || null },
  what: o.what || '', from: o.from || '', to: o.to || '', why: o.why || '',
});

// A time inside a sentence, in US Eastern like every time on the desk.
const etStamp = (v) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : `${d.toLocaleString('en-US', {
    timeZone: 'America/New_York', month: '2-digit', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })} ET`;
};
const yes = (v) => (v === true ? 'Yes' : v === false ? 'No' : '');

function callLine(c, labels = {}) {
  const extra = [
    c.action ? `Action: ${labels.action?.[c.action] || pretty(c.action)}` : '',
    c.cancel_request != null ? `Cancel request: ${yes(c.cancel_request)}` : '',
    c.refund_processed != null ? `Refund processed: ${yes(c.refund_processed)}` : '',
    c.follow_up_at ? `Follow-up set: ${etStamp(c.follow_up_at)}` : '',
  ].filter(Boolean).join(' | ');
  return line('call', c.called_at, c.agent_id, {
    key: c.id, sale_id: c.sale_id,
    what: `Call logged: ${labels.outcome?.[c.outcome] || pretty(c.outcome)}`,
    to: extra, why: c.notes || '',
  });
}

// One write to a first-monthly step. `old_result` null = it was set for the
// first time. A line written by an uploaded report has no person behind it.
function stepLine(l) {
  const isFinal = l.step === 'final';
  const fromFile = l.new_source === 'file';
  const label = fm.stepLabel(l.step);
  return line(isFinal ? 'fm_status' : 'fm_followup', l.changed_at, fromFile ? null : l.changed_by, {
    key: l.id, sale_id: l.sale_id,
    actor_label: fromFile ? 'Uploaded report' : null,
    what: l.old_result ? `${label} changed` : `${label} set`,
    from: l.old_result ? fm.labelOf(l.step, l.old_result) : '',
    to: fm.labelOf(l.step, l.new_result),
    why: l.note || '',
  });
}

const inWindow = (t, fromMs, toMs) => {
  if (!t) return false;
  const ms = Date.parse(t);
  return ms >= fromMs && ms <= toMs;
};

// ── reading ─────────────────────────────────────────────────────────────────
async function pageAll(build) {
  const out = [];
  for (let p = 0; p * 1000 < PER_SOURCE; p++) {
    const { data, error } = await build().range(p * 1000, p * 1000 + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function inChunks(ids, size, read) {
  const out = [];
  const uniq = [...new Set((ids || []).filter(Boolean))];
  for (let i = 0; i < uniq.length; i += size) {
    const { data, error } = await read(uniq.slice(i, i + size));
    if (error) throw new Error(error.message);
    out.push(...(data || []));
  }
  return out;
}

// from / to are UTC ISO instants. Returns { rows, skipped }.
async function workLog({ from, to, mine = null, clients = null, admin = false, agentIds = [], labels = {} }) {
  const db = supabaseAdmin;
  const fromMs = Date.parse(from), toMs = Date.parse(to);
  const win = (t) => inWindow(t, fromMs, toMs);
  const own = (q, col) => (mine ? q.eq(col, mine) : q);
  const rows = [];
  const skipped = [];
  const source = async (name, fn) => {
    try { await fn(); } catch (e) { skipped.push(name); }
  };

  await Promise.all([
    source('Retention calls', async () => {
      const data = await pageAll(() => own(db.from('retention_calls')
        .select('id, sale_id, agent_id, outcome, notes, follow_up_at, called_at, cancel_request, refund_processed, action')
        .gte('called_at', from).lte('called_at', to), 'agent_id').order('called_at', { ascending: false }));
      data.forEach(c => rows.push(callLine(c, labels)));
    }),

    source('Retention cases', async () => {
      const data = await pageAll(() => own(db.from('retention_cases')
        .select('id, sale_id, agent_id, client_name, customer_name, reference_no, status, save_reason, lost_reason, saved_at, created_at, updated_at')
        .or(`created_at.gte."${from}",saved_at.gte."${from}",updated_at.gte."${from}"`), 'agent_id').order('updated_at', { ascending: false }));
      data.forEach(c => {
        const base = { sale_id: c.sale_id, client: c.client_name, customer: c.customer_name, policy: c.reference_no };
        if (win(c.created_at)) rows.push(line('case_opened', c.created_at, c.agent_id, { ...base, key: c.id, what: 'Retention case opened (first call logged)', to: 'In Progress' }));
        if (c.status === 'saved' && win(c.saved_at)) rows.push(line('case_saved', c.saved_at, c.agent_id, { ...base, key: c.id, what: 'Customer marked Saved', from: 'In Progress', to: 'Saved', why: c.save_reason || '' }));
        // A "not saved" has no timestamp of its own: the case's last change is it.
        if (c.status === 'lost' && win(c.updated_at)) rows.push(line('case_lost', c.updated_at, c.agent_id, { ...base, key: c.id, what: 'Customer marked Not Saved', from: 'In Progress', to: 'Not Saved', why: c.lost_reason || '' }));
      });
    }),

    source('Closer tags', async () => {
      const data = await pageAll(() => own(db.from('retention_tags')
        .select('id, sale_id, tagged_user_id, tagged_by, note, status, closer_note, done_at, client_name, customer_name, reference_no, created_at')
        .or(`created_at.gte."${from}",done_at.gte."${from}"`), 'tagged_by').order('created_at', { ascending: false }));
      data.forEach(t => {
        const base = { sale_id: t.sale_id, client: t.client_name, customer: t.customer_name, policy: t.reference_no };
        // `to` carries a user id here; it is turned into a name with the others.
        if (win(t.created_at)) rows.push({ ...line('tag', t.created_at, t.tagged_by, { ...base, key: t.id, what: 'Closer tagged on the policy', why: t.note || '' }), to_user: t.tagged_user_id });
        if (t.status === 'done' && win(t.done_at)) rows.push({ ...line('tag_done', t.done_at, t.tagged_user_id, { ...base, key: t.id, what: 'Closer answered the support request', from: 'Waiting for closer', to: 'Closer replied', why: t.closer_note || '' }), asked_by: t.tagged_by });
      });
    }),

    source('First monthly', async () => {
      const logs = await pageAll(() => own(db.from('first_monthly_step_log')
        .select('id, sale_id, step, old_result, new_result, old_source, new_source, note, changed_by, changed_at')
        .gte('changed_at', from).lte('changed_at', to), 'changed_by').order('changed_at', { ascending: false }));
      logs.forEach(l => rows.push(stepLine(l)));
      // Steps written before the log existed: listed from the step itself, and
      // only when that step has no log line at all.
      const steps = await pageAll(() => own(db.from('first_monthly_steps')
        .select('id, sale_id, step, result, note, agent_id, source, done_at')
        .gte('done_at', from).lte('done_at', to), 'agent_id').order('done_at', { ascending: false }));
      if (!steps.length) return;
      const logged = new Set((await inChunks(steps.map(s => s.sale_id), 200,
        (ids) => db.from('first_monthly_step_log').select('sale_id, step').in('sale_id', ids).limit(5000)))
        .map(l => `${l.sale_id}|${l.step}`));
      steps.filter(s => !logged.has(`${s.sale_id}|${s.step}`)).forEach(s => rows.push(stepLine({
        id: `step-${s.id}`, sale_id: s.sale_id, step: s.step, old_result: null, new_result: s.result,
        new_source: s.source || 'agent', note: s.note, changed_by: s.agent_id, changed_at: s.done_at,
      })));
    }),

    source('Notes', async () => {
      const data = await pageAll(() => own(db.from('support_notes')
        .select('id, sale_id, kind, note, agent_id, client_name, customer_name, reference_no, created_at')
        .gte('created_at', from).lte('created_at', to), 'agent_id').order('created_at', { ascending: false }));
      data.forEach(n => {
        const kind = KINDS[n.kind] ? n.kind : 'comment';
        rows.push(line(kind, n.created_at, n.agent_id, {
          key: n.id, sale_id: n.sale_id, client: n.client_name, customer: n.customer_name, policy: n.reference_no,
          what: `${KINDS[kind].label} written`, why: n.note || '',
        }));
      });
    }),

    // A cancellation is the desk's work only when a support agent did it.
    source('Policy cancellations', async () => {
      const who = mine ? [mine] : agentIds;
      if (!who.length) return;
      const data = await pageAll(() => db.from('policy_events')
        .select('id, sale_id, actor_id, note, meta, created_at').eq('event_type', 'cancelled')
        .in('actor_id', who).gte('created_at', from).lte('created_at', to).order('created_at', { ascending: false }));
      data.forEach(e => rows.push({
        ...line('policy_cancel', e.created_at, e.actor_id, {
          key: e.id, sale_id: e.sale_id, what: 'Policy cancelled from the support desk',
          from: 'Active', to: 'Cancelled', why: e.note || '',
        }),
        cancel: true,
      }));
    }),

    source('Payment number views', async () => {
      const data = await pageAll(() => own(db.from('sale_card_views')
        .select('id, sale_id, viewer_id, viewer_role, viewed_at')
        .gte('viewed_at', from).lte('viewed_at', to), 'viewer_id').order('viewed_at', { ascending: false }));
      data.forEach(v => rows.push(line('card_view', v.viewed_at, v.viewer_id, {
        key: v.id, sale_id: v.sale_id, what: 'Opened the full payment number (Show)',
        why: v.viewer_role ? `Role: ${pretty(v.viewer_role)}` : '',
      })));
    }),

    admin && !mine && source('Report files', async () => {
      const { data, error } = await db.from('support_report_uploads')
        .select('id, kind, file_name, seller, uploaded_by, uploaded_at, row_count, matched, undone_at, undone_by')
        .or(`uploaded_at.gte."${from}",undone_at.gte."${from}"`).order('uploaded_at', { ascending: false }).limit(500);
      if (error) throw new Error(error.message);
      (data || []).forEach(u => {
        const name = `${u.kind === 'payment' ? 'Payment Transactions' : 'Delinquent'} report${u.file_name ? `: ${u.file_name}` : ''}`;
        if (win(u.uploaded_at)) rows.push(line('report_upload', u.uploaded_at, u.uploaded_by, { key: u.id, client: u.seller, what: name, to: `${u.row_count ?? 0} rows, ${u.matched ?? 0} matched to a policy` }));
        if (win(u.undone_at)) rows.push(line('report_undo', u.undone_at, u.undone_by, { key: u.id, client: u.seller, what: name, from: 'Applied', to: 'Undone' }));
      });
    }),

    admin && !mine && source('Client assignments', async () => {
      const { data, error } = await db.from('support_agent_clients')
        .select('user_id, client_name, assigned_by, created_at')
        .gte('created_at', from).lte('created_at', to).order('created_at', { ascending: false }).limit(1000);
      if (error) throw new Error(error.message);
      (data || []).forEach(a => rows.push({
        ...line('client_assigned', a.created_at, a.assigned_by, { key: `${a.user_id}:${a.client_name}`, client: a.client_name, what: 'Client ticked for a support agent' }),
        to_user: a.user_id,
      }));
    }),
  ].filter(Boolean));

  // ── the policy behind each line ────────────────────────────────────────────
  const sales = {};
  (await inChunks(rows.map(r => r.sale_id), 100, (ids) => db.from('sales')
    .select('id, customer_name, customer_phone, client_name, status, reference_no, policy_number, cancellation_date, cancellation_reason_key')
    .in('id', ids))).forEach(s => { sales[s.id] = s; });

  const scoped = rows.filter(r => {
    if (mine || clients === null) return true;
    const client = sales[r.sale_id]?.client_name || r.snap.client;
    // A line about no policy at all (a report file) is the admin's to see.
    if (!r.sale_id && !client) return true;
    if (!r.sale_id && admin) return true;
    return clients.includes(client);
  });

  // ── names ──────────────────────────────────────────────────────────────────
  const ids = [...new Set(scoped.flatMap(r => [r.actor_id, r.to_user, r.asked_by]).filter(Boolean))];
  const names = {};
  (await inChunks(ids, 100, (chunk) => db.from('user_profiles').select('user_id, first_name, last_name').in('user_id', chunk)))
    .forEach(p => { names[p.user_id] = [p.first_name, p.last_name].filter(Boolean).join(' ') || 'Unknown'; });

  const out = scoped.map(r => {
    const s = sales[r.sale_id] || null;
    const o = {
      id: r.id, at: r.at, kind: r.kind, kind_label: r.kind_label, area: r.area,
      actor_id: r.actor_id, actor_name: r.actor_label || names[r.actor_id] || (r.actor_id ? 'Removed user' : 'System'),
      sale_id: s ? s.id : null,
      customer: s?.customer_name || r.snap.customer || '',
      phone: s?.customer_phone || '',
      client: s?.client_name || r.snap.client || '',
      policy: s?.policy_number || s?.reference_no || r.snap.policy || '',
      what: r.what, from: r.from, to: r.to, why: r.why,
    };
    if (r.kind === 'tag') o.to = `Closer: ${names[r.to_user] || 'Unknown'}`;
    if (r.kind === 'tag_done') o.what = `Closer answered ${names[r.asked_by] || 'the agent'}'s request`;
    if (r.kind === 'client_assigned') o.to = `Agent: ${names[r.to_user] || 'Unknown'}`;
    if (r.cancel && s) {
      o.to = `Cancelled${s.cancellation_date ? ` on ${String(s.cancellation_date).slice(0, 10)}` : ''}`;
      o.why = [pretty(s.cancellation_reason_key), o.why].filter(Boolean).join(' - ');
    }
    return o;
  }).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  return { rows: out, skipped };
}

module.exports = { workLog, KINDS, callLine, stepLine, inWindow };
