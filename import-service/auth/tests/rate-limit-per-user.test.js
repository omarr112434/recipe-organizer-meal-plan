// Logged-in routes are limited PER USER (from the signed token), with a higher per-address flood
// guard in front. Small limits are set here so the test is quick; invalid searches are used on
// purpose (400), so nothing touches the database.
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

// A fresh clone has no import-service/.env. This test never reaches the database, so it only needs
// a key to sign its own test tokens: a random one made at run time (never a real secret).
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.INGREDIENTS_LIMIT = '3';     // per user
process.env.INGREDIENTS_IP_LIMIT = '10'; // per address (the flood guard)
const { createApp } = require('../../src/app');
const config = require('../../src/shared/config');
const db = require('../backend/repositories/db');

const tokenFor = (sub) => jwt.sign({ sub, role: 'user' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });

test('T18b two users on ONE address (shared Wi-Fi) each get their own allowance; the address flood guard still stops a flood', async () => {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/ingredients?search=${encodeURIComponent('<x>')}`;
  const get = (token) => fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  try {
    const sara = tokenFor('sara');
    const omar = tokenFor('omar');
    for (let i = 1; i <= 3; i += 1) assert.strictEqual((await get(sara)).status, 400, `sara request ${i} allowed`);
    const saraBlocked = await get(sara);
    assert.strictEqual(saraBlocked.status, 429, 'sara used up HER allowance');
    assert.ok(saraBlocked.headers.get('retry-after'));

    // same address, different user: not blocked by sara's requests
    assert.strictEqual((await get(omar)).status, 400, 'omar still has his own allowance');

    // 5 requests so far from this address; requests without a login only count for the address
    for (let i = 6; i <= 10; i += 1) assert.strictEqual((await get()).status, 401, `request ${i} reaches the login check`);
    assert.strictEqual((await get()).status, 429, 'the 11th request from this address hits the flood guard');
  } finally {
    server.close();
    await db.pool.end();
  }
});
