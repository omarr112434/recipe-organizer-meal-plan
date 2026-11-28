// The Recipe Library client on its own, with a FAKE library (no network).
const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/shared/config');
const { createRecipe } = require('../backend/services/recipe-library');

const answer = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const statusOf = async (promise) => promise.then(() => 'ok', (error) => error.status);

test('R1 sends the user token to the FIXED library address, no redirects, with a time limit', async () => {
  let seen;
  const result = await createRecipe('user-token', { title: 'Cake' }, async (url, options) => {
    seen = { url, options };
    return new Response(JSON.stringify({ recipe: { id: 'r1' } }), { status: 201 });
  });
  assert.deepStrictEqual(result, { id: 'r1' });
  assert.strictEqual(seen.url, `${config.recipeLibraryUrl}/api/recipes`);
  assert.strictEqual(seen.options.headers.Authorization, 'Bearer user-token');
  assert.strictEqual(seen.options.redirect, 'error');
  assert.ok(seen.options.signal instanceof AbortSignal);
});

test('R2 library answers become safe answers; HTML in their message is never passed on', async () => {
  assert.strictEqual(await statusOf(createRecipe('t', {}, answer(409, { error: { message: 'You already have a recipe with this title.' } }))), 409);
  assert.strictEqual(await statusOf(createRecipe('t', {}, answer(400, { error: { message: 'Title is too short.' } }))), 400);
  await assert.rejects(createRecipe('t', {}, answer(400, { error: { message: '<img src=x onerror=alert(1)>' } })), (error) => !error.message.includes('<'));
  assert.strictEqual(await statusOf(createRecipe('t', {}, answer(401, {}))), 401);
  assert.strictEqual(await statusOf(createRecipe('t', {}, answer(404, 'Not found'))), 503); // endpoint not there yet
  assert.strictEqual(await statusOf(createRecipe('t', {}, answer(500, 'boom'))), 502);
  assert.strictEqual(await statusOf(createRecipe('t', {}, async () => { throw new TypeError('fetch failed'); })), 502);
});
