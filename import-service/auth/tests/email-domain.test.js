// MX check: sign-up is refused when the email's domain can't receive email.
// Needs internet (real DNS). The refused cases never touch the database.
const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');
const { domainAcceptsEmail } = require('../backend/services/email-domain');

test('M1 real mail domains are accepted (gmail.com, outlook.com)', async (t) => {
  const gmail = await domainAcceptsEmail('gmail.com');
  if (gmail === null) return t.skip('no internet / DNS');
  assert.strictEqual(gmail, true);
  assert.strictEqual(await domainAcceptsEmail('outlook.com'), true);
});

test('M2 a made-up domain and a "no email here" domain (example.com) are refused', async (t) => {
  const fake = await domainAcceptsEmail('gl-fake-domain-that-does-not-exist-123.com');
  if (fake === null) return t.skip('no internet / DNS');
  assert.strictEqual(fake, false);
  assert.strictEqual(await domainAcceptsEmail('example.com'), false);
});

test('M3 sign-up with a fake domain -> 400 EMAIL_DOMAIN_INVALID, nothing saved', async (t) => {
  if (!require('./needs-env').ready) return t.skip('needs import-service/.env (database)');
  if (await domainAcceptsEmail('gmail.com') === null) return t.skip('no internet / DNS');
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const email = 'omar@gl-fake-domain-that-does-not-exist-123.com';
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Omar', email, password: 'Kitchen-Garden-42', confirmPassword: 'Kitchen-Garden-42' })
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual((await res.json()).error.code, 'EMAIL_DOMAIN_INVALID');
    const { rows } = await db.query('SELECT 1 FROM users WHERE email = $1', [email]);
    assert.strictEqual(rows.length, 0);
  } finally {
    server.close();
    await db.pool.end();
  }
});
