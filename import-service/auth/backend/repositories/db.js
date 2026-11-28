// Connection pool to the auth database, logged in as auth_app (least privilege: it can't create,
// drop or wipe tables, and can only ADD rows to the security log; see auth/db/001_init.sql).
const { Pool } = require('pg');
const config = require('../../../src/shared/config');
const { fromDbError } = require('../errors');
const log = require('../../../src/shared/log');

const pool = new Pool({
  connectionString: config.authDatabaseUrl, // sslmode=verify-full: encrypted, and Neon's certificate is checked
  max: 5,                         // DoS: at most 5 connections from each copy of the app
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000   // DoS: don't wait forever for a free connection
});

// a dropped connection must not crash the whole server
pool.on('error', (error) => {
  log.error({ msg: 'auth db pool error', code: error.code });
});

// SQL INJECTION: every query uses $1, $2... parameters. User text is sent separately from the
// SQL, so it is always treated as data and can never become part of the command.
async function query(text, params = []) {
  try {
    return await pool.query(text, params);
  } catch (error) {
    throw fromDbError(error) || error; // safe message: no table names or SQL reach the user
  }
}

// All-or-nothing: either every statement in work() is saved, or none is (e.g. a sign-up code is
// used AND the account activated together; two admins can't remove the last admin at once).
async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw fromDbError(error) || error;
  } finally {
    client.release();
  }
}

module.exports = { query, withTransaction, pool };
