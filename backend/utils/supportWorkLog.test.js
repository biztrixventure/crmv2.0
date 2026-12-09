// Pure wording of the support Work Log lines. No database.
jest.mock('../config/database', () => ({ supabaseAdmin: {} }));
const wl = require('./supportWorkLog');

describe('a logged call', () => {
  const call = { id: 'c1', sale_id: 's1', agent_id: 'u1', called_at: '2026-12-09T15:00:00Z', outcome: 'no_answer' };
  test('uses the catalog label, and falls back to the key in words', () => {
    expect(wl.callLine(call, { outcome: { no_answer: 'No Answer / Voicemail' } }).what).toBe('Call logged: No Answer / Voicemail');
    expect(wl.callLine(call).what).toBe('Call logged: No Answer');
  });
  test('an answer that was not given is left out; a No is printed', () => {
    expect(wl.callLine(call).to).toBe('');
    expect(wl.callLine({ ...call, cancel_request: false, refund_processed: true }).to).toBe('Cancel request: No | Refund processed: Yes');
  });
  test('the follow-up time is printed in US Eastern, never as raw UTC', () => {
    const to = wl.callLine({ ...call, follow_up_at: '2026-12-10T15:30:00Z' }).to;
    expect(to).toContain('10:30');
    expect(to).toContain('ET');
    expect(to).not.toContain('T15:30');
  });
  test('the note is the why, and the line names its actor and policy', () => {
    const l = wl.callLine({ ...call, notes: 'Will pay Friday' });
    expect(l).toMatchObject({ kind: 'call', actor_id: 'u1', sale_id: 's1', why: 'Will pay Friday', at: call.called_at });
  });
});

describe('a first-monthly step', () => {
  const base = { id: 'l1', sale_id: 's1', changed_at: '2026-12-09T15:00:00Z', changed_by: 'u1', new_source: 'agent' };
  test('first write is "set", a rewrite is "changed" with before and after', () => {
    const set = wl.stepLine({ ...base, step: 'final', old_result: null, new_result: 'approved' });
    expect(set.kind).toBe('fm_status');
    expect(set.what).toMatch(/ set$/);
    expect(set.from).toBe('');
    expect(set.to).toBe('Approved');
    const changed = wl.stepLine({ ...base, step: 'final', old_result: 'approved', new_result: 'approved' });
    expect(changed.what).toMatch(/ changed$/);
    expect(changed.from).toBe('Approved');
  });
  test('a follow-up step is its own kind', () => {
    expect(wl.stepLine({ ...base, step: 'fu1', old_result: null, new_result: 'agreed' }).kind).toBe('fm_followup');
  });
  test('an uploaded report has no person behind it', () => {
    const l = wl.stepLine({ ...base, step: 'final', old_result: null, new_result: 'approved', new_source: 'file' });
    expect(l.actor_id).toBeNull();
  });
});

describe('the date window', () => {
  const from = Date.parse('2026-12-01T05:00:00Z'), to = Date.parse('2026-12-02T04:59:59Z');
  test('both ends are inside, a missing time never is', () => {
    expect(wl.inWindow('2026-12-01T05:00:00Z', from, to)).toBe(true);
    expect(wl.inWindow('2026-12-02T04:59:59Z', from, to)).toBe(true);
    expect(wl.inWindow('2026-12-02T05:00:00Z', from, to)).toBe(false);
    expect(wl.inWindow(null, from, to)).toBe(false);
  });
});

test('every kind has a label and an area', () => {
  Object.values(wl.KINDS).forEach((k) => { expect(k.label).toBeTruthy(); expect(k.area).toBeTruthy(); });
});
