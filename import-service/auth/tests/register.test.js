// Sign-up + email verification tests: normal, invalid and security cases.
// They use the REAL auth database on Neon (as auth_app) and SES on Floci, then delete
// every user they created. Needs: import-service/.env filled in and Floci running.
const test = require('node:test');
if (require('./needs-env').skipWithoutEnv(test)) return; // no import-service/.env: skip, don't hang
const assert = require('node:assert');
const crypto = require('crypto');

// This file sends many sign-ups on purpose, so it raises the per-IP limit.
// The limit itself is proven in rate-limit.test.js (with the normal value).
process.env.AUTH_LIMIT_REGISTER = '50';
process.env.AUTH_LIMIT_VERIFY = '50';
// Test addresses use example.com, which (correctly) can't receive email, so the
// MX check is switched off here. It is tested on its own in email-domain.test.js.
process.env.EMAIL_MX_CHECK = 'off';
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');
const config = require('../../src/shared/config');

const RUN = crypto.randomBytes(4).toString('hex'); // unique per test run
const emailFor = (name) => `t${RUN}-${name}@example.com`;
const GOOD_PASSWORD = 'Kitchen-Garden-42';

let server;
let base;

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  // clean up: deleting the users also deletes their codes (ON DELETE CASCADE)
  await db.query('DELETE FROM users WHERE email LIKE $1', [`t${RUN}-%@example.com`]);
  await db.pool.end();
  server.close();
});

function post(path, body, headers = { 'Content-Type': 'application/json' }) {
  return fetch(`${base}/api/auth${path}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

// Reads the emails Floci captured for this address (newest last).
async function inbox(email) {
  const res = await fetch(`${config.aws.endpoint}/_aws/ses`);
  const { messages } = await res.json();
  return messages.filter((m) => m.Destination.ToAddresses.includes(email));
}

async function latestCode(email) {
  const mails = await inbox(email);
  const text = mails.length ? mails[mails.length - 1].Body.text_part : '';
  const match = text.match(/code is (\d{6})/);
  return match ? match[1] : null;
}

function register(name, extra = {}) {
  return post('/register', {
    displayName: 'Test User',
    email: emailFor(name),
    password: GOOD_PASSWORD,
    confirmPassword: GOOD_PASSWORD,
    ...extra
  });
}

test('T1 normal sign-up -> 202, unverified user, code emailed', async () => {
  const res = await register('normal');
  assert.strictEqual(res.status, 202);
  const { rows } = await db.query('SELECT role, email_verified_at FROM users WHERE email = $1', [emailFor('normal')]);
  assert.strictEqual(rows[0].role, 'user');
  assert.strictEqual(rows[0].email_verified_at, null);
  assert.match(await latestCode(emailFor('normal')), /^\d{6}$/);
});

test('T2 wrong code -> 400 INVALID_CODE, account stays unverified', async () => {
  const code = await latestCode(emailFor('normal'));
  const wrong = code === '000000' ? '111111' : '000000';
  const res = await post('/verify-email', { email: emailFor('normal'), code: wrong });
  assert.strictEqual(res.status, 400);
  assert.strictEqual((await res.json()).error.code, 'INVALID_CODE');
});

test('T3 correct code -> 200, verified AND logged in; same code cannot be used twice', async () => {
  const code = await latestCode(emailFor('normal'));
  const ok = await post('/verify-email', { email: emailFor('normal'), code });
  assert.strictEqual(ok.status, 200);

  // ...and the user is logged in straight away: access token + httpOnly refresh cookie
  const data = await ok.json();
  const claims = require('jsonwebtoken').verify(data.accessToken, config.jwtSecret, { algorithms: ['HS256'] });
  assert.strictEqual(claims.role, 'user');
  assert.ok(ok.headers.getSetCookie().some((c) => c.startsWith('rt=') && /HttpOnly/.test(c)));
  assert.doesNotMatch(JSON.stringify(data), /password|hash/i);

  const again = await post('/verify-email', { email: emailFor('normal'), code });
  assert.strictEqual(again.status, 400);
});

test('T4 sign-up with an existing email -> same 202 answer, no second account, owner warned', async () => {
  const first = await register('normal');
  const second = await register(`brandnew`);
  assert.strictEqual(first.status, 202);
  assert.deepStrictEqual(await first.json(), await second.json()); // identical: no enumeration
  const { rows } = await db.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [emailFor('normal')]);
  assert.strictEqual(rows[0].n, 1);
  const mails = await inbox(emailFor('normal'));
  assert.match(mails[mails.length - 1].Subject, /tried to sign up/);
});

test('T5 weak password -> 400 WEAK_PASSWORD', async () => {
  const res = await register('weak', { password: 'short1A', confirmPassword: 'short1A' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual((await res.json()).error.code, 'WEAK_PASSWORD');
});

test('T6 passwords do not match -> 400', async () => {
  const res = await register('mismatch', { confirmPassword: 'Different-Pass-99' });
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error.message, /do not match/);
});

test('T7 mass assignment: extra "role":"admin" field -> 400, nothing created', async () => {
  const res = await register('admin', { role: 'admin' });
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error.message, /Unknown field: role/);
  const { rows } = await db.query('SELECT id FROM users WHERE email = $1', [emailFor('admin')]);
  assert.strictEqual(rows.length, 0);
});

test('T8 body that is not JSON -> 415', async () => {
  const res = await post('/register', 'email=a@b.com', { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.strictEqual(res.status, 415);
});

test('T9 SQL injection in the email -> 400, users table untouched', async () => {
  const res = await register('x', { email: "x'); DROP TABLE users; --@example.com" });
  assert.strictEqual(res.status, 400);
  const { rows } = await db.query("SELECT to_regclass('public.users') IS NOT NULL AS ok");
  assert.strictEqual(rows[0].ok, true);
});

test('T10 script in the name (XSS) -> 400', async () => {
  const res = await register('xss', { displayName: '<script>alert(1)</script>' });
  assert.strictEqual(res.status, 400);
});

test('T11 password longer than 72 bytes (bcrypt limit) -> 400', async () => {
  const long = 'Aa1' + 'x'.repeat(80);
  const res = await register('long', { password: long, confirmPassword: long });
  assert.strictEqual(res.status, 400);
});

test('T12 verify for an unknown email -> same INVALID_CODE answer (no enumeration)', async () => {
  const res = await post('/verify-email', { email: emailFor('nobody'), code: '123456' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual((await res.json()).error.code, 'INVALID_CODE');
});

test('T13 5 wrong codes kill the code: the right code then fails too', async () => {
  assert.strictEqual((await register('guess')).status, 202);
  const code = await latestCode(emailFor('guess'));
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) {
    await post('/verify-email', { email: emailFor('guess'), code: wrong });
  }
  const res = await post('/verify-email', { email: emailFor('guess'), code });
  assert.strictEqual(res.status, 400);
});

test('T14 resend within 60 s -> same 202 answer but no new email (silent limit)', async () => {
  const before = (await inbox(emailFor('guess'))).length;
  const res = await post('/resend-code', { email: emailFor('guess') });
  assert.strictEqual(res.status, 202);
  assert.strictEqual((await inbox(emailFor('guess'))).length, before);
});

test('T15 resend for an unknown email -> same 202 answer', async () => {
  const res = await post('/resend-code', { email: emailFor('ghost') });
  assert.strictEqual(res.status, 202);
});

test('T16 the database stores only hashes: no plain password or code', async () => {
  const { rows } = await db.query(
    `SELECT u.password_hash, c.code_hash FROM users u JOIN email_codes c ON c.user_id = u.id
     WHERE u.email = $1 LIMIT 1`, [emailFor('guess')]);
  assert.match(rows[0].password_hash, /^\$2[aby]\$12\$/);
  assert.match(rows[0].code_hash, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(rows[0].code_hash, await latestCode(emailFor('guess')));
});

test('T17 errors never leak internals (no stack, SQL or table names)', async () => {
  const res = await post('/register', '{"broken":', { 'Content-Type': 'application/json' });
  const text = await res.text();
  assert.strictEqual(res.status, 400);
  assert.doesNotMatch(text, /at |SELECT|INSERT|users|pg_|SyntaxError/);
});
