/*
 * A dialer box's own database, READ ONLY.
 *
 * The login is typed in at Admin -> VICIdial -> Dialer boxes (mig 383) and lives
 * on the box row. Nothing here ever writes: `query()` refuses any statement that
 * is not a single SELECT / SHOW, and `testConnection()` reads the login's own
 * grants and says so when the dialer admin handed out more than SELECT.
 *
 * One short-lived connection per call -- no pool. A dialer is a live phone
 * system; an idle pool of connections held open against it is a cost with no
 * benefit for the few reads the CRM makes.
 */
const CONNECT_MS = 8000;
const QUERY_MS = 20000;

const dbConfigOf = (box) => {
  if (!box || !box.db_host || !box.db_user) return null;
  return {
    host: String(box.db_host).trim(),
    port: parseInt(box.db_port, 10) || 3306,
    user: String(box.db_user).trim(),
    password: box.db_pass || '',
    database: String(box.db_name || 'asterisk').trim(),
  };
};

// One statement, and only a read. The dialer login should be SELECT-only too;
// this is the second lock, for the day it is not.
const isReadOnlySql = (sql) => {
  const s = String(sql || '').trim().replace(/;\s*$/, '');
  if (!s || s.includes(';')) return false;
  return /^(select|show)\b/i.test(s) && !/\binto\s+(outfile|dumpfile)\b/i.test(s);
};

// What a grant line lets the login do beyond reading.
const WRITE_PRIVS = /\b(ALL PRIVILEGES|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|GRANT OPTION|FILE|SUPER|TRUNCATE|EXECUTE|TRIGGER|INDEX|RELOAD|SHUTDOWN)\b/i;
const grantsAreReadOnly = (lines) => !(lines || []).some(l => {
  const priv = String(l).replace(/^GRANT\s+/i, '').split(/\s+ON\s+/i)[0];
  return WRITE_PRIVS.test(priv) || /WITH GRANT OPTION/i.test(String(l));
});

async function connect(box) {
  const cfg = dbConfigOf(box);
  if (!cfg) throw new Error('No database login saved for this dialer');
  const mysql = require('mysql2/promise');      // lazy: only loaded when a box has a login
  return mysql.createConnection({ ...cfg, connectTimeout: CONNECT_MS, multipleStatements: false, dateStrings: true });
}

async function query(box, sql, params = []) {
  if (!isReadOnlySql(sql)) throw new Error('Only a single SELECT is allowed on a dialer database');
  const conn = await connect(box);
  try {
    const [rows] = await conn.query({ sql, timeout: QUERY_MS }, params);
    return rows;
  } finally { conn.end().catch(() => {}); }
}

// Plain words for the errors an operator actually meets.
const explain = (e) => {
  const c = e && e.code;
  if (c === 'ETIMEDOUT' || c === 'ECONNREFUSED' || c === 'EHOSTUNREACH' || /connect ETIMEDOUT|timeout/i.test(e.message || '')) {
    return 'Could not reach the database. Check the host and port, and that the dialer allows this server\'s IP on that port.';
  }
  if (c === 'ENOTFOUND') return 'That host name does not exist.';
  if (c === 'ER_ACCESS_DENIED_ERROR') return 'The dialer refused the user or password (or this server\'s IP is not allowed for that user).';
  if (c === 'ER_DBACCESS_DENIED_ERROR' || c === 'ER_BAD_DB_ERROR') return 'Connected, but that user cannot open the database name given.';
  if (c === 'ER_HOST_NOT_PRIVILEGED' || c === 'ER_HOST_IS_BLOCKED') return 'The dialer does not allow connections from this server\'s IP.';
  return (e && e.message) || 'Connection failed';
};

// Connect, prove it reads, and report what the login may do.
async function testConnection(box) {
  const out = { ok: false, read_only: null, version: null, tables: null, message: '' };
  let conn;
  try {
    conn = await connect(box);
    const [[v]] = await conn.query({ sql: 'SELECT VERSION() AS v', timeout: QUERY_MS });
    out.version = v && v.v;
    const [grants] = await conn.query({ sql: 'SHOW GRANTS', timeout: QUERY_MS });
    out.read_only = grantsAreReadOnly(grants.map(g => Object.values(g)[0]));
    // The tables the CRM reads. A missing one means the wrong database name.
    const need = ['vicidial_users', 'vicidial_agent_log', 'vicidial_log', 'vicidial_closer_log', 'vicidial_list'];
    const [have] = await conn.query({ sql: 'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN (?)', timeout: QUERY_MS }, [need]);
    const got = new Set(have.map(r => String(r.t || r.T || r.TABLE_NAME).toLowerCase()));
    out.tables = { found: need.filter(t => got.has(t)), missing: need.filter(t => !got.has(t)) };
    out.ok = out.tables.missing.length === 0;
    out.message = !out.ok
      ? `Connected, but this is not a VICIdial database: ${out.tables.missing.join(', ')} not found.`
      : out.read_only ? 'Connected, read-only.'
      : 'Connected, but this login can do more than read. Ask the dialer admin for a SELECT-only user.';
  } catch (e) {
    out.message = explain(e);
  } finally { if (conn) conn.end().catch(() => {}); }
  return out;
}

module.exports = { dbConfigOf, isReadOnlySql, grantsAreReadOnly, query, testConnection, explain };
