// Private notes are encrypted with KMS envelope encryption before they reach the database.
//   npm test                                              -> memory store
//   TEST_RECIPES_DATABASE_URL=postgresql://... npm test   -> also checks the stored row on Neon
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { tokenFor, call } = require('../../backend/tests/helpers');
const { createApp } = require('../../backend/app');
const memoryStore = require('../../backend/storage/memoryStore');
const libraryRecipes = require('../../backend/integrations/libraryRecipes');
const { createRecipeLibrary } = require('../backend');
const { createNotesCrypto, isEncrypted } = require('../backend/notesCrypto');
const { createFakeKms } = require('./fakeKms');

const userId = `test-notes-${randomUUID().slice(0, 8)}`;
const token = tokenFor(userId);
const onPostgres = Boolean(process.env.TEST_RECIPES_DATABASE_URL);
const SECRET = 'Grandma\'s secret: a spoon of cumin and 2 cloves of garlic 🧄 (do not tell anyone)';
const images = { viewUrl: async () => null, uploadUrl: async () => '', remove: async () => {} };

let repo;
let kms;
let base;
let server;

before(async () => {
  repo = onPostgres
    ? require('../backend/repository/postgres').create({ databaseUrl: process.env.TEST_RECIPES_DATABASE_URL })
    : require('../backend/repository/memory').create();
  kms = createFakeKms();
  const library = createRecipeLibrary({ repo, images, notes: createNotesCrypto({ kms }), limits: { maxReads: 10000, maxWrites: 10000 } });
  server = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary: library }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  if (onPostgres) {
    const client = await repo.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      await client.query('DELETE FROM recipes WHERE user_id = $1', [userId]);
      await client.query('COMMIT');
    } finally {
      client.release();
      await repo.close();
    }
  }
});

const req = (method, path, options) => call(base, method, path, options);
const body = (title, notes) => ({ title, notes, steps: ['Cook.'], servings: 2, ingredients: [{ name: 'Rice', quantity: 1, unit: 'cup' }] });

// ---------- through the API: what the user sees vs. what the database stores ----------

test('E01 the user sees the note; the database only holds ciphertext', async () => {
  const created = await req('POST', '/api/recipes', { token, body: body('Secret stew', SECRET) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.notes, SECRET);
  assert.equal((await req('GET', `/api/recipes/${created.body.id}`, { token })).body.notes, SECRET);

  const stored = await repo.findRecipe(userId, created.body.id);
  assert.equal(isEncrypted(stored.notes), true, stored.notes.slice(0, 40));
  assert.equal(stored.notes.includes('cumin'), false, 'no plain text in the database');
});

test('E02 the same note saved twice gives different ciphertext (fresh key and IV each time)', async () => {
  const a = (await req('POST', '/api/recipes', { token, body: body('Twin one', 'same words') })).body;
  const b = (await req('POST', '/api/recipes', { token, body: body('Twin two', 'same words') })).body;
  const storedA = (await repo.findRecipe(userId, a.id)).notes;
  const storedB = (await repo.findRecipe(userId, b.id)).notes;
  assert.notEqual(storedA, storedB);
});

test('E03 editing the note re-encrypts it; editing other fields keeps it readable', async () => {
  const recipe = (await req('POST', '/api/recipes', { token, body: body('Changing note', 'first') })).body;
  const before = (await repo.findRecipe(userId, recipe.id)).notes;
  const edited = await req('PATCH', `/api/recipes/${recipe.id}`, { token, body: { version: 1, notes: 'second' } });
  assert.equal(edited.body.notes, 'second');
  assert.notEqual((await repo.findRecipe(userId, recipe.id)).notes, before);
  const renamed = await req('PATCH', `/api/recipes/${recipe.id}`, { token, body: { version: 2, title: 'Changing note v2' } });
  assert.equal(renamed.body.notes, 'second');
});

test('E04 an empty note stays empty and does not call KMS', async () => {
  const calls = kms.calls.generateDataKey;
  const recipe = (await req('POST', '/api/recipes', { token, body: body('No notes', '') })).body;
  assert.equal(recipe.notes, '');
  assert.equal((await repo.findRecipe(userId, recipe.id)).notes, '');
  assert.equal(kms.calls.generateDataKey, calls);
});

test('E05 KMS down: saving a note fails safely (503) and nothing is stored in plain text', async () => {
  const downKms = { generateDataKey: async () => { throw Object.assign(new Error('down'), { name: 'KMSInternalException' }); }, decrypt: kms.decrypt };
  const downLibrary = createRecipeLibrary({ repo, images, notes: createNotesCrypto({ kms: downKms }) });
  const downServer = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary: downLibrary }).listen(0, '127.0.0.1');
  await once(downServer, 'listening');
  try {
    const result = await call(`http://127.0.0.1:${downServer.address().port}`, 'POST', '/api/recipes', { token, body: body('Never saved', 'secret') });
    assert.equal(result.status, 503, JSON.stringify(result.body));
    assert.equal(result.body.error.code, 'ENCRYPTION_UNAVAILABLE');
    const list = await req('GET', '/api/recipes?q=never', { token });
    assert.deepEqual(list.body, [], 'the recipe was not saved at all');
  } finally {
    downServer.close();
  }
});

test('E06 opening a note does not call KMS again for a few minutes (data key cache)', async () => {
  const recipe = (await req('POST', '/api/recipes', { token, body: body('Popular dish', 'read me often') })).body;
  const first = kms.calls.decrypt;
  for (let i = 0; i < 5; i += 1) await req('GET', `/api/recipes/${recipe.id}`, { token });
  assert.ok(kms.calls.decrypt - first <= 1, `KMS decrypt called ${kms.calls.decrypt - first} times for 5 reads`);
});

// ---------- the crypto itself ----------

test('E07 a note moved to another user or recipe cannot be opened (encryption context)', async () => {
  const crypto = createNotesCrypto({ kms: createFakeKms() });
  const sealed = await crypto.encrypt('only for alice', { userId: 'alice', recipeId: 'r1' });
  assert.equal(await crypto.decrypt(sealed, { userId: 'alice', recipeId: 'r1' }), 'only for alice');
  assert.equal(await crypto.decrypt(sealed, { userId: 'bob', recipeId: 'r1' }), '', 'another user');
  assert.equal(await crypto.decrypt(sealed, { userId: 'alice', recipeId: 'r2' }), '', 'another recipe');
});

test('E08 any change to the stored ciphertext is detected (AES-GCM integrity)', async () => {
  const crypto = createNotesCrypto({ kms: createFakeKms() });
  const sealed = await crypto.encrypt('do not change me', { userId: 'u', recipeId: 'r' });
  const parts = sealed.split(':');
  const data = Buffer.from(parts[5], 'base64');
  data[0] ^= 1; // flip one bit
  parts[5] = data.toString('base64');
  assert.equal(await crypto.decrypt(parts.join(':'), { userId: 'u', recipeId: 'r' }), '');
});

test('E09 the stored format is exactly kms:v1:<locked key>:<iv>:<tag>:<ciphertext>', async () => {
  const crypto = createNotesCrypto({ kms: createFakeKms() });
  const sealed = await crypto.encrypt('x'.repeat(1000), { userId: 'u', recipeId: 'r' });
  assert.match(sealed, /^kms:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.ok(sealed.length < 8000, `a 1000-character note takes ${sealed.length} characters (database limit 8000)`);
  assert.equal(isEncrypted('just text'), false);
});
