// /api/admin/ingredients against the REAL ingredients database (Neon).
// Test ingredients are named "Zztest ..." and deleted at the end (audit rows stay: the log is append-only).
const test = require('node:test');
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });
if (!process.env.INGREDIENTS_DATABASE_URL || !process.env.JWT_SECRET) {
  test('needs import-service/.env (Neon database + secrets): get it privately from Ahmed Bassem', { skip: true }, () => {});
  return;
}
const assert = require('node:assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');

// letters only, because ingredient names can't have digits
const RUN = [...crypto.randomBytes(6)].map((byte) => String.fromCharCode(97 + (byte % 26))).join('');
const NAME = `Zztest ${RUN}`;
const ID = `ing-zztest-${RUN}`;
const sign = (role) => jwt.sign({ sub: `test-${role}`, role }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m' });
const admin = sign('admin');
const user = sign('user');
let server;
let base;

function call(method, url, { token = admin, json, raw, type } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined || raw !== undefined) headers['Content-Type'] = type || 'application/json';
  return fetch(`${base}/api/admin/ingredients${url}`, { method, headers, body: raw ?? (json === undefined ? undefined : JSON.stringify(json)) });
}
const normalize = (line) => fetch(`${base}/api/ingredients/normalize`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ lines: [line] })
}).then((res) => res.json()).then((body) => body.ingredients[0]);

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await db.query("DELETE FROM ingredients WHERE id LIKE 'ing-zztest-%'");
  await db.pool.end();
  server.close();
});

test('D1 AUTH: no token -> 401, normal user -> 403 on every admin route', async () => {
  const routes = [['GET', '/'], ['POST', '/'], ['PATCH', '/ing-onion'], ['DELETE', '/ing-onion'], ['POST', '/ing-onion/aliases'], ['DELETE', '/ing-onion/aliases/onions']];
  for (const [method, url] of routes) {
    const json = method === 'POST' || method === 'PATCH' ? { name: 'X' } : undefined;
    assert.strictEqual((await call(method, url, { token: null, json })).status, 401, `${method} ${url}`);
    assert.strictEqual((await call(method, url, { token: user, json })).status, 403, `${method} ${url}`);
  }
});

test('D2 admin creates an ingredient: server makes the id, normalizer knows it at once', async () => {
  const res = await call('POST', '/', { json: { name: NAME.toLowerCase(), defaultUnit: 'g', category: 'vegetable', aliases: [`zz ${RUN}`] } });
  assert.strictEqual(res.status, 201);
  const { ingredient } = await res.json();
  assert.deepStrictEqual(ingredient, { id: ID, name: NAME, defaultUnit: 'g', category: 'vegetable', locked: false, aliases: [`zz ${RUN}`] });
  const line = await normalize(`200 g zz ${RUN}`);
  assert.strictEqual(line.ingredientId, ID);
});

test('D3 one text = one ingredient: duplicate names / aliases -> 409', async () => {
  assert.strictEqual((await call('POST', '/', { json: { name: 'ONION', defaultUnit: '' } })).status, 409);
  assert.strictEqual((await call('POST', '/', { json: { name: 'Onions', defaultUnit: '' } })).status, 409); // an alias of Onion
  assert.strictEqual((await call('POST', `/${ID}/aliases`, { json: { alias: 'onions' } })).status, 409);
  assert.strictEqual((await call('POST', `/${ID}/aliases`, { json: { alias: 'garlic' } })).status, 409); // a name
  assert.strictEqual((await call('PATCH', `/${ID}`, { json: { name: 'Tomato' } })).status, 409);
});

test('D4 MASS ASSIGNMENT / bad input -> 400 (id, locked, XSS, unknown unit or category)', async () => {
  const bad = [
    { name: 'Leek', defaultUnit: '', id: 'ing-onion' },
    { name: 'Leek', defaultUnit: '', locked: true },
    { name: '<script>alert(1)</script>', defaultUnit: '' },
    { name: 'Leek"><img src=x onerror=alert(1)>', defaultUnit: '' },
    { name: 'Leek', defaultUnit: 'bucket' },
    { name: 'Leek', defaultUnit: '', category: 'poison' },
    { name: 'Leek', defaultUnit: '', aliases: ['leeks', 'leeks'] },
    { name: 'Leek', defaultUnit: '', aliases: Array.from({ length: 21 }, (_, i) => `leek ${String.fromCharCode(97 + i)}`) },
    { name: { $ne: '' }, defaultUnit: '' }
  ];
  for (const json of bad) assert.strictEqual((await call('POST', '/', { json })).status, 400, JSON.stringify(json).slice(0, 70));
  assert.strictEqual((await call('PATCH', `/${ID}`, { json: { locked: false } })).status, 400);
  assert.strictEqual((await call('PATCH', `/${ID}`, { json: { id: 'ing-hacked' } })).status, 400);
  assert.strictEqual((await call('PATCH', `/${ID}`, { json: {} })).status, 400);
});

test('D5 PATCH changes only name / unit / category; the id never changes', async () => {
  const res = await call('PATCH', `/${ID}`, { json: { category: 'herb', defaultUnit: 'bunch' } });
  assert.strictEqual(res.status, 200);
  const { ingredient } = await res.json();
  assert.strictEqual(ingredient.id, ID);
  assert.strictEqual(ingredient.category, 'herb');
  assert.strictEqual(ingredient.defaultUnit, 'bunch');
  assert.strictEqual((await call('PATCH', '/ing-does-not-exist', { json: { category: 'herb' } })).status, 404);
});

test('D6 aliases: add, remove, at most 20, same 404 for anything missing', async () => {
  assert.strictEqual((await call('POST', `/${ID}/aliases`, { json: { alias: `Yy ${RUN}` } })).status, 201);
  assert.strictEqual((await normalize(`yy ${RUN}`)).ingredientId, ID);
  assert.strictEqual((await call('DELETE', `/${ID}/aliases/${encodeURIComponent(`yy ${RUN}`)}`)).status, 204);
  assert.strictEqual((await call('DELETE', `/${ID}/aliases/${encodeURIComponent(`yy ${RUN}`)}`)).status, 404);
  for (let i = 0; i < 19; i += 1) {
    assert.strictEqual((await call('POST', `/${ID}/aliases`, { json: { alias: `xx ${RUN} ${String.fromCharCode(97 + i)}` } })).status, 201);
  }
  assert.strictEqual((await call('POST', `/${ID}/aliases`, { json: { alias: `xx ${RUN} last` } })).status, 409); // the 21st
});

test('D7 locked ingredients (used by Meal Plan) cannot be deleted; others can', async () => {
  assert.strictEqual((await call('DELETE', '/ing-onion')).status, 409);
  assert.strictEqual((await call('DELETE', `/${ID}`)).status, 204);
  assert.strictEqual((await call('DELETE', `/${ID}`)).status, 404);
  assert.strictEqual((await normalize(`zz ${RUN}`)).ingredientId, null); // gone from the normalizer too
});

test('D8 every change is in the audit log, with the admin id from the token', async () => {
  const { rows } = await db.query(
    'SELECT admin_id, action FROM dictionary_audit WHERE ingredient_id = $1 ORDER BY id', [ID]
  );
  const actions = rows.map((row) => row.action);
  assert.deepStrictEqual([actions[0], actions[1], actions[actions.length - 1]], ['create', 'update', 'delete']);
  assert.ok(actions.includes('alias_add') && actions.includes('alias_remove'));
  assert.ok(rows.every((row) => row.admin_id === 'test-admin'));
});

test('D9 bad ids in the URL (path traversal, injection) -> 400; list is paged and filtered', async () => {
  for (const url of ['/..%2F..%2Fetc', "/ing-onion'--", '/ONION', `/ing-${'a'.repeat(70)}`]) {
    assert.strictEqual((await call('DELETE', url)).status, 400, url);
  }
  const res = await call('GET', '/?search=onion&category=vegetable');
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.pageSize, 25);
  assert.ok(body.ingredients.some((item) => item.id === 'ing-onion' && item.locked === true));
  for (const query of ['?page=0', '?page=99999', '?search=%25', '?search=a&search=b', '?category=poison', '?x=1']) {
    assert.strictEqual((await call('GET', `/${query}`)).status, 400, query);
  }
});

test('D10 CSRF: form bodies are refused (415)', async () => {
  assert.strictEqual((await call('POST', '/', { raw: 'name=Leek&defaultUnit=', type: 'application/x-www-form-urlencoded' })).status, 415);
});
