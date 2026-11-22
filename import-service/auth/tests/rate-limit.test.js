// Proves the per-IP limit on sign-up (normal value: 10 per 15 minutes).
// Uses invalid bodies on purpose, so nothing is ever written to the database.
const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');

test('T18 11th sign-up from one IP within 15 min -> 429 RATE_LIMITED with Retry-After', async () => {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/auth/register`;
  const send = () => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'not-an-email' }) // rejected with 400, never reaches the DB
  });

  try {
    for (let i = 1; i <= 10; i += 1) {
      assert.strictEqual((await send()).status, 400, `request ${i} should still be allowed`);
    }
    const blocked = await send();
    assert.strictEqual(blocked.status, 429);
    assert.strictEqual((await blocked.json()).error.code, 'RATE_LIMITED');
    assert.ok(blocked.headers.get('retry-after'), 'Retry-After header is sent');
  } finally {
    server.close();
    await db.pool.end();
  }
});
