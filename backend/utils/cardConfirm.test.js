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

describe('clean: payment modes (mig 368)', () => {
  test('no kind sent is a card (browsers on the previous build)', () => {
    expect(cc.clean(good(), NOW).value).toMatchObject({ kind: 'card', method_key: 'card', method_label: 'Card' });
  });

  test('bank: routing + account, no billing question, no expiry', () => {
    const r = cc.clean({ kind: 'bank', method: 'bank', method_label: 'Bank account', name_same: true,
      routing_number: '021000021', account_number: '000123456789' }, NOW);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({
      kind: 'bank', routing_number: '021000021', number: '000123456789', last4: '6789',
      billing_same: null, exp_month: null, exp_year: null, brand: null,
    });
  });

  test('bank: a bad routing number or a short account is refused', () => {
    const bank = (over) => cc.clean({ kind: 'bank', name_same: true, routing_number: '021000021', account_number: '123456', ...over }, NOW);
    expect(bank({ routing_number: '021000022' }).ok).toBe(false);
    expect(bank({ routing_number: '12345678' }).ok).toBe(false);
    expect(bank({ routing_number: '000000000' }).ok).toBe(false);
    expect(bank({ account_number: '123' }).ok).toBe(false);
    expect(bank({}).ok).toBe(true);
  });

  test('other: typed details, nothing locked', () => {
    const r = cc.clean({ kind: 'other', method: 'cheque', method_label: 'Cheque', name_same: false, name_on_card: 'Jane Roe',
      payment_details: 'Cheque no. 1042' }, NOW);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ kind: 'other', method_key: 'cheque', method_label: 'Cheque', number: null, last4: null, payment_details: 'Cheque no. 1042' });
  });

  test('other: needs details, and never a card number in them', () => {
    expect(cc.clean({ kind: 'other', name_same: true, payment_details: '' }, NOW).ok).toBe(false);
    expect(cc.clean({ kind: 'other', name_same: true, payment_details: 'card 4242 4242 4242 4242' }, NOW).ok).toBe(false);
  });

  test('an unknown kind is refused', () => {
    expect(cc.clean(good({ kind: 'crypto' }), NOW).ok).toBe(false);
  });
});

describe('clean: "No, nothing to enter" (mig 369)', () => {
  test('records the mode and nothing else', () => {
    const r = cc.clean({ kind: 'card', method: 'card', method_label: 'Card', number_given: false }, NOW);
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({
      kind: 'card', method_key: 'card', number_given: false,
      name_same: null, number: null, last4: null, exp_month: null, billing_same: null,
    });
  });
  test('a number sent along with "No" is dropped, not stored', () => {
    const r = cc.clean(good({ number_given: false }), NOW);
    expect(r.value.number).toBeNull();
    expect(r.value.last4).toBeNull();
  });
  test('a full answer says number_given true', () => {
    expect(cc.clean(good(), NOW).value.number_given).toBe(true);
  });
  test('any mode can answer No, and a CVV is still refused', () => {
    expect(cc.clean({ kind: 'other', method: 'cheque', number_given: false }, NOW).value)
      .toMatchObject({ kind: 'other', method_key: 'cheque', number_given: false, payment_details: null });
    expect(cc.clean({ kind: 'card', number_given: false, cvv: '123' }, NOW).ok).toBe(false);
  });
  test('maySkip: not a mode marked "must be entered", not one switched off', () => {
    const cfg = cc.settings({ enabled: true, methods: [
      { key: 'card', label: 'Card', kind: 'card', optional: true },
      { key: 'bank', label: 'Bank account', kind: 'bank', optional: false },
      { key: 'old_card', label: 'Old card', kind: 'card', optional: true, enabled: false },
    ] });
    const no = (method, kind) => cc.clean({ kind, method, number_given: false }, NOW).value;
    expect(cc.maySkip(cfg, no('card', 'card'))).toBe(true);
    expect(cc.maySkip(cfg, no('bank', 'bank'))).toBe(false);
    expect(cc.maySkip(cfg, no('old_card', 'card'))).toBe(false);
    expect(cc.maySkip(cc.settings(null), no('card', 'card'))).toBe(true);
    expect(cc.maySkip(cfg, no('unknown', 'card'))).toBe(false);
    expect(cc.maySkip(cfg, cc.clean(good(), NOW).value)).toBe(true);
  });
});

describe('settings', () => {
  test('never saved, or unreadable: ON with card + bank', () => {
    [null, undefined, 'x', [], 5].forEach((raw) => {
      const s = cc.settings(raw);
      expect(s.enabled).toBe(true);
      expect(s.methods.map((m) => m.key)).toEqual(['card', 'bank']);
    });
  });
  test('switched off', () => {
    expect(cc.settings({ enabled: false }).enabled).toBe(false);
  });
  test('on with every mode off is OFF', () => {
    const s = cc.settings({ enabled: true, methods: [{ key: 'card', label: 'Card', kind: 'card', enabled: false }] });
    expect(s.enabled).toBe(false);
  });
  test('custom modes: key from the label, unknown kind reads as other, duplicates dropped', () => {
    const s = cc.settings({ enabled: true, methods: [
      { label: 'Money Order', kind: 'weird' }, { key: 'money_order', label: 'Again', kind: 'other' }, { label: '' },
    ] });
    expect(s.methods).toEqual([{ key: 'money_order', label: 'Money Order', kind: 'other', enabled: true, optional: true }]);
  });
  test('optional: every mode, unless saved as a literal false', () => {
    const s = cc.settings({ enabled: true, methods: [
      { key: 'card', label: 'Card', kind: 'card' },
      { key: 'bank', label: 'Bank account', kind: 'bank', optional: false },
      { key: 'cheque', label: 'Cheque', kind: 'other', optional: true },
    ] });
    expect(s.methods.map((m) => m.optional)).toEqual([true, false, true]);
    expect(cc.settings(null).methods.every((m) => m.optional === true)).toBe(true);
  });
  test('an empty list falls back to the defaults', () => {
    expect(cc.settings({ enabled: true, methods: [] }).methods.map((m) => m.key)).toEqual(['card', 'bank']);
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
