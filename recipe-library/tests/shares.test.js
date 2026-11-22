// Share links: normal, wrong input and security cases.
//   npm test                                              -> memory store
//   TEST_RECIPES_DATABASE_URL=postgresql://... npm test   -> the real tables + open_shared_recipe() on Neon
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { tokenFor, call } = require('../../backend/tests/helpers');
const { createApp } = require('../../backend/app');
const memoryStore = require('../../backend/storage/memoryStore');
const libraryRecipes = require('../../backend/integrations/libraryRecipes');
const { createRecipeLibrary } = require('../backend');
const { testNotes } = require('./fakeKms');
const { hashOf } = require('../backend/shareService');

const run = randomUUID().slice(0, 8);
const ownerId = `test-share-owner-${run}`;
const otherId = `test-share-other-${run}`;
const owner = tokenFor(ownerId);
const other = tokenFor(otherId);
const onPostgres = Boolean(process.env.TEST_RECIPES_DATABASE_URL);

let base;
let server;
let repo;
const ids = {};
const stored = new Map(); // pretend S3
const images = {
  viewUrl: async (key) => `http://localhost:4566/team07-recipe-images/${key}?X-Amz-Expires=600`,
  uploadUrl: async () => '',
  remove: async (key) => { stored.delete(key); },
  head: async (key, n) => (stored.has(key) ? { bytes: stored.get(key).subarray(0, n), size: stored.get(key).length } : null),
  read: async (key) => stored.get(key) || null,
  put: async (key, bytes) => { stored.set(key, Buffer.from(bytes)); }
};
const PNG = require('./photos').png({ metadata: false });

const recipeBody = (title) => ({
  title,
  steps: ['Boil water.', 'Cook the pasta.'],
  notes: 'Secret family trick.',
  servings: 2,
  ingredients: [{ name: 'Pasta', quantity: 200, unit: 'g' }, { name: 'Salt', quantity: null, unit: '' }]
});

before(async () => {
  if (onPostgres) {
    repo = require('../backend/repository/postgres').create({ databaseUrl: process.env.TEST_RECIPES_DATABASE_URL });
  } else {
    repo = require('../backend/repository/memory').create();
  }
  const library = createRecipeLibrary({ notes: testNotes(), repo, images, limits: { maxReads: 10000, maxWrites: 10000 }, publicLimits: { maxWrites: 10000 } });
  server = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary: library }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  if (onPostgres) {
    const client = await repo.pool.connect();
    try {
      for (const userId of [ownerId, otherId]) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
        await client.query('DELETE FROM recipes WHERE user_id = $1', [userId]); // links go with the recipe
        await client.query('COMMIT');
      }
    } finally {
      client.release();
      await repo.close();
    }
  }
});

const req = (method, path, options) => call(base, method, path, options);
const open = (code) => req('POST', '/api/shared/open', { body: { code } }); // no token: a friend without an account

function expectError(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error.code, code);
}

// ---------- normal ----------

test('SH01 the owner makes a 24-hour link: 201, code shown once', async () => {
  ids.recipe = (await req('POST', '/api/recipes', { token: owner, body: recipeBody('Shared pasta') })).body.id;
  const made = await req('POST', `/api/recipes/${ids.recipe}/shares`, { token: owner, body: { hours: 24 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.match(made.body.code, /^[A-Za-z0-9_-]{43}$/);
  const hours = (Date.parse(made.body.expiresAt) - Date.parse(made.body.createdAt)) / 3600000;
  assert.ok(Math.abs(hours - 24) < 0.01, `expires in ${hours} hours`);
  ids.code = made.body.code;
  ids.share = made.body.id;
});

test('SH02 a friend WITHOUT an account opens it: only the recipe, nothing about the owner', async () => {
  const shared = await open(ids.code);
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.equal(shared.body.title, 'Shared pasta');
  assert.deepEqual(shared.body.ingredients, [{ name: 'Pasta', quantity: 200, unit: 'g' }, { name: 'Salt', quantity: null, unit: '' }]);
  assert.deepEqual(Object.keys(shared.body).sort(), ['expiresAt', 'imageUrl', 'ingredients', 'notes', 'servings', 'steps', 'title', 'updatedAt']);
  assert.doesNotMatch(JSON.stringify(shared.body), new RegExp(`${ownerId}|${ids.recipe}`), 'no owner id, no recipe id');
  assert.equal(shared.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(shared.headers.get('cache-control'), 'no-store');
});

test('SH03 the owner sees the link with its view count, never the code', async () => {
  const list = await req('GET', `/api/recipes/${ids.recipe}/shares`, { token: owner });
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].viewCount, 1);
  assert.deepEqual(Object.keys(list.body[0]).sort(), ['createdAt', 'expiresAt', 'id', 'viewCount']);
});

test('SH04 an edit to the recipe shows through the same link', async () => {
  const current = (await req('GET', `/api/recipes/${ids.recipe}`, { token: owner })).body;
  await req('PATCH', `/api/recipes/${ids.recipe}`, { token: owner, body: { version: current.version, title: 'Shared pasta v2' } });
  assert.equal((await open(ids.code)).body.title, 'Shared pasta v2');
});

test('SH05 "Stop sharing": 204, then the link gives 404 at once', async () => {
  expectError(await req('DELETE', `/api/recipes/${ids.recipe}/shares/${ids.share}`, { token: owner }), 204);
  expectError(await open(ids.code), 404, 'SHARE_NOT_FOUND');
  assert.deepEqual((await req('GET', `/api/recipes/${ids.recipe}/shares`, { token: owner })).body, []);
  expectError(await req('DELETE', `/api/recipes/${ids.recipe}/shares/${ids.share}`, { token: owner }), 404);
});

test('SH06 deleting the recipe kills its links', async () => {
  const id = (await req('POST', '/api/recipes', { token: owner, body: recipeBody('Soon deleted') })).body.id;
  const { code } = (await req('POST', `/api/recipes/${id}/shares`, { token: owner, body: { hours: 1 } })).body;
  assert.equal((await open(code)).status, 200);
  await req('DELETE', `/api/recipes/${id}`, { token: owner });
  expectError(await open(code), 404);
});

test('SH07 an expired link gives 404', { skip: onPostgres ? 'memory store only (needs a clock change)' : false }, async () => {
  const made = (await req('POST', `/api/recipes/${ids.recipe}/shares`, { token: owner, body: { hours: 1 } })).body;
  assert.equal((await open(made.code)).status, 200);
  repo.expireShareForTests(made.id);
  expectError(await open(made.code), 404);
});

// ---------- wrong input ----------

test('SH08 hours must be a whole number from 1 to 168 -> 400; extra fields -> 400', async () => {
  for (const body of [{ hours: 0 }, { hours: 169 }, { hours: 1.5 }, { hours: '24' }, {}, { hours: 24, userId: otherId }, { hours: 24, expiresAt: '2099-01-01' }]) {
    expectError(await req('POST', `/api/recipes/${ids.recipe}/shares`, { token: owner, body }), 400);
  }
});

test('SH09 at most 5 active links per recipe -> the 6th gives 400', async () => {
  const id = (await req('POST', '/api/recipes', { token: owner, body: recipeBody('Popular dish') })).body.id;
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await req('POST', `/api/recipes/${id}/shares`, { token: owner, body: { hours: 2 } })).status, 201);
  }
  expectError(await req('POST', `/api/recipes/${id}/shares`, { token: owner, body: { hours: 2 } }), 400);
});

// ---------- security ----------

test('SH10 another user cannot make, list or stop links on my recipe -> 404', async () => {
  const fresh = (await req('POST', `/api/recipes/${ids.recipe}/shares`, { token: owner, body: { hours: 3 } })).body;
  expectError(await req('POST', `/api/recipes/${ids.recipe}/shares`, { token: other, body: { hours: 3 } }), 404);
  expectError(await req('GET', `/api/recipes/${ids.recipe}/shares`, { token: other }), 404);
  expectError(await req('DELETE', `/api/recipes/${ids.recipe}/shares/${fresh.id}`, { token: other }), 404);
  assert.equal((await open(fresh.code)).status, 200, 'still works for the owner\'s friend');
  ids.liveCode = fresh.code;
});

test('SH11 making or listing links needs a login -> 401', async () => {
  expectError(await req('POST', `/api/recipes/${ids.recipe}/shares`, { body: { hours: 3 } }), 401);
  expectError(await req('GET', `/api/recipes/${ids.recipe}/shares`), 401);
});

test('SH12 guessed, changed or odd codes all give the same 404 (nothing to learn)', async () => {
  const changed = `${ids.liveCode.slice(0, -1)}${ids.liveCode.endsWith('A') ? 'B' : 'A'}`;
  const tries = [
    { code: changed },
    { code: 'A'.repeat(43) },
    { code: hashOf(ids.liveCode) }, // the stored hash is useless as a code
    { code: "' OR '1'='1" },
    { code: ids.liveCode + 'x' },
    { code: 12345 },
    { code: [ids.liveCode] },
    { code: ids.liveCode, extra: 1 }
  ];
  for (const body of tries) {
    const result = await req('POST', '/api/shared/open', { body });
    expectError(result, 404, 'SHARE_NOT_FOUND');
    assert.equal(result.body.error.message, 'This link does not work: it is wrong, expired or was stopped.');
  }
  expectError(await req('POST', '/api/shared/open', { raw: `code=${ids.liveCode}`, contentType: 'application/x-www-form-urlencoded' }), 415);
});

test('SH15 a shared recipe WITH a photo: the picture comes inside the answer, the S3 address (owner id) never does', async () => {
  const id = (await req('POST', '/api/recipes', { token: owner, body: recipeBody('Photo dish') })).body.id;
  const link = (await req('POST', `/api/recipes/${id}/image`, { token: owner, body: { contentType: 'image/png', size: PNG.length } })).body;
  stored.set(link.imageKey, PNG); // the browser uploads a real PNG
  const saved = await req('PATCH', `/api/recipes/${id}`, { token: owner, body: { version: 1, imageKey: link.imageKey } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.match(saved.body.imageUrl, /team07-recipe-images\/recipes\//, 'the owner gets a normal short-lived link');

  const { code } = (await req('POST', `/api/recipes/${id}/shares`, { token: owner, body: { hours: 1 } })).body;
  const shared = await open(code);
  assert.equal(shared.status, 200);
  assert.ok(shared.body.imageUrl.startsWith('data:image/png;base64,'), 'the visitor gets the picture itself');
  assert.equal(Buffer.from(shared.body.imageUrl.split(',')[1], 'base64').equals(PNG), true);
  const text = JSON.stringify(shared.body);
  assert.equal(text.includes(ownerId), false, 'no owner id anywhere, also not in the photo');
  assert.equal(text.includes(id), false, 'no recipe id anywhere');
  assert.equal(text.includes('team07-recipe-images'), false, 'no S3 address');
});

test('SH13 a login token does not change what a shared link shows (no extra data for logged-in users)', async () => {
  const anonymous = (await open(ids.liveCode)).body;
  const withToken = (await req('POST', '/api/shared/open', { token: other, body: { code: ids.liveCode } })).body;
  delete anonymous.expiresAt;
  delete withToken.expiresAt;
  assert.deepEqual(Object.keys(withToken).sort(), Object.keys(anonymous).sort());
});

test('SH14 trying many codes from one address -> 429 with Retry-After', async () => {
  const library = createRecipeLibrary({ notes: testNotes(), repo: require('../backend/repository/memory').create(), images, publicLimits: { maxWrites: 3 } });
  const small = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary: library }).listen(0, '127.0.0.1');
  await once(small, 'listening');
  const smallBase = `http://127.0.0.1:${small.address().port}`;
  try {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await call(smallBase, 'POST', '/api/shared/open', { body: { code: 'B'.repeat(43) } })).status);
    }
    assert.deepEqual(statuses, [404, 404, 404, 429, 429]);
  } finally {
    small.close();
  }
});
