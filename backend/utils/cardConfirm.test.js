// Pure rules of the card confirmation (mig 367): what is accepted, who may
// read it, and that a sealed number only opens on its own sale.
jest.mock('../config/database', () => ({ supabaseAdmin: {} }));
jest.mock('./logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));

const crypto = require('crypto');
const cc = require('./cardConfirm');

const NOW = new Date('2026-12-08T15:00:00Z');
const good = (over = {}) => ({
  name_same: true, billing_same: true,
  card_number: '4242 4242 4242 4242', exp_month: '12', exp_year: '27', ...over,
});

describe('clean', () => {
  test('accepts a full answer and keeps only digits', () => {
    const r = cc.clean(good(), NOW);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({
      name_same: true, name_on_card: null, billing_same: true, billing_address: null,
      number: '4242424242424242', last4: '4242', brand: 'Visa', exp_month: 12, exp_year: 2027,
    });
  });

  test('both questions must be answered, either way', () => {
    expect(cc.clean(good({ name_same: undefined }), NOW).ok).toBe(false);
    expect(cc.clean(good({ billing_same: '' }), NOW).ok).toBe(false);
    expect(cc.clean(good({ name_same: false, name_on_card: 'Jane Roe' }), NOW).value.name_on_card).toBe('Jane Roe');
  });

  test('"not the same" needs the other value', () => {
    expect(cc.clean(good({ name_same: false }), NOW).ok).toBe(false);
    expect(cc.clean(good({ billing_same: false, billing_address: 'x' }), NOW).ok).toBe(false);
    const r = cc.clean(good({ billing_same: false, billing_address: '12 Main St, Austin TX 78701' }), NOW);
    expect(r.value.billing_address).toBe('12 Main St, Austin TX 78701');
  });

  test('a value typed for "same" is dropped', () => {
    const r = cc.clean(good({ name_on_card: 'Someone Else', billing_address: 'Elsewhere 123' }), NOW);
    expect(r.value.name_on_card).toBeNull();
    expect(r.value.billing_address).toBeNull();
  });

  test('refuses a bad number', () => {
    expect(cc.clean(good({ card_number: '4242 4242 4242 4241' }), NOW).ok).toBe(false);
    expect(cc.clean(good({ card_number: '4242' }), NOW).ok).toBe(false);
    expect(cc.clean(good({ card_number: '' }), NOW).ok).toBe(false);
  });

  test('expiry: this month is good, last month is not', () => {
    expect(cc.clean(good({ exp_month: 12, exp_year: 2026 }), NOW).ok).toBe(true);
    expect(cc.clean(good({ exp_month: 11, exp_year: 2026 }), NOW).ok).toBe(false);
    expect(cc.clean(good({ exp_month: 13, exp_year: 2027 }), NOW).ok).toBe(false);
    // Evening of the last day in the US is already next month in UTC.
    expect(cc.clean(good({ exp_month: 11, exp_year: 2026 }), new Date('2026-12-01T03:00:00Z')).ok).toBe(true);
  });

  test('a CVV is refused, whatever the key is called', () => {
    expect(cc.clean(good({ cvv: '123' }), NOW).ok).toBe(false);
    expect(cc.clean(good({ security_code: '123' }), NOW).ok).toBe(false);
  });

  test('a card number hidden in the free text is refused', () => {
    expect(cc.clean(good({ name_same: false, name_on_card: 'Jane 4242 4242 4242 4242' }), NOW).ok).toBe(false);
    expect(cc.clean(good({ billing_same: false, billing_address: '4242424242424242 Main St' }), NOW).ok).toBe(false);
  });

  test('nothing sent is refused', () => {
    expect(cc.clean(null, NOW).ok).toBe(false);
    expect(cc.clean([], NOW).ok).toBe(false);
  });
});

describe('canView', () => {
  test('compliance, support and superadmin only', () => {
    expect(cc.canView('superadmin')).toBe(true);
    expect(cc.canView('compliance_manager')).toBe(true);
    expect(cc.canView('support_agent')).toBe(true);
    expect(cc.canView('company_admin', { supportManager: true })).toBe(true);
  });
  test('never the people who key sales, and not readonly', () => {
    ['closer', 'closer_manager', 'fronter', 'company_admin', 'operations_manager', 'readonly_admin', undefined]
      .forEach((r) => expect(cc.canView(r)).toBe(false));
  });
});

describe('seal / open', () => {
  const key = crypto.randomBytes(32);
  test('round trip', () => {
    const s = cc.seal('4242424242424242', 'sale-1', key);
    expect(s).not.toContain('4242424242424242');
    expect(cc.open(s, 'sale-1', key)).toBe('4242424242424242');
  });
  test('a ciphertext moved to another sale does not open', () => {
    const s = cc.seal('4242424242424242', 'sale-1', key);
    expect(() => cc.open(s, 'sale-2', key)).toThrow();
  });
  test('the wrong key does not open', () => {
    const s = cc.seal('4242424242424242', 'sale-1', key);
    expect(() => cc.open(s, 'sale-1', crypto.randomBytes(32))).toThrow();
  });
  test('two seals of one number differ', () => {
    expect(cc.seal('4242424242424242', 'sale-1', key)).not.toBe(cc.seal('4242424242424242', 'sale-1', key));
  });
});
