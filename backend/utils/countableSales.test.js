jest.mock('../config/database', () => {
  const fake = require('../testing/supabaseFake');
  return { supabaseAdmin: fake.admin, supabaseClient: fake.client };
});
const fs = require('fs');
const path = require('path');
const { isSuperseded, excludeSuperseded, countableSales } = require('./countableSales');

describe('isSuperseded', () => {
  test('a stamp means replaced; no stamp, null or no row means not', () => {
    expect(isSuperseded({ superseded_at: '2026-12-29T20:11:06Z' })).toBe(true);
    expect(isSuperseded({ superseded_at: null })).toBe(false);
    expect(isSuperseded({})).toBe(false);
    expect(isSuperseded(null)).toBe(false);
  });
});

describe('the query filter', () => {
  // Records every call, so the test can see exactly what was asked of the database.
  const spy = () => {
    const calls = [];
    const q = new Proxy({}, { get: (_, name) => (...args) => { calls.push([name, ...args]); return q; } });
    return { q, calls };
  };
  test('excludeSuperseded asks for superseded_at IS NULL and nothing else', () => {
    const { q, calls } = spy();
    excludeSuperseded(q);
    expect(calls).toEqual([['is', 'superseded_at', null]]);
  });
  test('countableSales leaves out post-dates AND replaced policies', () => {
    const { q, calls } = spy();
    countableSales(q);
    expect(calls).toContainEqual(['is', 'superseded_at', null]);
    expect(calls.some(c => c[0] === 'or' && /closer_disposition/.test(c[1]))).toBe(true);
  });
  test('it adds no status filter: cancelled and in-review sales are counted as before', () => {
    const { q, calls } = spy();
    countableSales(q);
    expect(calls.some(c => c[1] === 'status')).toBe(false);
  });
});

describe('on rows', () => {
  const fake = require('../testing/supabaseFake');
  test('one deal keyed twice counts once; cancelled and in-review rows stay', async () => {
    fake.reset();
    await fake.admin.from('sales').insert([
      { id: 'old', status: 'closed_won', superseded_at: '2026-12-29T20:11:06Z', closer_disposition: 'Sale' },
      { id: 'new', status: 'closed_won', superseded_at: null, closer_disposition: 'Sale' },
      { id: 'cancelled', status: 'cancelled', superseded_at: null, closer_disposition: 'Sale' },
      { id: 'review', status: 'pending_review', closer_disposition: null },
      { id: 'old-cancelled', status: 'cancelled', superseded_at: '2026-10-02T00:00:00Z', closer_disposition: 'Sale' },
    ]);
    const { data } = await countableSales(fake.admin.from('sales').select('id'));
    expect(data.map(r => r.id).sort()).toEqual(['cancelled', 'new', 'review']);
  });
});

// Every counter must go through the helper. A new sales read in one of these
// files that uses excludePostDate alone brings the double count back.
describe('the counters use it', () => {
  const root = path.join(__dirname, '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\/.*$/gm, '');
  test.each([
    'routes/stats.js', 'utils/quotaMetrics.js', 'utils/teamMetrics.js',
    'utils/spiffMetrics.js', 'utils/dailyPerformance.js',
  ])('%s reads sales only through countableSales', (f) => {
    const src = read(f);
    expect(src).toMatch(/countableSales\(/);
    expect(src).not.toMatch(/excludePostDate\(/);
  });
  test('the compliance company report and the admin company overview use it', () => {
    expect(read('routes/compliance.js')).toMatch(/bySaleDate\(countableSales\(sq\)\)/);
    expect(read('routes/companies.js')).not.toMatch(/excludePostDate\(/);
  });
  test('mig 380 applies the same test in SQL', () => {
    const sql = fs.readFileSync(path.join(root, 'migrations/380_superseded_not_counted.sql'), 'utf8');
    expect(sql).toMatch(/app_company_agent_report/);
    expect(sql).toMatch(/compliance_company_kpis/);
    expect(sql).toMatch(/superseded_at IS NULL/);
  });
});
