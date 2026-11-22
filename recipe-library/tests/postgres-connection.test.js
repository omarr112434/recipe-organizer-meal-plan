// What the Neon store does when the network connection drops (seen once on Floci: a PATCH hung, then 503).
// Uses a fake pool, so it runs without a database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../../backend/tests/helpers'); // test settings (silent logs) before the store loads
const { create } = require('../backend/repository/postgres');

// A fake pg pool: each connect() gives a client; `plan` says which SQL fails on which connection.
function fakePool(plan) {
  const log = { connects: 0, released: [] };
  const pool = {
    on() {},
    async connect() {
      log.connects += 1;
      const n = log.connects;
      return {
        async query(sql) {
          const failure = plan(n, sql);
          if (failure) throw failure;
          if (/^SELECT r\.id|FROM recipes r/.test(sql.trim())) return { rows: [], rowCount: 0 };
          return { rows: [], rowCount: 0 };
        },
        release(error) {
          log.released.push(error ? 'destroyed' : 'reused');
        }
      };
    }
  };
  return { pool, log };
}

const timeout = () => Object.assign(new Error('Query read timeout'), {}); // pg client error: no SQLSTATE

test('C01 connection drops before the save: tried once more on a fresh connection, broken one thrown away', async () => {
  const { pool, log } = fakePool((n, sql) => (n === 1 && /FROM recipes r WHERE/.test(sql) ? timeout() : null));
  const repo = create({ pool });
  const found = await repo.findRecipe('user-1', '00000000-0000-4000-8000-000000000000');
  assert.equal(found, null, 'the second try answered');
  assert.equal(log.connects, 2);
  assert.deepEqual(log.released, ['destroyed', 'reused']);
});

test('C02 connection drops during COMMIT: NOT retried (it may be saved already) -> 503', async () => {
  const { pool, log } = fakePool((n, sql) => (sql === 'COMMIT' ? timeout() : null));
  const repo = create({ pool });
  await assert.rejects(() => repo.deleteRecipe('user-1', '00000000-0000-4000-8000-000000000000'), (error) => {
    assert.equal(error.status, 503);
    return true;
  });
  assert.equal(log.connects, 1, 'no second try after the commit was sent');
  assert.deepEqual(log.released, ['destroyed']);
});

test('C03 two drops in a row -> 503 with the safe message, both connections thrown away', async () => {
  const { pool, log } = fakePool((n, sql) => (/FROM recipes r WHERE/.test(sql) ? timeout() : null));
  const repo = create({ pool });
  await assert.rejects(() => repo.findRecipe('user-1', '00000000-0000-4000-8000-000000000000'), (error) => {
    assert.equal(error.status, 503);
    assert.doesNotMatch(error.message, /Query read timeout/);
    return true;
  });
  assert.equal(log.connects, 2);
  assert.deepEqual(log.released, ['destroyed', 'destroyed']);
});

test('C04 a normal database refusal (bad value) is not retried and the connection is reused', async () => {
  const bad = Object.assign(new Error('invalid input'), { code: '22P02' });
  const { pool, log } = fakePool((n, sql) => (/FROM recipes r WHERE/.test(sql) ? bad : null));
  const repo = create({ pool });
  await assert.rejects(() => repo.findRecipe('user-1', '00000000-0000-4000-8000-000000000000'), (error) => error.status === 400);
  assert.equal(log.connects, 1);
  assert.deepEqual(log.released, ['reused']);
});
