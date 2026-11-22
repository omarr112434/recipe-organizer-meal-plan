// Login compatibility with Ahmed Bassem's auth service (import-service/auth):
// a token made by HIS signAccessToken() must open the Recipe Library, and his other tokens must not.
// Both sides use the same JWT_SECRET (on this PC: backend/.env, which docker compose also gives to
// the auth service, see infra/floci/docker-compose.yml).
// Skipped when import-service has no node_modules (e.g. the backend-only GitHub job).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { call } = require('../../backend/tests/helpers'); // sets JWT_SECRET for the tests first
const { testNotes } = require('./fakeKms');

const importService = path.resolve(__dirname, '../../import-service');
const available = fs.existsSync(path.join(importService, 'node_modules', 'jsonwebtoken'));
const skip = available ? false : 'import-service/node_modules missing (run npm ci in import-service)';

let base;
let server;
let tokens;

before(async () => {
  if (!available) return;
  process.env.OTP_SECRET = 'other-secret-for-mfa-tokens-in-tests-0123456789'; // Bassem: must differ from JWT_SECRET
  tokens = require(path.join(importService, 'auth/backend/services/tokens.js'));
  const { createApp } = require('../../backend/app');
  const memoryStore = require('../../backend/storage/memoryStore');
  const libraryRecipes = require('../../backend/integrations/libraryRecipes');
  const { createRecipeLibrary } = require('../backend');
  const recipeLibrary = createRecipeLibrary({ notes: testNotes(),
    repo: require('../backend/repository/memory').create(),
    images: { viewUrl: async () => null, uploadUrl: async () => '', remove: async () => {} }
  });
  server = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  if (server) server.close();
});

test('A01 an access token from Bassem\'s login opens the Recipe Library (user and admin)', { skip }, async () => {
  const user = { id: randomUUID(), role: 'user' }; // his users table uses UUID ids
  const token = tokens.signAccessToken(user);
  const created = await call(base, 'POST', '/api/recipes', {
    token,
    body: { title: 'From the login page', steps: ['Cook.'], servings: 2, ingredients: [{ name: 'Rice', quantity: 1, unit: 'cup' }] }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const list = await call(base, 'GET', '/api/recipes', { token });
  assert.deepEqual(list.body.map((recipe) => recipe.title), ['From the login page']);

  const admin = tokens.signAccessToken({ id: randomUUID(), role: 'admin' });
  const adminList = await call(base, 'GET', '/api/recipes', { token: admin });
  assert.equal(adminList.status, 200);
  assert.deepEqual(adminList.body, [], 'an admin still only sees their own recipes');
});

test('A02 Bassem\'s login-step (MFA) token is NOT accepted as a login', { skip }, async () => {
  const mfa = tokens.signMfaToken(randomUUID());
  const result = await call(base, 'GET', '/api/recipes', { token: mfa });
  assert.equal(result.status, 401);
});
