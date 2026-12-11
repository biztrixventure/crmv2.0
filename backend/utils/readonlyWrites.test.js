const { matchWrite, sanitizeWrites, ALL_KEYS } = require('./readonlyWrites');

describe('readonlyWrites.matchWrite', () => {
  test('a read needs no grant', () => {
    expect(matchWrite('GET', '/api/sales/abc')).toBeNull();
  });
  test('create / edit is "change", DELETE is "delete"', () => {
    expect(matchWrite('POST', '/api/sales')).toMatchObject({ key: 'sales.change' });
    expect(matchWrite('PUT', '/api/companies/1')).toMatchObject({ key: 'companies.change' });
    expect(matchWrite('DELETE', '/api/companies/1')).toMatchObject({ key: 'companies.delete' });
    expect(matchWrite('delete', '/api/users/1?x=1')).toMatchObject({ key: 'users.delete' });
  });
  test('a delete done with POST is still a delete', () => {
    expect(matchWrite('POST', '/api/uploads/batches/9/delete')).toMatchObject({ key: 'uploads.delete' });
    expect(matchWrite('POST', '/api/sales/bulk-delete')).toMatchObject({ key: 'sales.delete' });
  });
  test('the longest prefix wins', () => {
    expect(matchWrite('POST', '/api/compliance/sales/bulk-status')).toMatchObject({ key: 'sales.change' });
    expect(matchWrite('POST', '/api/chat/admin/broadcast')).toMatchObject({ key: 'chat.change' });
  });
  test('a path in no area can never be granted', () => {
    for (const p of ['/api/readonly-admins/x/writes', '/api/ip-access/rules', '/api/egress/limits',
      '/api/connections/keys', '/api/dialer-admin/accounts', '/api/data-cleanup/apply', '/api/payouts/1',
      '/api/branding', '/api/chat/conversations/1/messages', '/api/salesx']) {
      expect(matchWrite('POST', p)).toBeNull();
    }
  });
  test('dangerous paths inside an area stay closed', () => {
    expect(matchWrite('POST', '/api/users/abc/impersonate')).toBeNull();
    expect(matchWrite('PUT', '/api/users/abc/overrides')).toBeNull();
    expect(matchWrite('PUT', '/api/users/tool-access/abc')).toBeNull();
    expect(matchWrite('POST', '/api/sales/abc/card-confirmation/reveal')).toBeNull();
    expect(matchWrite('POST', '/api/support/policies/abc/card/reveal')).toBeNull();
  });
});

describe('readonlyWrites.sanitizeWrites', () => {
  test('keeps known keys only, deduped', () => {
    expect(sanitizeWrites(['sales.delete', 'sales.delete', 'nope.change', 5, 'users.change']))
      .toEqual(['sales.delete', 'users.change']);
  });
  test('anything that is not a list grants nothing', () => {
    expect(sanitizeWrites(null)).toEqual([]);
    expect(sanitizeWrites({ 'sales.delete': true })).toEqual([]);
    expect(sanitizeWrites('sales.delete')).toEqual([]);
  });
  test('every area has both kinds', () => {
    expect(ALL_KEYS.length % 2).toBe(0);
    expect(ALL_KEYS).toContain('companies.delete');
  });
});
