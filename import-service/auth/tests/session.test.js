// Refresh tokens, rotation, reuse (theft) detection, logout and logout-everywhere.
// Real Neon + Floci SES. Users are deleted afterwards.
const test = require('node:test');
if (require('./needs-env').skipWithoutEnv(test)) return; // no import-service/.env: skip, don't hang
const assert = require('node:assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

process.env.AUTH_LIMIT_LOGIN = '200';
process.env.AUTH_LIMIT_VERIFY = '200';
process.env.AUTH_LIMIT_REFRESH = '200';
process.env.REFRESH_REUSE_GRACE_SECONDS = '0'; // no "two tabs" grace in tests: any reuse = theft
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');
const usersRepo = require('../backend/repositories/users.repo');
const passwords = require('../backend/services/password');
const config = require('../../src/shared/config');

const RUN = crypto.randomBytes(4).toString('hex');
const emailFor = (name) => `s${RUN}-${name}@example.com`;
const PASSWORD = 'Kitchen-Garden-42';
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
let server;
let base;

function post(path, body = {}, { cookie, token, contentType = 'application/json' } = {}) {
  const headers = { 'Content-Type': contentType };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

// "rt=abc; Path=...", "td=xyz; ..." -> { rt: 'abc', td: 'xyz' }
function cookiesFrom(res) {
  const out = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const [name, value] = pair.split('=');
    out[name] = value;
  }
  return out;
}

async function latestCode(email) {
  const { messages } = await (await fetch(`${config.aws.endpoint}/_aws/ses`)).json();
  const mine = messages.filter((m) => m.Destination.ToAddresses.includes(email));
  return mine[mine.length - 1].Body.text_part.match(/code is (\d{6})/)[1];
}

async function makeUserAndLogin(name, trustDevice = false) {
  const user = await usersRepo.createUser({
    email: emailFor(name), displayName: 'Session Test', passwordHash: await passwords.hash(PASSWORD)
  });
  await db.withTransaction((client) => usersRepo.markEmailVerified(client, user.id));
  const step1 = await (await post('/login', { email: emailFor(name), password: PASSWORD })).json();
  const res = await post('/login/verify', { mfaToken: step1.mfaToken, code: await latestCode(emailFor(name)), trustDevice });
  return { id: user.id, data: await res.json(), cookies: cookiesFrom(res), setCookie: res.headers.getSetCookie() };
}

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`s${RUN}-%@example.com`]);
  await db.pool.end();
  server.close();
});

test('R1 login gives a refresh cookie: httpOnly, SameSite=Strict, /api/auth, 7 days; only its hash in the DB', async () => {
  const { cookies, setCookie } = await makeUserAndLogin('r1');
  const rt = setCookie.find((c) => c.startsWith('rt='));
  assert.match(rt, /HttpOnly/);
  assert.match(rt, /SameSite=Strict/);
  assert.match(rt, /Path=\/api\/auth/);
  assert.match(rt, /Max-Age=604800/);
  assert.strictEqual((await db.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1', [sha256(cookies.rt)])).rows.length, 1);
  assert.strictEqual((await db.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1', [cookies.rt])).rows.length, 0);
});

test('R2 refresh -> 200, new access token AND a new refresh cookie; the old one is marked rotated', async () => {
  const { cookies } = await makeUserAndLogin('r2');
  const res = await post('/refresh', {}, { cookie: `rt=${cookies.rt}` });
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.ok(jwt.verify(data.accessToken, config.jwtSecret, { algorithms: ['HS256'] }));
  const next = cookiesFrom(res).rt;
  assert.ok(next && next !== cookies.rt);
  const { rows } = await db.query('SELECT revoked_reason FROM refresh_tokens WHERE token_hash = $1', [sha256(cookies.rt)]);
  assert.strictEqual(rows[0].revoked_reason, 'rotated');
});

test('R3 THEFT: an old (rotated) refresh token used again -> 401 and the WHOLE session is cancelled', async () => {
  const { cookies } = await makeUserAndLogin('r3');
  const stolen = cookies.rt;
  const real = cookiesFrom(await post('/refresh', {}, { cookie: `rt=${stolen}` })).rt; // real user refreshed

  const attacker = await post('/refresh', {}, { cookie: `rt=${stolen}` });
  assert.strictEqual(attacker.status, 401);

  const realUser = await post('/refresh', {}, { cookie: `rt=${real}` }); // the newest token is dead too
  assert.strictEqual(realUser.status, 401);
  const { rows } = await db.query("SELECT count(*)::int AS n FROM refresh_tokens WHERE token_hash = $1 AND revoked_reason = 'reuse_detected'", [sha256(real)]);
  assert.strictEqual(rows[0].n, 1);
});

test('R4 no cookie or a made-up cookie -> 401', async () => {
  assert.strictEqual((await post('/refresh')).status, 401);
  assert.strictEqual((await post('/refresh', {}, { cookie: 'rt=made-up-value' })).status, 401);
});

test('R5 CSRF guard: refresh without Content-Type application/json -> 415', async () => {
  const res = await post('/refresh', {}, { contentType: 'text/plain' });
  assert.strictEqual(res.status, 415);
});

test('R6 an expired refresh token -> 401', async () => {
  const { id } = await makeUserAndLogin('r6');
  const old = 'expired-token-value-for-test';
  await db.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, created_at, expires_at)
     VALUES ($1, gen_random_uuid(), $2, now() - interval '8 days', now() - interval '1 day')`, [id, sha256(old)]);
  assert.strictEqual((await post('/refresh', {}, { cookie: `rt=${old}` })).status, 401);
});

test('R7 a role change is applied at the next refresh (role is read from the DB, not the old token)', async () => {
  const { id, cookies } = await makeUserAndLogin('r7');
  await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [id]);
  const data = await (await post('/refresh', {}, { cookie: `rt=${cookies.rt}` })).json();
  assert.strictEqual(jwt.decode(data.accessToken).role, 'admin');
});

test('R8 logout -> 204, cookies removed, the refresh token and the trusted device stop working', async () => {
  const { cookies } = await makeUserAndLogin('r8', true);
  const res = await post('/logout', {}, { cookie: `rt=${cookies.rt}; td=${cookies.td}` });
  assert.strictEqual(res.status, 204);
  assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('rt=;')));
  assert.strictEqual((await post('/refresh', {}, { cookie: `rt=${cookies.rt}` })).status, 401);
  const login = await post('/login', { email: emailFor('r8'), password: PASSWORD }, { cookie: `td=${cookies.td}` });
  assert.strictEqual(login.status, 202, 'device must ask for the code again');
});

test('R9 logout-all needs a valid access token (401 without)', async () => {
  assert.strictEqual((await post('/logout-all')).status, 401);
  assert.strictEqual((await post('/logout-all', {}, { token: 'not.a.token' })).status, 401);
});

test('R10 logout-all cancels EVERY session of the user (two browsers)', async () => {
  const first = await makeUserAndLogin('r10');
  const step1 = await (await post('/login', { email: emailFor('r10'), password: PASSWORD })).json();
  const second = await post('/login/verify', { mfaToken: step1.mfaToken, code: await latestCode(emailFor('r10')) });
  const secondRt = cookiesFrom(second).rt;

  const res = await post('/logout-all', {}, { token: first.data.accessToken });
  assert.strictEqual(res.status, 204);
  assert.strictEqual((await post('/refresh', {}, { cookie: `rt=${first.cookies.rt}` })).status, 401);
  assert.strictEqual((await post('/refresh', {}, { cookie: `rt=${secondRt}` })).status, 401);
});

test('R11 a token signed with "alg": "none" is refused', async () => {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ sub: 'x', role: 'admin', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  const res = await post('/logout-all', {}, { token: `${header}.${body}.` });
  assert.strictEqual(res.status, 401);
});

test('R12 profile: your OWN name/email/role (never the password hash); no token -> 401; deleted account -> 404', async () => {
  const me = await makeUserAndLogin('profile');
  const get = (token) => fetch(`${base}/api/auth/me`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

  const res = await get(me.data.accessToken);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  const { user } = await res.json();
  assert.deepStrictEqual(user, { displayName: 'Session Test', email: emailFor('profile'), role: 'user' });

  assert.strictEqual((await get()).status, 401);
  // a token for an account that doesn't exist (or was deleted): 404, nothing else
  const ghost = jwt.sign({ role: 'user' }, config.jwtSecret, { subject: crypto.randomUUID(), expiresIn: '5m', algorithm: 'HS256' });
  assert.strictEqual((await get(ghost)).status, 404);
  const notAnId = jwt.sign({ role: 'user' }, config.jwtSecret, { subject: "x' OR '1'='1", expiresIn: '5m', algorithm: 'HS256' });
  assert.strictEqual((await get(notAnId)).status, 404);
});
