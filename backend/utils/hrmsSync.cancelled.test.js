// ============================================================================
// hrmsSync.cancelled.test.js -- a sale the customer cancelled AFTER compliance
// approved it stays in the list sent to the HRMS, with the day it left
// closed_won. Everything that is not a customer cancellation stays out (the
// HRMS window rule voids it, as before).
//
// The in-memory fake compares a column by its literal name, so an audit row
// here carries the PostgREST path 'changes->status->>old' as a plain key.
// ============================================================================
jest.mock('../config/database', () => {
  const fake = require('../testing/supabaseFake');
  return { supabaseAdmin: fake.admin, supabaseClient: fake.client };
});
jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockCatalog = { value: null, fail: false };
jest.mock('./businessConfig', () => ({
  getConfig: jest.fn(async () => {
    if (mockCatalog.fail) throw new Error('config down');
    return mockCatalog.value;
  }),
}));

const fake = require('../testing/supabaseFake');
const H = require('./hrmsSync');

const CATALOG = [
  { key: 'customer_request', category: 'customer' },
  { key: 'non_payment', category: 'customer' },
  { key: 'chargeback_fraud', category: 'chargeback' },
  { key: 'failed_underwriting', category: 'compliance' },
  { key: 'duplicate_sale', category: 'system' },
  { key: 'closer_error', category: 'system' },
  { key: 'other', category: 'system' },
];
const WIN = { from: '2026-11-01', to: '2026-12-31' };

let n = 0;
const sale = (over = {}) => ({
  id: 's' + (++n), sale_date: '2026-12-05', reference_no: 'R' + n, closer_id: 'u-closer', fronter_id: 'u-fronter',
  transfer_id: 't1', vicidial_agent: 'c100', superseded_at: null, status: 'closed_won',
  cancellation_reason_key: null, closer_disposition: 'Sale', ...over,
});
let a = 0;
const left = (saleId, at, over = {}) => ({
  id: 'a' + String(++a).padStart(4, '0'), table_name: 'sales', operation: 'UPDATE', record_id: saleId, changed_at: at,
  'changes->status->>old': 'closed_won', ...over,
});
const seed = (sales, audit = [], extra = {}) => fake.reset({
  sales,
  field_audit_log: audit,
  transfers: [{ id: 't1', vicidial_agent: 'f200' }],
  user_profiles: [
    { user_id: 'u-closer', vicidial_agent_ids: ['c100', 'c101'] },
    { user_id: 'u-fronter', vicidial_agent_ids: ['f201'] },
  ],
  ...extra,
});

const ENV = ['HRMS_URL', 'HRMS_API_KEYS', 'HRMS_SYNC_MINUTES', 'HRMS_LATE_CANCELS', 'HRMS_LATE_CANCEL_FROM'];
const saved = {};
beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  mockCatalog.value = CATALOG;
  mockCatalog.fail = false;
  n = 0;
  a = 0;
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const byRef = (items) => Object.fromEntries(items.map((i) => [i.externalRef, i]));

describe('collect: what is sent', () => {
  test('an approved sale carries cancelledOn: null and the same fields as before', async () => {
    const s = sale();
    seed([s]);
    const r = await H.collect(WIN);
    expect(r.items).toEqual([{
      externalRef: s.id, saleDate: '2026-12-05', reference: s.reference_no,
      closer: ['C100', 'C101'], fronter: ['F200', 'F201'], cancelledOn: null,
    }]);
    expect(r).toMatchObject({ approved: 1, cancelled: 0, noAgent: 0 });
  });

  test('a customer cancellation after approval is sent with the Pakistan day it left closed_won', async () => {
    const s = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request' });
    // 20:30 UTC on the 10th is 01:30 on the 11th in Pakistan
    seed([s], [left(s.id, '2026-12-10T20:30:00+00:00')]);
    const r = await H.collect(WIN);
    expect(r.items).toEqual([{
      externalRef: s.id, saleDate: '2026-12-05', reference: s.reference_no,
      closer: ['C100', 'C101'], fronter: ['F200', 'F201'], cancelledOn: '2026-12-11',
    }]);
    expect(r).toMatchObject({ approved: 0, cancelled: 1 });
  });

  test('the LAST time it left closed_won is the date (cancelled, restored, cancelled again)', async () => {
    const s = sale({ status: 'cancelled', cancellation_reason_key: 'non_payment' });
    seed([s], [left(s.id, '2026-12-08T10:00:00+00:00'), left(s.id, '2026-12-20T10:00:00+00:00'), left(s.id, '2026-12-12T10:00:00+00:00')]);
    const r = await H.collect(WIN);
    expect(r.items[0].cancelledOn).toBe('2026-12-20');
  });

  test('a sale cancelled and then restored is approved again: cancelledOn null', async () => {
    const s = sale({ status: 'closed_won', cancellation_reason_key: 'customer_request' });
    seed([s], [left(s.id, '2026-12-08T10:00:00+00:00')]);
    const r = await H.collect(WIN);
    expect(r.items[0].cancelledOn).toBeNull();
  });

  test('never approved (no change out of closed_won on record) is not sent', async () => {
    const s = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const other = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request' });
    // a status change of the same sale that did not start at closed_won, and
    // another sale's row, must not count
    seed([s, other], [left(s.id, '2026-12-08T10:00:00+00:00', { 'changes->status->>old': 'pending_review' }), left('someone-else', '2026-12-08T10:00:00+00:00')]);
    const r = await H.collect(WIN);
    expect(r.items).toEqual([]);
    expect(r.cancelled).toBe(0);
  });

  test.each([
    ['duplicate_sale'], ['closer_error'], ['other'], ['failed_underwriting'], [null], ['a_reason_nobody_listed'],
  ])('cancelled for reason %s is not a customer cancellation: not sent', async (reason) => {
    const s = sale({ status: 'cancelled', cancellation_reason_key: reason });
    seed([s], [left(s.id, '2026-12-08T10:00:00+00:00')]);
    expect((await H.collect(WIN)).items).toEqual([]);
  });

  test('status decides too: chargeback is sent, the others are not', async () => {
    const cb = sale({ status: 'chargeback' });
    const cc = sale({ status: 'compliance_cancelled', cancellation_reason_key: 'customer_request' });
    const dispute = sale({ status: 'dispute', cancellation_reason_key: 'customer_request' });
    const open = sale({ status: 'open' });
    const review = sale({ status: 'needs_revision' });
    seed([cb, cc, dispute, open, review], [cb, cc, dispute, open, review].map((s) => left(s.id, '2026-12-08T10:00:00+00:00')));
    const r = await H.collect(WIN);
    expect(r.items.map((i) => i.externalRef)).toEqual([cb.id]);
    expect(r.items[0].cancelledOn).toBe('2026-12-08');
  });

  test('a superseded sale is never sent, approved or cancelled', async () => {
    const one = sale({ superseded_at: '2026-12-06T00:00:00Z' });
    const two = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request', superseded_at: '2026-12-06T00:00:00Z' });
    seed([one, two], [left(two.id, '2026-12-08T10:00:00+00:00')]);
    expect((await H.collect(WIN)).items).toEqual([]);
  });

  test('outside the window is not sent; no dialer user is counted, not sent', async () => {
    const old = sale({ sale_date: '2026-10-20', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const nobody = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request', closer_id: null, fronter_id: null, transfer_id: null, vicidial_agent: null });
    seed([old, nobody], [left(old.id, '2026-12-08T10:00:00+00:00'), left(nobody.id, '2026-12-08T10:00:00+00:00')]);
    const r = await H.collect(WIN);
    expect(r.items).toEqual([]);
    expect(r).toMatchObject({ cancelled: 1, noAgent: 1 });
  });

  test('approved and cancelled sales travel together', async () => {
    const won = sale();
    const gone = sale({ status: 'cancelled', cancellation_reason_key: 'customer_request', sale_date: '2026-11-20' });
    const mistake = sale({ status: 'cancelled', cancellation_reason_key: 'closer_error' });
    seed([won, gone, mistake], [left(gone.id, '2026-12-01T06:00:00+00:00'), left(mistake.id, '2026-12-01T06:00:00+00:00')]);
    const items = byRef((await H.collect(WIN)).items);
    expect(Object.keys(items).sort()).toEqual([won.id, gone.id].sort());
    expect(items[won.id].cancelledOn).toBeNull();
    expect(items[gone.id]).toMatchObject({ saleDate: '2026-11-20', cancelledOn: '2026-12-01' });
  });
});

describe('customer reasons', () => {
  test('customer + chargeback categories only', () => {
    expect([...H.customerReasonKeys(CATALOG)].sort()).toEqual(['chargeback_fraud', 'customer_request', 'non_payment']);
  });

  test('no catalog = the built-in list', () => {
    const keys = H.customerReasonKeys(null);
    expect(keys.has('customer_request')).toBe(true);
    expect(keys.has('duplicate_sale')).toBe(false);
    expect(keys.has('other')).toBe(false);
  });

  test('a catalog that cannot be read falls back, never throws', async () => {
    mockCatalog.fail = true;
    const keys = await H.loadCustomerReasons();
    expect(keys.has('customer_request')).toBe(true);
    expect(keys.has('closer_error')).toBe(false);
  });

  test('isCustomerCancel', () => {
    const keys = H.customerReasonKeys(CATALOG);
    expect(H.isCustomerCancel({ status: 'cancelled', cancellation_reason_key: 'customer_request' }, keys)).toBe(true);
    expect(H.isCustomerCancel({ status: 'cancelled', cancellation_reason_key: 'duplicate_sale' }, keys)).toBe(false);
    expect(H.isCustomerCancel({ status: 'cancelled', cancellation_reason_key: null }, keys)).toBe(false);
    expect(H.isCustomerCancel({ status: 'chargeback', cancellation_reason_key: null }, keys)).toBe(true);
    expect(H.isCustomerCancel({ status: 'closed_won', cancellation_reason_key: 'customer_request' }, keys)).toBe(false);
    expect(H.isCustomerCancel(null, keys)).toBe(false);
  });
});

describe('late cancels', () => {
  test('dayRuns: only consecutive days share a window', () => {
    expect(H.dayRuns(['2026-10-03', '2026-10-01', '2026-10-02', '2026-10-10', '2026-10-02'])).toEqual([
      { from: '2026-10-01', to: '2026-10-03' },
      { from: '2026-10-10', to: '2026-10-10' },
    ]);
    expect(H.dayRuns([])).toEqual([]);
  });

  test('dayRuns: no window is longer than the HRMS allows', () => {
    const days = [];
    for (let d = new Date('2026-01-01T00:00:00Z'), i = 0; i < 100; i++, d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    const runs = H.dayRuns(days);
    expect(runs).toEqual([{ from: '2026-01-01', to: '2026-03-03' }, { from: '2026-03-04', to: '2026-04-10' }]);
    for (const r of runs) expect((new Date(r.to) - new Date(r.from)) / 86400000 + 1).toBeLessThanOrEqual(62);
  });

  test('lateCancelDays: sold before the window, cancelled inside it, never before the floor', async () => {
    const keys = H.customerReasonKeys(CATALOG);
    const late = sale({ sale_date: '2026-10-20', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const sameDay = sale({ sale_date: '2026-10-20', status: 'cancelled', cancellation_reason_key: 'non_payment' });
    const tooOld = sale({ sale_date: '2026-09-15', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const inWindow = sale({ sale_date: '2026-11-05', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const mistake = sale({ sale_date: '2026-10-21', status: 'cancelled', cancellation_reason_key: 'closer_error' });
    const earlier = sale({ sale_date: '2026-10-22', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const restored = sale({ sale_date: '2026-10-23', status: 'closed_won' });
    seed([late, sameDay, tooOld, inWindow, mistake, earlier, restored], [
      left(late.id, '2026-12-10T10:00:00+00:00'),
      left(sameDay.id, '2026-12-11T10:00:00+00:00'),
      left(tooOld.id, '2026-12-10T10:00:00+00:00'),
      left(inWindow.id, '2026-12-10T10:00:00+00:00'),
      left(mistake.id, '2026-12-10T10:00:00+00:00'),
      left(earlier.id, '2026-10-28T10:00:00+00:00'), // cancelled before the window: already handled back then
      left(restored.id, '2026-12-10T10:00:00+00:00'),
    ]);
    expect(await H.lateCancelDays(WIN, '2026-10-01', keys)).toEqual(['2026-10-20']);
    expect(await H.lateCancelDays(WIN, '2026-11-01', keys)).toEqual([]);
  });
});

describe('pushSalesToHrms', () => {
  const link = { id: 'w1', kind: 'hrms_sales', name: 'HR', url: 'https://hr.example.test', api_key: 'hrk_test_abcdefghijkl1234', enabled: true };
  const answer = () => jest.spyOn(global, 'fetch').mockResolvedValue({
    status: 200, ok: true, text: async () => JSON.stringify({ received: 0, inserted: 0, updated: 0, unchanged: 0, voided: 0, locked: 0, unknown: [] }),
  });
  const bodies = (spy) => spy.mock.calls.map(([, init]) => JSON.parse(init.body));

  test('late cancels are OFF unless switched on: one window, cancelled sale inside it', async () => {
    const win = H.windowNow();
    const won = sale({ sale_date: win.to });
    const gone = sale({ sale_date: win.from, status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const old = sale({ sale_date: '2026-10-05', status: 'cancelled', cancellation_reason_key: 'customer_request' });
    seed([won, gone, old], [left(gone.id, win.to + 'T06:00:00+00:00'), left(old.id, win.to + 'T06:00:00+00:00')], { outgoing_links: [link] });
    const spy = answer();
    try {
      const r = await H.pushSalesToHrms();
      expect(r).toMatchObject({ approved: 1, cancelled: 1, sent: 2 });
      expect(r).not.toHaveProperty('late');
      const sent = bodies(spy);
      expect(sent).toHaveLength(1);
      expect(sent[0].window).toEqual(win);
      const items = byRef(sent[0].items);
      expect(items[won.id].cancelledOn).toBeNull();
      expect(items[gone.id].cancelledOn).toBe(win.to);
      expect(items[old.id]).toBeUndefined();
    } finally { spy.mockRestore(); }
  });

  test('late cancels ON: the old sale day goes in its own window, with that day in full', async () => {
    process.env.HRMS_LATE_CANCELS = 'true';
    process.env.HRMS_LATE_CANCEL_FROM = '2020-01-01';
    const win = H.windowNow();
    const day = '2020-06-15';
    const won = sale({ sale_date: win.to });
    const old = sale({ sale_date: day, status: 'cancelled', cancellation_reason_key: 'customer_request' });
    const oldStillWon = sale({ sale_date: day });
    const otherDay = sale({ sale_date: '2020-06-18' });
    seed([won, old, oldStillWon, otherDay], [left(old.id, win.to + 'T06:00:00+00:00')], { outgoing_links: [link] });
    const spy = answer();
    try {
      const r = await H.pushSalesToHrms();
      expect(r.late).toEqual({ windows: 1, sent: 2, cancelled: 1 });
      const sent = bodies(spy);
      expect(sent).toHaveLength(2);
      expect(sent[0].window).toEqual(win);
      expect(sent[1].window).toEqual({ from: day, to: day });
      const items = byRef(sent[1].items);
      expect(Object.keys(items).sort()).toEqual([old.id, oldStillWon.id].sort());
      expect(items[old.id].cancelledOn).toBe(win.to);
      expect(items[oldStillWon.id].cancelledOn).toBeNull();
      for (const b of sent) for (const i of b.items) expect(i.saleDate >= b.window.from && i.saleDate <= b.window.to).toBe(true);
    } finally { spy.mockRestore(); }
  });
});
