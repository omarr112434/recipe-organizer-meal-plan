// Admin user management: only admins (backend-enforced), safe data, last-admin protection.
// Real Neon. Users are deleted afterwards.
const test = require('node:test');
if (require('./needs-env').skipWithoutEnv(test)) return; // no import-service/.env: skip, don't hang
const assert = require('node:assert');
const crypto = require('crypto');
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');
const usersRepo = require('../backend/repositories/users.repo');
const tokens = require('../backend/services/tokens');

const RUN = crypto.randomBytes(4).toString('hex');
const emailFor = (name) => `a${RUN}-${name}@example.com`;
const BCRYPT = '$2b$12$' + 'A'.repeat(53); // a valid-looking hash: these users never log in by password
let server;
let base;
const people = {};

async function makeUser(name, role = 'user') {
  const { id } = await usersRepo.createUser({ email: emailFor(name), displayName: `Test ${name}`, passwordHash: BCRYPT });
  await db.query('UPDATE users SET role = $2, email_verified_at = now() WHERE id = $1', [id, role]);
  people[name] = { id, token: tokens.signAccessToken({ id, role }) };
}

function call(method, path, { token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers['Content-Type'] = 'application/json';
  return fetch(`${base}/api/admin/users${path}`, { method, headers, body: json ? JSON.stringify(json) : undefined });
}

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  await makeUser('boss', 'admin');
  await makeUser('sara');
  await makeUser('omar');
  await makeUser('victim');
});

test.after(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`a${RUN}-%@example.com`]);
  await db.pool.end();
  server.close();
});

test('A1 no token -> 401 on every admin route', async () => {
  assert.strictEqual((await call('GET', '/')).status, 401);
  assert.strictEqual((await call('PATCH', `/${people.sara.id}/role`, { json: { role: 'admin' } })).status, 401);
  assert.strictEqual((await call('DELETE', `/${people.sara.id}`)).status, 401);
});

test('A2 a normal user -> 403 on every admin route (backend check, not just a hidden button)', async () => {
  const t = people.sara.token;
  assert.strictEqual((await call('GET', '/', { token: t })).status, 403);
  assert.strictEqual((await call('PATCH', `/${people.sara.id}/role`, { token: t, json: { role: 'admin' } })).status, 403);
  assert.strictEqual((await call('DELETE', `/${people.omar.id}`, { token: t })).status, 403);
});

test('A3 a user editing their token to role "admin" (wrong signature) -> 401', async () => {
  const [h, , s] = people.sara.token.split('.');
  const payload = Buffer.from(JSON.stringify({ role: 'admin', sub: people.sara.id, exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  assert.strictEqual((await call('GET', '/', { token: `${h}.${payload}.${s}` })).status, 401);
});

test('A4 admin list -> 200, search works, NO password hash or tokens in the answer', async () => {
  const res = await call('GET', `/?q=${encodeURIComponent(`a${RUN}-sara`)}`, { token: people.boss.token });
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.users.length, 1);
  assert.strictEqual(data.users[0].email, emailFor('sara'));
  assert.doesNotMatch(JSON.stringify(data), /password|hash|\$2b\$/i);
});

test('A5 search text with % is taken literally (no "match everything" trick)', async () => {
  const data = await (await call('GET', '/?q=%25', { token: people.boss.token })).json();
  assert.strictEqual(data.users.filter((u) => u.email.startsWith(`a${RUN}`)).length, 0);
});

test('A6 bad input -> 400: unknown query field, page=abc, id not a uuid, role "superadmin", extra body field', async () => {
  const t = people.boss.token;
  assert.strictEqual((await call('GET', '/?role=admin', { token: t })).status, 400);
  assert.strictEqual((await call('GET', '/?page=abc', { token: t })).status, 400);
  assert.strictEqual((await call('DELETE', "/1' OR '1'='1", { token: t })).status, 400);
  assert.strictEqual((await call('PATCH', `/${people.sara.id}/role`, { token: t, json: { role: 'superadmin' } })).status, 400);
  assert.strictEqual((await call('PATCH', `/${people.sara.id}/role`, { token: t, json: { role: 'user', email: 'x@y.com' } })).status, 400);
});

test('A7 unknown user id -> 404', async () => {
  const res = await call('DELETE', `/${crypto.randomUUID()}`, { token: people.boss.token });
  assert.strictEqual(res.status, 404);
});

test('A8 admin promotes Omar -> 200 role admin, and Omar\'s old sessions are ended', async () => {
  await db.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, gen_random_uuid(), $2, now() + interval '1 day')`,
    [people.omar.id, crypto.randomBytes(32).toString('hex')]);
  const res = await call('PATCH', `/${people.omar.id}/role`, { token: people.boss.token, json: { role: 'admin' } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).user.role, 'admin');
  const { rows } = await db.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL', [people.omar.id]);
  assert.strictEqual(rows[0].n, 0);
});

test('A9 an admin cannot change their own role or delete themselves -> 400', async () => {
  const t = people.boss.token;
  assert.strictEqual((await call('PATCH', `/${people.boss.id}/role`, { token: t, json: { role: 'user' } })).status, 400);
  assert.strictEqual((await call('DELETE', `/${people.boss.id}`, { token: t })).status, 400);
});

test('A10 the last admin can never be demoted or deleted -> 409', async (t) => {
  // make Omar a normal user again so "boss" is the only test admin
  await call('PATCH', `/${people.omar.id}/role`, { token: people.boss.token, json: { role: 'user' } });
  const { rows } = await db.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin'");
  if (rows[0].n !== 1) return t.skip('other real admins exist in the database');
  // only Omar-as-admin could try; give him a token with the admin role he no longer has in the DB
  const omarAsAdmin = tokens.signAccessToken({ id: people.omar.id, role: 'admin' });
  assert.strictEqual((await call('PATCH', `/${people.boss.id}/role`, { token: omarAsAdmin, json: { role: 'user' } })).status, 409);
  assert.strictEqual((await call('DELETE', `/${people.boss.id}`, { token: omarAsAdmin })).status, 409);
});

test('A11 admin deletes a user -> 204; the account and its sessions are gone, the security log stays', async () => {
  await db.query("INSERT INTO login_attempts (email, user_id, success, reason) VALUES ($1, $2, false, 'bad_credentials')",
    [emailFor('victim'), people.victim.id]);
  const res = await call('DELETE', `/${people.victim.id}`, { token: people.boss.token });
  assert.strictEqual(res.status, 204);
  assert.strictEqual((await db.query('SELECT 1 FROM users WHERE id = $1', [people.victim.id])).rows.length, 0);
  const log = await db.query('SELECT user_id FROM login_attempts WHERE email = $1', [emailFor('victim')]);
  assert.strictEqual(log.rows.length, 1);
  assert.strictEqual(log.rows[0].user_id, null);
});
