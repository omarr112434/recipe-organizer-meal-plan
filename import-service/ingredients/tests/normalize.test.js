// POST /api/ingredients/normalize and GET /api/ingredients against the REAL ingredients database (Neon).
// Read-only: these tests never change the database.
const test = require('node:test');
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });
if (!process.env.INGREDIENTS_DATABASE_URL || !process.env.JWT_SECRET) {
  test('needs import-service/.env (Neon database + secrets): get it privately from Ahmed Bassem', { skip: true }, () => {});
  return;
}
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { createApp } = require('../../src/app');
const db = require('../backend/repositories/db');

const userToken = jwt.sign({ sub: 'test-user', role: 'user' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m' });
let server;
let base;

function post(body, { token = userToken, type = 'application/json', raw } = {}) {
  const headers = { 'Content-Type': type };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${base}/api/ingredients/normalize`, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
}
function search(query, token = userToken) {
  return fetch(`${base}/api/ingredients?${query}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
}

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await db.pool.end();
  server.close();
});

test('N1 normalizes lines into the shape Recipe Library and Meal Plan use', async () => {
  const res = await post({ lines: ['1 1/2 cups chopped onions', '200g feta, crumbled', '2 chiken breasts', 'dragon fruit'] });
  assert.strictEqual(res.status, 200);
  const { ingredients } = await res.json();
  assert.deepStrictEqual(ingredients[0], {
    line: '1 1/2 cups chopped onions', quantity: 1.5, unit: 'cup', name: 'Onion', ingredientId: 'ing-onion', matched: true, match: 'exact'
  });
  assert.strictEqual(ingredients[1].ingredientId, 'ing-feta');
  assert.strictEqual(ingredients[2].ingredientId, 'ing-chicken-breast');
  assert.strictEqual(ingredients[2].match, 'similar'); // a typo is a guess the user confirms
  assert.strictEqual(ingredients[3].matched, false);   // unknown: kept, not lost
  assert.strictEqual(ingredients[3].ingredientId, null);
});

test('N1b describing words and longer names: exact when sure, "similar" (Check this) when only the end matched', async () => {
  const res = await post({ lines: ['2 1/3 cups mashed overripe bananas', '1 tsp smoked sweet paprika', '1 cup dragon fruit'] });
  const { ingredients } = await res.json();
  assert.strictEqual(ingredients[0].ingredientId, 'ing-banana');
  assert.strictEqual(ingredients[0].match, 'exact');
  assert.strictEqual(ingredients[0].quantity, 2.333); // the import draft rounds this to 2.33 for the library
  assert.strictEqual(ingredients[1].ingredientId, 'ing-paprika');
  assert.strictEqual(ingredients[1].match, 'similar'); // only "paprika" matched: the user confirms it
  assert.strictEqual(ingredients[2].matched, false);   // still unknown: nothing invented
});

test('N2 AUTH: no token / fake token / alg "none" -> 401', async () => {
  assert.strictEqual((await post({ lines: ['1 egg'] }, { token: null })).status, 401);
  const forged = jwt.sign({ sub: 'x', role: 'admin' }, 'not-the-real-secret-not-the-real-secret', { algorithm: 'HS256' });
  assert.strictEqual((await post({ lines: ['1 egg'] }, { token: forged })).status, 401);
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"x","role":"admin","exp":9999999999}').toString('base64url')}.`;
  assert.strictEqual((await post({ lines: ['1 egg'] }, { token: none })).status, 401);
  assert.strictEqual((await search('search=oni', null)).status, 401);
});

test('N3 XSS: lines with < or > are refused (stored + reflected XSS)', async () => {
  for (const line of ['<script>alert(1)</script>', '1 cup <img src=x onerror=alert(1)>', '2 eggs >']) {
    const res = await post({ lines: [line] });
    assert.strictEqual(res.status, 400, line);
    const text = await res.text();
    assert.ok(!text.includes('<'), 'the attack text is never echoed back');
  }
});

test('N4 hidden characters (control, zero-width, right-to-left override) are refused', async () => {
  for (const line of ['1 egg\u0000', '1 e​gg', '1 ‮ggs', '1 egg\r\nX-Injected: yes']) {
    assert.strictEqual((await post({ lines: [line] })).status, 400, JSON.stringify(line));
  }
});

test('N5 SQL injection text is just an unknown ingredient, database untouched', async () => {
  const res = await post({ lines: ["1 cup sugar'; DROP TABLE ingredients; --", "' OR 1=1 --"] });
  assert.strictEqual(res.status, 200);
  const { rows } = await db.query("SELECT to_regclass('public.ingredients') IS NOT NULL AS exists");
  assert.strictEqual(rows[0].exists, true);
});

test('N6 input shape: wrong types, extra fields, too many / too long lines -> 400', async () => {
  const bad = [
    {}, { lines: [] }, { lines: 'one egg' }, { lines: [{ $gt: '' }] }, { lines: [['1 egg']] }, { lines: [42] },
    { lines: ['1 egg'], role: 'admin' }, { lines: Array(51).fill('1 egg') }, { lines: ['x'.repeat(201)] }, { lines: ['   '] }
  ];
  for (const body of bad) assert.strictEqual((await post(body)).status, 400, JSON.stringify(body).slice(0, 60));
});

test('N7 prototype pollution: __proto__ in the body is refused and pollutes nothing', async () => {
  const res = await post(null, { raw: '{"lines":["1 egg"],"__proto__":{"isAdmin":true}}' });
  assert.strictEqual(res.status, 400);
  assert.strictEqual({}.isAdmin, undefined);
});

test('N8 CSRF: form / text bodies are refused (415), broken JSON is a clean 400, huge body 413', async () => {
  assert.strictEqual((await post(null, { type: 'application/x-www-form-urlencoded', raw: 'lines=1+egg' })).status, 415);
  assert.strictEqual((await post(null, { type: 'text/plain', raw: '{"lines":["1 egg"]}' })).status, 415);
  const broken = await post(null, { raw: '{"lines": [' });
  assert.strictEqual(broken.status, 400);
  assert.ok(!(await broken.text()).includes('SyntaxError'), 'no parser details leak');
  assert.strictEqual((await post(null, { raw: JSON.stringify({ lines: ['x'.repeat(30000)] }) })).status, 413);
});

test('N9 search: works, and polluted / wildcard / injected queries -> 400', async () => {
  const ok = await search('search=oni');
  assert.strictEqual(ok.status, 200);
  assert.strictEqual((await ok.json()).ingredients[0].id, 'ing-onion');
  for (const query of ['', 'search=a', 'search=oni&search=garlic', 'search[x]=oni', 'search=%25', "search=a'%20OR%201=1--", 'search=<b>', 'search=oni&extra=1']) {
    assert.strictEqual((await search(query)).status, 400, query);
  }
});

test('N10 answers are safe JSON: no-store, nosniff, CSP none, no server details', async () => {
  const res = await post({ lines: ['1 egg'] });
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  assert.strictEqual(res.headers.get('x-powered-by'), null);
});
