// Login + MFA + trusted device tests (real Neon + Floci SES). Users are deleted afterwards.
const test = require('node:test');
if (require('./needs-env').skipWithoutEnv(test)) return; // no import-service/.env: skip, don't hang
const assert = require('node:assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

process.env.AUTH_LIMIT_LOGIN = '200';
process.env.AUTH_LIMIT_VERIFY = '200';
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');
const usersRepo = require('../backend/repositories/users.repo');
const passwords = require('../backend/services/password');
const config = require('../../src/shared/config');

const RUN = crypto.randomBytes(4).toString('hex');
const emailFor = (name) => `l${RUN}-${name}@example.com`;
const PASSWORD = 'Kitchen-Garden-42';
let server;
let base;

// Makes a user directly in the database (faster than sign-up + email code).
async function makeUser(name, { verified = true } = {}) {
  const user = await usersRepo.createUser({
    email: emailFor(name), displayName: 'Login Test', passwordHash: await passwords.hash(PASSWORD)
  });
  if (verified) await db.withTransaction((client) => usersRepo.markEmailVerified(client, user.id));
  return user;
}

function post(path, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return fetch(`${base}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function latestCode(email) {
  const { messages } = await (await fetch(`${config.aws.endpoint}/_aws/ses`)).json();
  const mine = messages.filter((m) => m.Destination.ToAddresses.includes(email));
  const match = mine.length ? mine[mine.length - 1].Body.text_part.match(/code is (\d{6})/) : null;
  return match ? match[1] : null;
}

// Full login with code; returns { res, data, cookie }.
async function loginWithCode(name, trustDevice) {
  const step1 = await (await post('/login', { email: emailFor(name), password: PASSWORD })).json();
  const res = await post('/login/verify', { mfaToken: step1.mfaToken, code: await latestCode(emailFor(name)), trustDevice });
  const setCookie = res.headers.get('set-cookie') || '';
  return { res, data: await res.json(), setCookie, cookie: setCookie.split(';')[0] };
}

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  await makeUser('sara');
  await makeUser('omar');
  await makeUser('locked');
  await makeUser('pending', { verified: false });
});

test.after(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`l${RUN}-%@example.com`]);
  await db.pool.end();
  server.close();
});

test('L1 unknown email and wrong password give the SAME 401 answer, both slow (bcrypt ran)', async () => {
  let t = Date.now();
  const unknown = await post('/login', { email: emailFor('nobody'), password: PASSWORD });
  const unknownMs = Date.now() - t;
  t = Date.now();
  const wrong = await post('/login', { email: emailFor('sara'), password: 'Wrong-Password-1' });
  const wrongMs = Date.now() - t;

  assert.strictEqual(unknown.status, 401);
  assert.strictEqual(wrong.status, 401);
  assert.deepStrictEqual(await unknown.json(), await wrong.json());
  assert.ok(unknownMs > 100 && wrongMs > 100, `both should take bcrypt time (${unknownMs} / ${wrongMs} ms)`);
});

test('L2 right password on a new browser -> 202, code emailed, NO access token yet', async () => {
  const res = await post('/login', { email: emailFor('sara'), password: PASSWORD });
  const data = await res.json();
  assert.strictEqual(res.status, 202);
  assert.strictEqual(data.mfaRequired, true);
  assert.strictEqual(data.accessToken, undefined);
  assert.match(await latestCode(emailFor('sara')), /^\d{6}$/);
});

test('L3 the MFA token can NOT be used as an access token (different secret, no role)', async () => {
  const { mfaToken } = await (await post('/login', { email: emailFor('omar'), password: PASSWORD })).json();
  assert.throws(() => jwt.verify(mfaToken, config.jwtSecret, { algorithms: ['HS256'] }));
  assert.strictEqual(jwt.decode(mfaToken).role, undefined);
});

test('L4 wrong code -> 400; forged MFA token -> 401', async () => {
  const { mfaToken } = await (await post('/login', { email: emailFor('omar'), password: PASSWORD })).json();
  const wrong = await post('/login/verify', { mfaToken, code: '000000' });
  assert.ok([400].includes(wrong.status));
  const forged = jwt.sign({ purpose: 'login-mfa' }, 'attacker-secret-attacker-secret-1234', { subject: 'x', algorithm: 'HS256' });
  const res = await post('/login/verify', { mfaToken: forged, code: '123456' });
  assert.strictEqual(res.status, 401);
});

test('L5 right code + trust device -> 200, Omar-compatible token, safe cookie, only a hash stored', async () => {
  const { res, data, setCookie, cookie } = await loginWithCode('sara', true);
  assert.strictEqual(res.status, 200);

  const claims = jwt.verify(data.accessToken, config.jwtSecret, { algorithms: ['HS256'] });
  assert.strictEqual(claims.role, 'user');
  assert.strictEqual(typeof claims.sub, 'string');
  assert.strictEqual(claims.exp - claims.iat, 15 * 60);

  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\/api\/auth/);

  const raw = cookie.split('=')[1];
  const { rows } = await db.query(
    'SELECT token_hash FROM trusted_devices WHERE token_hash = $1',
    [crypto.createHash('sha256').update(raw).digest('hex')]);
  assert.strictEqual(rows.length, 1);
  const leak = await db.query('SELECT 1 FROM trusted_devices WHERE token_hash = $1', [raw]);
  assert.strictEqual(leak.rows.length, 0);
  test.saraCookie = cookie;
});

test('L6 trusted browser -> logged in straight away, no code', async () => {
  const res = await post('/login', { email: emailFor('sara'), password: PASSWORD }, test.saraCookie);
  const data = await res.json();
  assert.strictEqual(res.status, 200);
  assert.ok(data.accessToken);
});

test("L7 Sara's trusted cookie does NOT skip the code for Omar", async () => {
  const res = await post('/login', { email: emailFor('omar'), password: PASSWORD }, test.saraCookie);
  assert.strictEqual(res.status, 202);
});

test('L8 unverified account with the right password -> 403 EMAIL_NOT_VERIFIED', async () => {
  const res = await post('/login', { email: emailFor('pending'), password: PASSWORD });
  assert.strictEqual(res.status, 403);
  assert.strictEqual((await res.json()).error.code, 'EMAIL_NOT_VERIFIED');
});

test('L9 5 wrong passwords lock the email for 15 min, even the right password then gets 429', async () => {
  for (let i = 0; i < 5; i += 1) {
    assert.strictEqual((await post('/login', { email: emailFor('locked'), password: 'Wrong-Password-1' })).status, 401);
  }
  const res = await post('/login', { email: emailFor('locked'), password: PASSWORD });
  assert.strictEqual(res.status, 429);
  assert.ok(res.headers.get('retry-after'));
});

test('L10 the lock works the same for an email that does not exist (no enumeration)', async () => {
  for (let i = 0; i < 5; i += 1) await post('/login', { email: emailFor('ghost'), password: 'Wrong-Password-1' });
  const res = await post('/login', { email: emailFor('ghost'), password: PASSWORD });
  assert.strictEqual(res.status, 429);
});

test('L11 extra field in the login body ("role") -> 400', async () => {
  const res = await post('/login', { email: emailFor('sara'), password: PASSWORD, role: 'admin' });
  assert.strictEqual(res.status, 400);
});

test('L12 every login try is in the security log', async () => {
  const { rows } = await db.query(
    `SELECT reason, count(*)::int AS n FROM login_attempts WHERE email LIKE $1 GROUP BY reason`,
    [`l${RUN}-%@example.com`]);
  const reasons = Object.fromEntries(rows.map((r) => [r.reason, r.n]));
  for (const reason of ['bad_credentials', 'code_sent', 'code_ok', 'trusted_device', 'locked', 'unverified', 'code_failed']) {
    assert.ok(reasons[reason] > 0, `missing "${reason}" in login_attempts`);
  }
});

test("L13 INTEGRATION: the access token is accepted by Omar's Meal Plan API (if it is running)", async (t) => {
  const health = await fetch('http://localhost:3000/api/health').catch(() => null);
  if (!health || !health.ok) return t.skip("Omar's API is not running on :3000 (START.bat)");

  const { data } = await loginWithCode('omar', false);
  const res = await fetch('http://localhost:3000/api/mealplans?week=2026-11-16', {
    headers: { Authorization: `Bearer ${data.accessToken}` }
  });
  assert.notStrictEqual(res.status, 401, "Omar's API rejected our token: JWT_SECRET or claims don't match");
  assert.ok([200, 404].includes(res.status), `unexpected status ${res.status}`);
});
