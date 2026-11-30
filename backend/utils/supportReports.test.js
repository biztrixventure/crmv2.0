// Pure rules of the support desk's report uploads (mig 361). No database.
jest.mock('../config/database', () => ({ supabaseAdmin: {} }));
const sr = require('./supportReports');
const fm = require('./firstMonthly');

describe('report detection', () => {
  test('named by its columns, never by the file name', () => {
    expect(sr.detectKind([{ 'Policy Number': 'A1', 'Approval Status': 'APPROVED', 'Transaction Date': '2026-11-27' }])).toBe('payment');
    expect(sr.detectKind([{ 'Policy Number': 'A1', DAYSDELINQUENT: 3 }])).toBe('delinquent');
    expect(sr.detectKind([{ 'Approval Status': 'APPROVED', 'Transaction Date': '2026-11-27' }])).toBeNull();
    expect(sr.detectKind([])).toBeNull();
  });
});

describe('dates', () => {
  test('every shape a spreadsheet sends', () => {
    expect(sr.toDay('2026-11-27')).toBe('2026-11-27');
    expect(sr.toDay('2026-11-27 02:00:00.000')).toBe('2026-11-27');
    expect(sr.toDay('2026-10-27 03:00:00.000 -0500')).toBe('2026-10-27');
    expect(sr.toDay('11/5/2026')).toBe('2026-11-05');
    expect(sr.toDay(46353)).toBe('2026-11-27');
    expect(sr.toDay('')).toBeNull();
    expect(sr.toDay('soon')).toBeNull();
  });
});

describe('parsing', () => {
  test('payment row: trimmed, typed, last four digits kept', () => {
    const [r] = sr.parsePayment([{
      'Policy Number': ' aabcp000089 ', 'Account Number': '\t20261030368845', 'Payment Amount': '$1,144.38',
      'Transaction Date': '2026-11-27', 'Approval Status': 'declined', 'Decline Code': 110, 'Decline Reason': 'Insufficient Funds',
      'Credit Card Last4': '0394', 'Payments Made': '0',
    }]);
    expect(r).toMatchObject({ policy_number: 'AABCP000089', account_number: '20261030368845', amount: 1144.38, txn_date: '2026-11-27', approval_status: 'DECLINED', decline_code: '110', payments_made: 0 });
    expect(r.card_last4).toBe('0394');
  });
  test('a spreadsheet number is padded back to four; a full card number is refused', () => {
    const one = (v) => sr.parsePayment([{ 'Policy Number': 'A', 'Transaction Date': '2026-11-27', 'Credit Card Last4': v }])[0].card_last4;
    expect(one(394)).toBe('0394');
    expect(one('')).toBe('');
    expect(one('4111111111111111')).toBe('');
    expect(one('41111')).toBe('');
  });
  test('a row with no policy number or no date is dropped', () => {
    expect(sr.parsePayment([{ 'Policy Number': '', 'Transaction Date': '2026-11-27' }, { 'Policy Number': 'A', 'Transaction Date': '' }])).toHaveLength(0);
  });
  test('delinquent: one row per policy', () => {
    const rows = sr.parseDelinquent([
      { 'Policy Number': 'A1', DAYSDELINQUENT: 2, NextDueDate: '2026-11-27 02:00:00.000', 'Current Due Amount': 136.48 },
      { 'Policy Number': 'a1', DAYSDELINQUENT: 5 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].days_delinquent).toBe(5);
  });
});

describe('1st Monthly Status from a report', () => {
  const t = (o) => ({ amount: 100, payments_made: 0, ...o });
  test('reason text finds its key', () => {
    expect(fm.finalKeyFromFile('APPROVED', 'Approved')).toBe('approved');
    expect(fm.finalKeyFromFile('DECLINED', 'Hard Decline - Processor level recycling complete')).toBe('hard_decline');
    expect(fm.finalKeyFromFile('reverse', 'Refund Request REF000154657 of amount: 162.50')).toBe('refund_request');
    expect(fm.finalKeyFromFile('DECLINED', 'Something new')).toBe('other');
  });
  test('money in beats a later decline', () => {
    const v = sr.firstMonthlyVerdict([
      t({ txn_date: '2026-11-20', approval_status: 'APPROVED', decline_reason: 'Approved', payments_made: 1 }),
      t({ txn_date: '2026-11-25', approval_status: 'DECLINED', decline_reason: 'Insufficient Funds' }),
    ]);
    expect(v.result).toBe('approved');
  });
  test('otherwise the latest decline', () => {
    const v = sr.firstMonthlyVerdict([
      t({ txn_date: '2026-11-20', approval_status: 'DECLINED', decline_code: '349', decline_reason: 'Do Not Honor' }),
      t({ txn_date: '2026-11-25', approval_status: 'DECLINED', decline_code: '110', decline_reason: 'Insufficient Funds' }),
    ]);
    expect(v.result).toBe('insufficient_funds');
    expect(v.note).toBe('From report: 110 Insufficient Funds, $100.00 on 2026-11-25');
  });
  test('a later monthly payment says nothing about the first', () => {
    expect(sr.firstMonthlyVerdict([t({ txn_date: '2026-11-20', approval_status: 'APPROVED', payments_made: 3 })])).toBeNull();
  });
  test('an approved payment makes the calls still to come N/A', () => {
    const s = fm.stepStates('2026-11-30', { final: { result: 'approved' } }, '2026-11-24', 'closed_won');
    expect(fm.STEPS.map(k => s[k].state)).toEqual(['na', 'na', 'na', 'done']);
    const d = fm.stepStates('2026-11-30', { final: { result: 'insufficient_funds' } }, '2026-11-24', 'closed_won');
    expect(d.fu1.state).toBe('due');
  });
  test('a status saved before the list changed keeps its wording', () => {
    expect(fm.labelOf('final', 'authorized')).toBe('Authorized / Paid');
    expect(fm.validResult('final', 'authorized')).toBe(false);
  });
});
