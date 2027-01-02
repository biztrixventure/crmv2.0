jest.mock('../config/database', () => ({ supabaseAdmin: {} }));
const { pickCloserCall, WINDOW_MS } = require('./closerCreditDb');

const T = (iso, by = 'fronter') => ({ created_at: iso, created_by: by });
const at = (iso) => Date.parse(iso);

describe('closer credit from the dialer call log', () => {
  test('the nearest closer call inside the window wins', () => {
    const t = T('2026-12-10T16:00:00Z');
    const hit = pickCloserCall(t, [
      { ms: at('2026-12-10T15:20:00Z'), length: 60, userId: 'far', login: 'A' },
      { ms: at('2026-12-10T15:55:00Z'), length: 120, userId: 'near', login: 'B' },
    ]);
    expect(hit.call.userId).toBe('near');
  });

  test('a transfer created while the closer is still talking is distance 0', () => {
    const t = T('2026-12-10T16:00:00Z');
    const hit = pickCloserCall(t, [{ ms: at('2026-12-10T15:50:00Z'), length: 1200, userId: 'c', login: 'A' }]);
    expect(hit.dist).toBe(0);
  });

  test('nothing within the window is no answer, never a guess', () => {
    const t = T('2026-12-10T16:00:00Z');
    expect(pickCloserCall(t, [{ ms: at('2026-12-10T16:00:00Z') + WINDOW_MS + 60000, length: 30, userId: 'c', login: 'A' }])).toBeNull();
    expect(pickCloserCall(t, [])).toBeNull();
    expect(pickCloserCall(t, undefined)).toBeNull();
  });

  test('the person who created the transfer is never its closer', () => {
    const t = T('2026-12-10T16:00:00Z', 'same');
    expect(pickCloserCall(t, [{ ms: at('2026-12-10T16:01:00Z'), length: 30, userId: 'same', login: 'A' }])).toBeNull();
  });

  test('a call with no resolved user is ignored', () => {
    const t = T('2026-12-10T16:00:00Z');
    expect(pickCloserCall(t, [{ ms: at('2026-12-10T16:01:00Z'), length: 30, userId: null, login: 'X' }])).toBeNull();
  });
});
