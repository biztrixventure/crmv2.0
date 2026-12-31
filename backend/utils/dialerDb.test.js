const { dbConfigOf, isReadOnlySql, grantsAreReadOnly } = require('./dialerDb');

describe('dialer database: read only', () => {
  test('only a single SELECT or SHOW passes', () => {
    expect(isReadOnlySql('SELECT 1')).toBe(true);
    expect(isReadOnlySql('  select user from vicidial_users;')).toBe(true);
    expect(isReadOnlySql('SHOW GRANTS')).toBe(true);
    expect(isReadOnlySql('UPDATE vicidial_list SET status = 1')).toBe(false);
    expect(isReadOnlySql('DELETE FROM vicidial_log')).toBe(false);
    expect(isReadOnlySql('SELECT 1; DROP TABLE vicidial_log')).toBe(false);
    expect(isReadOnlySql("SELECT * FROM vicidial_users INTO OUTFILE '/tmp/x'")).toBe(false);
    expect(isReadOnlySql('')).toBe(false);
  });

  test('grants: SELECT and USAGE are read-only, anything more is not', () => {
    expect(grantsAreReadOnly(["GRANT USAGE ON *.* TO 'crm'@'1.2.3.4'", "GRANT SELECT ON `asterisk`.* TO 'crm'@'1.2.3.4'"])).toBe(true);
    expect(grantsAreReadOnly(["GRANT SELECT, SHOW VIEW ON `asterisk`.* TO 'crm'@'%'"])).toBe(true);
    expect(grantsAreReadOnly(["GRANT ALL PRIVILEGES ON *.* TO 'cron'@'%'"])).toBe(false);
    expect(grantsAreReadOnly(["GRANT SELECT, INSERT, UPDATE ON `asterisk`.* TO 'crm'@'%'"])).toBe(false);
    expect(grantsAreReadOnly(["GRANT SELECT ON `asterisk`.* TO 'crm'@'%' WITH GRANT OPTION"])).toBe(false);
  });

  test('a box with no login has no config; defaults fill the rest', () => {
    expect(dbConfigOf({ db_host: '', db_user: 'x' })).toBeNull();
    expect(dbConfigOf(null)).toBeNull();
    expect(dbConfigOf({ db_host: ' 10.0.0.5 ', db_user: 'crm', db_pass: 'p' }))
      .toEqual({ host: '10.0.0.5', port: 3306, user: 'crm', password: 'p', database: 'asterisk' });
  });
});
