// 1b: connection pool to the auth database (as auth_app)

const { Pool } = require('pg');
const config = require('../../../src/shared/config');
const { fromDbError } = require('../errors');
const log = require('../../../src/shared/log');

const pool = new Pool({
  connectionString: config.authDatabaseUrl, 
  max: 5,                                  
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000
});


pool.on('error', (error) => {
    log.error({ msg: 'auth db pool error', code: error.code });
});


async function query(text, params = []) {
  try {
    return await pool.query(text, params);
  } catch (error) {
    throw fromDbError(error) || error;
  }
};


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
};

module.exports = { query, withTransaction, pool };