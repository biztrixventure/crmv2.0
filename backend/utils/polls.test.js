const P = require('./polls');

const poll = (over = {}) => ({
  is_active: true, starts_at: null, closes_at: null, reshow_hours: null,
  allow_multiple: false, max_choices: null, results_visibility: 'after_vote',
  options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }, { id: 'c', label: 'Maybe' }],
  ...over,
});
const NOW = Date.parse('2026-12-31T12:00:00Z');
const at = (h) => new Date(NOW + h * 3600000).toISOString();

describe('cleanPoll', () => {
  const ok = { question: ' Tour? ', options: [{ label: 'Yes' }, { label: ' ' }, { label: 'No' }] };
  test('needs a question and two options', () => {
    expect(P.cleanPoll({ ...ok, question: ' ' }).error).toBeTruthy();
    expect(P.cleanPoll({ question: 'Q', options: [{ label: 'Only' }] }).error).toBeTruthy();
  });
  test('trims, drops blank options, gives each an id', () => {
    const v = P.cleanPoll(ok).value;
    expect(v.question).toBe('Tour?');
    expect(v.options.map(o => o.label)).toEqual(['Yes', 'No']);
    expect(v.options.every(o => o.id)).toBe(true);
    expect(v.options[0].id).not.toBe(v.options[1].id);
  });
  test('an option id that came in is kept; a repeated id is replaced', () => {
    const v = P.cleanPoll({ question: 'Q', options: [{ id: 'x1', label: 'A' }, { id: 'x1', label: 'B' }] }).value;
    expect(v.options[0].id).toBe('x1');
    expect(v.options[1].id).not.toBe('x1');
  });
  test('defaults', () => {
    const v = P.cleanPoll(ok).value;
    expect(v).toMatchObject({
      allow_multiple: false, allow_change: true, anonymous: false, required: false, show_voters: true,
      results_visibility: 'after_vote', accent: '#2563eb', target_type: 'global', is_active: true,
      max_choices: null, reshow_hours: null, image_url: null,
    });
  });
  test('a bad colour, visibility or picture link falls back', () => {
    const v = P.cleanPoll({ ...ok, accent: 'red', results_visibility: 'x', image_url: 'javascript:alert(1)' }).value;
    expect(v.accent).toBe('#2563eb');
    expect(v.results_visibility).toBe('after_vote');
    expect(v.image_url).toBeNull();
  });
  test('a targeted audience needs someone in it', () => {
    expect(P.cleanPoll({ ...ok, target_type: 'role', target_roles: [] }).error).toBeTruthy();
    const v = P.cleanPoll({ ...ok, target_type: 'role', target_roles: ['closer'], target_user_ids: ['u'] }).value;
    expect(v.target_roles).toEqual(['closer']);
    expect(v.target_user_ids).toBeNull();
  });
  test('an update touches only what was sent', () => {
    expect(P.cleanPoll({ is_active: false }, { partial: true }).value).toEqual({ is_active: false });
    expect(P.cleanPoll({ options: [{ label: 'x' }] }, { partial: true }).error).toBeTruthy();
  });
});

describe('statusOf', () => {
  test('off, scheduled, open, closed', () => {
    expect(P.statusOf(poll({ is_active: false }), NOW)).toBe('off');
    expect(P.statusOf(poll({ starts_at: at(1) }), NOW)).toBe('scheduled');
    expect(P.statusOf(poll({ starts_at: at(-1), closes_at: at(1) }), NOW)).toBe('open');
    expect(P.statusOf(poll({ closes_at: at(-1) }), NOW)).toBe('closed');
    expect(P.statusOf(poll(), NOW)).toBe('open');
  });
});

describe('cleanVote', () => {
  test('one option on a single-choice poll', () => {
    expect(P.cleanVote(poll(), ['a']).value).toEqual(['a']);
    expect(P.cleanVote(poll(), ['a', 'b']).error).toBeTruthy();
    expect(P.cleanVote(poll(), []).error).toBeTruthy();
  });
  test('an unknown option is not a vote', () => {
    expect(P.cleanVote(poll(), ['zzz']).error).toBeTruthy();
    expect(P.cleanVote(poll({ allow_multiple: true }), ['a', 'zzz', 'a']).value).toEqual(['a']);
  });
  test('the limit of a multi-choice poll', () => {
    const p = poll({ allow_multiple: true, max_choices: 2 });
    expect(P.cleanVote(p, ['a', 'b']).value).toEqual(['a', 'b']);
    expect(P.cleanVote(p, ['a', 'b', 'c']).error).toBeTruthy();
  });
});

describe('tally', () => {
  const rows = [
    { user_id: 'u1', option_ids: ['a'], voted_at: at(-1) },
    { user_id: 'u2', option_ids: ['a', 'b'], voted_at: at(-1) },
    { user_id: 'u3', option_ids: [], voted_at: null, dismissed_at: at(-1) },
    { user_id: 'u4', option_ids: ['gone'], voted_at: at(-1) },
  ];
  test('counts voters once and each pick once', () => {
    const t = P.tally(poll({ allow_multiple: true }), rows);
    expect(t.voters).toBe(2);
    expect(t.options.map(o => [o.id, o.count, o.pct])).toEqual([['a', 2, 100], ['b', 1, 50], ['c', 0, 0]]);
    expect(t.options[0].user_ids).toEqual(['u1', 'u2']);
  });
  test('nobody yet', () => {
    const t = P.tally(poll(), []);
    expect(t.voters).toBe(0);
    expect(t.options.every(o => o.count === 0 && o.pct === 0)).toBe(true);
  });
});

describe('canSeeResults', () => {
  test('per setting', () => {
    expect(P.canSeeResults(poll({ results_visibility: 'always' }), { voted: false, status: 'open' })).toBe(true);
    expect(P.canSeeResults(poll(), { voted: false, status: 'open' })).toBe(false);
    expect(P.canSeeResults(poll(), { voted: true, status: 'open' })).toBe(true);
    expect(P.canSeeResults(poll(), { voted: false, status: 'closed' })).toBe(true);
    expect(P.canSeeResults(poll({ results_visibility: 'after_close' }), { voted: true, status: 'open' })).toBe(false);
    expect(P.canSeeResults(poll({ results_visibility: 'after_close' }), { voted: true, status: 'closed' })).toBe(true);
    expect(P.canSeeResults(poll({ results_visibility: 'never' }), { voted: true, status: 'closed' })).toBe(false);
  });
});

describe('isDue', () => {
  test('never seen = due; answered = never again', () => {
    expect(P.isDue(poll(), null, NOW)).toBe(true);
    expect(P.isDue(poll(), { voted_at: at(-1) }, NOW)).toBe(false);
  });
  test('put off: once only, unless the poll asks again', () => {
    expect(P.isDue(poll(), { dismissed_at: at(-50) }, NOW)).toBe(false);
    expect(P.isDue(poll({ reshow_hours: 4 }), { dismissed_at: at(-3) }, NOW)).toBe(false);
    expect(P.isDue(poll({ reshow_hours: 4 }), { dismissed_at: at(-5) }, NOW)).toBe(true);
  });
  test('a reminder clears the put-off and it is due again', () => {
    expect(P.isDue(poll(), { dismissed_at: null, voted_at: null }, NOW)).toBe(true);
  });
  test('not open = not due', () => {
    expect(P.isDue(poll({ closes_at: at(-1) }), null, NOW)).toBe(false);
    expect(P.isDue(poll({ starts_at: at(1) }), null, NOW)).toBe(false);
    expect(P.isDue(poll({ is_active: false }), null, NOW)).toBe(false);
  });
});
