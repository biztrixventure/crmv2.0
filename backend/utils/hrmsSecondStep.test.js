// ============================================================================
// hrmsSecondStep.test.js -- the pure rules of the HR second step (mig 371):
//   figures: the Karachi day rule, the 35-day + two-month window, day and
//            month totals, one item per person, calls that each hold every
//            item of their own window + metric names (the HRMS removes what a
//            call's window covers and its items do not name);
//   people:  reading the roster whatever it is wrapped in, matching a person
//            to a CRM user, and who the automatic switch may disable;
//   webhook: the signature exactly as the HRMS signs it.
// ============================================================================
jest.mock('../config/database', () => ({ supabaseAdmin: { from: () => ({}) }, supabaseClient: {} }));
jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const crypto = require('crypto');
const M = require('./hrmsMetrics');
const P = require('./hrmsPeople');
const { verifyHrmsSignature, timestampMs } = require('../routes/hrms');

describe('figures: days', () => {
  test('a timestamp lands on its Karachi day, a date stays as stored', () => {
    expect(M.dayOf('2026-12-14T20:30:00Z')).toBe('2026-12-15');   // 01:30 PKT next day
    expect(M.dayOf('2026-12-14T18:59:00Z')).toBe('2026-12-14');   // 23:59 PKT
    expect(M.dayOf('2026-12-14')).toBe('2026-12-14');
    expect(M.dayOf(null)).toBeNull();
    expect(M.dayOf('nonsense')).toBeNull();
  });

  test('the window is 35 days, this month and last month, read from the earlier start', () => {
    const w = M.windowFor('2026-12-15');
    expect(w).toEqual({ from: '2026-11-11', to: '2026-12-15', months: ['2026-11', '2026-12'], dataFrom: '2026-11-01' });
    // early in a month the 35 days reach further back than last month's 1st
    expect(M.windowFor('2026-03-02').dataFrom).toBe('2026-01-27');
    expect(M.windowFor('2026-01-10').months).toEqual(['2025-12', '2026-01']);
  });
});

describe('figures: totals', () => {
  const win = M.windowFor('2026-12-15');

  test('a fact counts on its day and in its month; outside the window only in the month', () => {
    const t = M.createTally(win);
    t.add('u1', 'transfers', '2026-12-15', 1, { reachedCloser: 1 });
    t.add('u1', 'transfers', '2026-12-15', 1, { reachedCloser: 0 });
    t.add('u1', 'transfers', '2026-11-05', 1);          // before the 35 days, inside last month
    t.add('u1', 'transfers', '2026-10-31', 1);          // neither
    t.add(null, 'transfers', '2026-12-15', 1);          // nobody
    const by = Object.fromEntries(t.rows().map((r) => [r.period, r]));
    expect(by['2026-12-15'].value).toBe(2);
    expect(by['2026-12-15'].details).toEqual({ reachedCloser: 1 });   // zeros are not kept
    expect(by['2026-12'].value).toBe(2);
    expect(by['2026-11'].value).toBe(1);
    expect(by['2026-11-05']).toBeUndefined();
    expect(by['2026-10']).toBeUndefined();
  });

  test('nested counters add up (cancellation reasons)', () => {
    const t = M.createTally(win);
    t.add('u1', 'sales_cancelled', '2026-12-01', 1, { asCloser: 1, byReason: { nsf: 1 } });
    t.add('u1', 'sales_cancelled', '2026-12-01', 1, { asCloser: 1, byReason: { nsf: 1, changed_mind: 1 } });
    const day = t.rows().find((r) => r.period === '2026-12-01');
    expect(day.details).toEqual({ asCloser: 2, byReason: { nsf: 2, changed_mind: 1 } });
  });

  test('a post-date is shown beside the count, never in it', () => {
    const t = M.createTally(win);
    t.add('u1', 'sales_sold_closer', '2026-12-10', 0, { postDated: 1 });
    t.add('u1', 'sales_sold_closer', '2026-12-10', 1, { stillActive: 1 });
    const day = t.rows().find((r) => r.period === '2026-12-10');
    expect(day.value).toBe(1);
    expect(day.details).toEqual({ postDated: 1, stillActive: 1 });
  });
});

describe('figures: who is who', () => {
  test('profile ids first, then dialer users seen on their own transfers; never another person\'s id', () => {
    const ids = M.dialerIds(
      [{ user_id: 'a', vicidial_agent_ids: ['wti1069', 'WTI1069', ' 5004 '] }, { user_id: 'b', vicidial_agent_ids: ['WTI2000'] }, { user_id: 'c', vicidial_agent_ids: null }],
      new Map([['a', new Map([['WTI2000', 9], ['WTI3000', 2]])], ['c', new Map([['WTI4000', 1], ['WTI4001', 5]])]]),
    );
    expect(ids('a')).toEqual(['WTI1069', '5004', 'WTI3000']);   // WTI2000 is b's
    expect(ids('c')).toEqual(['WTI4001', 'WTI4000']);           // no profile id: most used first
    expect(ids('nobody')).toEqual([]);
  });

  test('one item per person; a person with no dialer id is left out and reported', () => {
    const rows = [
      { userId: 'a', metric: 'transfers', period: '2026-12', value: 4, details: { converted: 1 } },
      { userId: 'b', metric: 'transfers', period: '2026-12', value: 2, details: {} },
      { userId: 'x', metric: 'transfers', period: '2026-12', value: 7, details: {} },
    ];
    const idsOf = (u) => ({ a: ['WTI1', '5004'], b: ['WTI2'] }[u] || []);
    const { items, noDialer } = M.toItems(rows, idsOf);
    expect(items).toEqual([
      { externalId: ['WTI1', '5004'], metric: 'transfers', period: '2026-12', value: 4, unit: 'count', details: { converted: 1 } },
      { externalId: 'WTI2', metric: 'transfers', period: '2026-12', value: 2, unit: 'count' },
    ]);
    expect([...noDialer]).toEqual(['x']);
  });
});

describe('figures: calls', () => {
  const win = M.windowFor('2026-12-15');
  const item = (metric, period, n) => ({ externalId: 'P' + n, metric, period, value: 1, unit: 'count' });

  test('small metrics travel together and EVERY metric name is listed, even one with no figures', () => {
    const calls = M.buildCalls(win, [item('transfers', '2026-12-15', 1), item('callbacks', '2026-12', 2)]);
    expect(calls).toHaveLength(1);
    expect(calls[0].window).toEqual({ from: win.from, to: win.to, months: win.months, metrics: M.METRICS });
    expect(calls[0].items).toHaveLength(2);
  });

  test('every item sits inside the window of the call that carries it, and no window is covered twice', () => {
    const items = [];
    let n = 0;
    for (let d = win.from; d <= win.to; d = M.addDays(d, 1)) for (let i = 0; i < 60; i++) items.push(item('transfers', d, n++));
    for (let i = 0; i < 80; i++) items.push(item('transfers', '2026-12', n++), item('transfers', '2026-11', n++));
    for (let i = 0; i < 50; i++) items.push(item('callbacks', '2026-12-15', n++));
    const calls = M.buildCalls(win, items);
    expect(calls.every((c) => c.items.length <= M.MAX_ITEMS)).toBe(true);
    expect(calls.reduce((t, c) => t + c.items.length, 0)).toBe(items.length);

    const big = calls.filter((c) => c.window.metrics.length === 1 && c.window.metrics[0] === 'transfers');
    expect(big.length).toBeGreaterThan(1);
    // the day runs are back to back and together cover the whole window once
    expect(big[0].window.from).toBe(win.from);
    expect(big[big.length - 1].window.to).toBe(win.to);
    for (let i = 1; i < big.length; i++) expect(big[i].window.from).toBe(M.addDays(big[i - 1].window.to, 1));
    // the month rows ride with the first run only
    expect(big[0].window.months).toEqual(win.months);
    expect(big.slice(1).every((c) => c.window.months.length === 0)).toBe(true);
    for (const c of calls) {
      for (const i of c.items) {
        expect(c.window.metrics).toContain(i.metric);
        if (i.period.length === 7) expect(c.window.months).toContain(i.period);
        else expect(i.period >= c.window.from && i.period <= c.window.to).toBe(true);
      }
    }
    // transfers is named by its own calls only: another call naming it would remove its figures
    expect(calls.filter((c) => c.window.metrics.includes('transfers')).length).toBe(big.length);
    const other = calls.filter((c) => !big.includes(c));
    expect(other).toHaveLength(1);
    expect(other[0].window.metrics).toEqual(M.METRICS.filter((m) => m !== 'transfers'));
  });

  test('an unknown metric name is a bug, not something to send', () => {
    expect(() => M.buildCalls(win, [item('qa_score', '2026-12', 1)])).toThrow(/unknown metric/);
  });

  test('metric names fit the HRMS rule', () => {
    for (const m of M.METRICS) expect(m).toMatch(/^[a-z][a-z0-9_]{1,40}$/);
  });
});

describe('people: reading the roster', () => {
  test('the list is found whatever it is wrapped in', () => {
    expect(P.listOf([{ sipId: 'a' }])).toHaveLength(1);
    expect(P.listOf({ people: [{}, {}] })).toHaveLength(2);
    expect(P.listOf({ items: [{}] })).toHaveLength(1);
    expect(P.listOf({ nothing: true })).toEqual([]);
    expect(P.listOf(null)).toEqual([]);
  });

  test('a roster entry and its people entry become one row', () => {
    const roster = { sipId: 'wti1069', name: 'A Person', status: 'active', department: 'Sales', designation: 'Fronter', managerSipId: 'wti1000',
      accounts: [{ externalId: 'wti1069', context: '' }, { externalId: '5004', context: '' }] };
    // the HRMS answer as it really is: wrapped in data, the person nested under employee
    const people = P.employeesOf({ system: 'vicidial', missing: [], data: [
      { externalId: 'wti1069', context: '', found: true, employee: {
        sipId: 'WTI1069', status: 'active', active: true, leftAt: null,
        manager: { sipId: 'WTI1000', name: 'The Lead', accounts: ['WTI1000'] }, onLeaveToday: true,
        leaveToday: { type: 'sick', until: '2026-12-17' },
        upcomingLeave: [
          { from: '2026-12-24', to: '2026-12-26', days: 3, type: 'annual', status: 'approved' },
          { from: '2027-01-05', to: '2027-01-06', days: 2, type: 'annual', status: 'pending' },
        ] } },
      { externalId: 'nobody', context: '', found: false },
    ] });
    expect(people.has('NOBODY')).toBe(false);
    const row = P.personRow(roster, people.get('WTI1069'));
    expect(row).toMatchObject({
      sip_id: 'WTI1069', name: 'A Person', active: true, department: 'Sales', designation: 'Fronter',
      manager_sip_id: 'WTI1000', manager_name: 'The Lead', accounts: ['WTI1069', '5004'],
      on_leave_today: true, leave_until: '2026-12-17',
    });
    // a request HR has not approved yet is not leave
    expect(row.upcoming_leave).toEqual([{ from: '2026-12-24', to: '2026-12-26', days: 3, type: 'annual' }]);
  });

  test('the roster is read from "data"; the person to ask about carries the roster\'s own context', () => {
    const json = { system: 'vicidial', linked: 2, data: [
      { sipId: 'WTI1', status: 'active', accounts: [{ externalId: '5004', context: 'box2' }, { externalId: 'wti1', context: '' }] },
      { sipId: 'WTI2', status: 'inactive', accounts: [{ externalId: '7001', context: 'box2' }] },
      { sipId: 'WTI3', status: 'pending', accounts: [] },
    ] };
    const list = P.listOf(json);
    expect(list).toHaveLength(3);
    expect(P.askFor(list[0])).toEqual({ id: 'wti1', context: '' });        // the account that IS the SIP id
    expect(P.askFor(list[1])).toEqual({ id: '7001', context: 'box2' });    // else the first account, with ITS context
    expect(P.askFor(list[2])).toEqual({ id: 'WTI3', context: '' });
    expect(list.map((r) => P.personRow(r).active)).toEqual([true, false, null]);
  });

  test('without a people entry the status text decides, and an unknown word decides nothing', () => {
    expect(P.personRow({ sipId: 'a', status: 'inactive' }).active).toBe(false);
    expect(P.personRow({ sipId: 'a', status: 'Active' }).active).toBe(true);
    // pending = hired, not started: never flagged as someone who left, whatever the flag says
    expect(P.personRow({ sipId: 'a', status: 'pending' }).active).toBeNull();
    expect(P.personRow({ sipId: 'a', status: 'pending' }, { status: 'pending', active: false }).active).toBeNull();
    expect(P.personRow({ sipId: 'a', status: 'something new' }).active).toBeNull();
    expect(P.personRow({ sipId: 'a' }).on_leave_today).toBe(false);
    expect(P.personRow({ name: 'no id' })).toBeNull();
  });

  test('a person is the CRM user who holds one of their dialer ids', () => {
    const owner = P.ownerMap([{ user_id: 'u1', vicidial_agent_ids: ['wti1069'] }, { user_id: 'u2', vicidial_agent_ids: ['5004', 'WTI1069'] }]);
    expect(P.matchUser({ accounts: ['WTI1069', '5004'] }, owner)).toBe('u1');   // first holder keeps the id
    expect(P.matchUser({ accounts: ['5004'] }, owner)).toBe('u2');
    expect(P.matchUser({ accounts: ['WTI9'] }, owner)).toBeNull();
  });
});

describe('people: the automatic switch', () => {
  const left = (n) => Array.from({ length: n }, (_, i) => ({ user_id: 'u' + i, sip_id: 'S' + i }));

  test('never a protected login, never someone HR still lists as active elsewhere', () => {
    const r = P.disableCandidates(left(4), new Set(['u1']), new Set(['u2']));
    expect(r.disable.map((p) => p.user_id)).toEqual(['u0', 'u3']);
    expect(r.refused).toBe(0);
  });

  test('more than the limit at once disables nobody', () => {
    const r = P.disableCandidates(left(P.MAX_AUTO_DISABLE + 1), new Set(), new Set());
    expect(r.disable).toEqual([]);
    expect(r.refused).toBe(P.MAX_AUTO_DISABLE + 1);
    expect(P.disableCandidates(left(P.MAX_AUTO_DISABLE), new Set(), new Set()).disable).toHaveLength(P.MAX_AUTO_DISABLE);
  });

  test('one person with two HR records is one candidate', () => {
    const r = P.disableCandidates([{ user_id: 'u1', sip_id: 'A' }, { user_id: 'u1', sip_id: 'B' }, { user_id: null, sip_id: 'C' }], new Set(), new Set());
    expect(r.disable).toHaveLength(1);
  });
});

describe('webhook: the signature', () => {
  const secret = 'whsec_test_0123456789abcdef';
  const rawBody = '{"id":"evt_1","type":"employee.deactivated","data":{"entity":"employee"}}';
  const now = Date.parse('2026-12-15T10:00:00Z');
  const sign = (ts, body = rawBody, key = secret) => 'sha256=' + crypto.createHmac('sha256', key).update(ts + '.' + body).digest('hex');

  test('a correct signature passes; the timestamp is unix seconds and nothing else', () => {
    const ts = String(now / 1000);
    expect(verifyHrmsSignature({ secret, timestamp: ts, signature: sign(ts), rawBody, now })).toEqual({ ok: true });
    for (const other of [String(now), '2026-12-15T10:00:00Z']) {
      expect(verifyHrmsSignature({ secret, timestamp: other, signature: sign(other), rawBody, now }).ok).toBe(false);
    }
  });

  test('a changed body, a wrong secret and a missing secret are refused', () => {
    const ts = String(now / 1000);
    expect(verifyHrmsSignature({ secret, timestamp: ts, signature: sign(ts), rawBody: rawBody + ' ', now }).ok).toBe(false);
    expect(verifyHrmsSignature({ secret, timestamp: ts, signature: sign(ts, rawBody, 'whsec_other_0123456789'), rawBody, now }).ok).toBe(false);
    expect(verifyHrmsSignature({ secret: null, timestamp: ts, signature: sign(ts), rawBody, now }).ok).toBe(false);
    expect(verifyHrmsSignature({ secret, timestamp: ts, signature: 'sha256=zz', rawBody, now }).ok).toBe(false);
    expect(verifyHrmsSignature({ secret, timestamp: ts, signature: sign(ts), rawBody: undefined, now }).ok).toBe(false);
  });

  test('a delivery more than 5 minutes old cannot be replayed', () => {
    const old = String(now / 1000 - 301);
    expect(verifyHrmsSignature({ secret, timestamp: old, signature: sign(old), rawBody, now }).ok).toBe(false);
    const fresh = String(now / 1000 - 299);
    expect(verifyHrmsSignature({ secret, timestamp: fresh, signature: sign(fresh), rawBody, now }).ok).toBe(true);
    expect(verifyHrmsSignature({ secret, timestamp: '', signature: sign(''), rawBody, now }).ok).toBe(false);
  });

  test('timestamps are read as the HRMS may write them', () => {
    expect(timestampMs('1793930000')).toBe(1793930000000);
    expect(Number.isNaN(timestampMs('1793930000000'))).toBe(true);
    expect(Number.isNaN(timestampMs('soon'))).toBe(true);
  });
});
