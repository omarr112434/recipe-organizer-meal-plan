// Connection pool to the ingredients database, logged in as ingredients_app (least privilege:
// it can't change units, can't edit/delete the import log, can't create/drop tables).
const { Pool } = require('pg');
const config = require('../../../src/shared/config');
const { AppError, fromDbError } = require('../../../auth/backend/errors');
const log = require('../../../src/shared/log');

const pool = new Pool({
  connectionString: config.ingredientsDatabaseUrl, // sslmode=verify-full: encrypted, and Neon's certificate is checked
  max: 5,                        // DoS: at most 5 connections from each copy of the app
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000, // DoS: don't wait forever for a free connection
  statement_timeout: 5000        // DoS: a slow query is stopped after 5 s (the database user has the same limit)
});

// a dropped connection must not crash the whole server
pool.on('error', (error) => {
  log.error({ msg: 'ingredients db pool error', code: error.code });
});

// Database errors -> safe messages (no table names or SQL reach the user).
function safeError(error) {
  if (error instanceof AppError) return error;
  // 23001 = the database refused to delete a locked ingredient (trigger in 003_admin.sql)
  if (error.code === '23001') return new AppError(409, 'LOCKED', 'This ingredient is used by other parts of the app and cannot be deleted.');
  return fromDbError(error) || error;
}

// SQL INJECTION: every query uses $1, $2... parameters. User text is sent separately from the
// SQL, so it is always treated as data and can never become part of the command.
async function query(text, params = []) {
  try {
    return await pool.query(text, params);
  } catch (error) {
    throw safeError(error);
  }
}

// All-or-nothing: a change and its audit row are saved together, or neither is
// (no change can happen without its record in the audit log).
async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw safeError(error);
  } finally {
    client.release();
  }
}

module.exports = { query, withTransaction, pool };
