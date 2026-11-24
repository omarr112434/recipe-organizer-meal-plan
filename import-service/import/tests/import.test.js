// The whole import flow over HTTP: link -> draft -> edit -> confirm (or discard).
// FAKED: Spoonacular, DNS, the Recipe Library and the import log (so no real API calls are spent
// and nothing is written to the append-only log). REAL: the ingredient dictionary on Neon (read-only).
const test = require('node:test');
const { mock } = require('node:test');
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });
if (!process.env.INGREDIENTS_DATABASE_URL || !process.env.JWT_SECRET) {
  test('needs import-service/.env (Neon database + secrets): get it privately from Ahmed Bassem', { skip: true }, () => {});
  return;
}
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const config = require('../../src/shared/config');
config.importDraftsTable = ''; // drafts in memory for the tests
const { createApp } = require('../../src/app');
const urlGuard = require('../backend/services/url-guard');
const spoonacular = require('../backend/services/spoonacular');
const recipeLibrary = require('../backend/services/recipe-library');
const photoCheck = require('../backend/services/photo-check');
const importQueue = require('../backend/services/import-queue');
const importService = require('../backend/services/import.service');
const worker = require('../../src/worker');
const importLog = require('../backend/repositories/import-log.repo');
const { drafts } = require('../backend/repositories/drafts.store');
const db = require('../../ingredients/backend/repositories/db');
const { AppError } = require('../../auth/backend/errors');

const sign = (sub) => jwt.sign({ sub, role: 'user' }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m' });
const sara = sign('sara');
const omar = sign('omar');

const COOKIES = {
  title: 'Best <b>Chocolate Chip</b> Cookies',
  servings: 48,
  readyInMinutes: 30,
  image: 'https://img.spoonacular.com/recipes/1-556x370.jpg',
  extendedIngredients: [{ original: '1 cup butter, softened' }, { original: '2 eggs' }, { original: '3 cups all-purpose flour' }, { original: '1 cup dragon fruit' }],
  analyzedInstructions: [{ steps: [{ step: 'Mix.' }, { step: 'Bake 10 minutes.' }] }]
};

let server;
let base;
let logged;
let calls;
let library;
let photoOk; // the photo check is faked here (no download); photo-check.test.js tests it for real

function call(method, url, { token = sara, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${base}/api/import${url}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
}
async function newDraft(token = sara) {
  const res = await call('POST', '/', { token, json: { url: 'https://www.allrecipes.com/recipe/10813/cookies/' } });
  assert.strictEqual(res.status, 201);
  return (await res.json()).draft;
}

test.before(async () => {
  mock.method(urlGuard, 'checkRecipeUrl', async (link) => {
    const shape = urlGuard.checkUrlShape(link);
    // pretend this name points to 127.0.0.1 (DNS rebinding)
    if (shape.host === 'rebind.evil.com') throw new AppError(400, 'INVALID_URL', 'That website is not allowed.');
    return shape;
  });
  mock.method(importLog, 'add', async (row) => { logged.push(row); });
  mock.method(importLog, 'userCallsLastHour', async () => calls.user);
  mock.method(importLog, 'callsToday', async () => calls.today);
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.beforeEach(() => {
  logged = [];
  calls = { user: 0, today: 0 };
  library = [];
  photoOk = true;
  mock.method(photoCheck, 'checkRecipePhoto', async (link) => {
    if (!photoOk) throw Object.assign(new Error('refused'), { reason: 'hidden data' });
    return link;
  });
  mock.method(spoonacular, 'extractRecipe', async () => structuredClone(COOKIES));
  mock.method(recipeLibrary, 'createRecipe', async (token, recipe) => {
    library.push({ token, recipe });
    return { id: 'recipe-1' };
  });
});
test.after(async () => {
  mock.restoreAll();
  await db.pool.end();
  server.close();
});

test('M1 AUTH: no token -> 401 on every import route', async () => {
  const id = '00000000-0000-4000-8000-000000000000';
  for (const [method, url] of [['POST', '/'], ['GET', `/drafts/${id}`], ['PATCH', `/drafts/${id}`], ['POST', `/drafts/${id}/confirm`], ['DELETE', `/drafts/${id}`]]) {
    assert.strictEqual((await call(method, url, { token: null, json: method === 'PATCH' || url === '/' ? {} : undefined })).status, 401, `${method} ${url}`);
  }
});

test('M2 a link becomes a draft: cleaned, normalized, fitted to the library limits, credited', async () => {
  const draft = await newDraft();
  assert.strictEqual(draft.title, 'Best Chocolate Chip Cookies');      // HTML removed
  assert.strictEqual(draft.servings, null);                            // 48 > 20: the user must choose
  assert.ok(draft.warnings.some((w) => w.includes('48 servings')));
  assert.deepStrictEqual(draft.ingredients[1], { line: '2 eggs', quantity: 2, unit: '', name: 'Egg', ingredientId: 'ing-egg', match: 'exact' });
  assert.strictEqual(draft.ingredients[3].ingredientId, null);         // dragon fruit: unknown
  assert.deepStrictEqual(draft.source, { url: 'https://www.allrecipes.com/recipe/10813/cookies/', name: 'www.allrecipes.com' });
  assert.strictEqual(draft.notes, 'Imported from www.allrecipes.com');
  assert.ok(!('userId' in draft));            // never sent to the browser
  assert.strictEqual(draft.status, 'draft');  // only the public state (draft / reading / failed)
  assert.ok(new Date(draft.expiresAt) - Date.now() <= 3600 * 1000);
  assert.deepStrictEqual(logged, [{ userId: 'sara', host: 'www.allrecipes.com', status: 'ok' }]);
});

test('M3 SSRF: bad / private links are refused, logged as blocked (alarm), and Spoonacular is never called', async () => {
  for (const [url, status] of [
    ['http://localhost:3001/api/admin', 'blocked'], ['https://169.254.169.254/latest/', 'blocked'], ['file:///etc/passwd', 'blocked'],
    ['https://rebind.evil.com/r', 'blocked'], ['http://www.allrecipes.com/r/1', 'invalid'], ['not a link', 'invalid']]) {
    logged = [];
    assert.strictEqual((await call('POST', '/', { json: { url } })).status, 400, url);
    assert.strictEqual(logged[0].status, status, url);
  }
  assert.strictEqual(spoonacular.extractRecipe.mock.callCount(), 0);
});

test('M4 limits: 6th import in an hour -> 429, app daily cap -> 503, no Spoonacular call', async () => {
  calls = { user: 5, today: 0 };
  assert.strictEqual((await call('POST', '/', { json: { url: 'https://www.allrecipes.com/r/1' } })).status, 429);
  calls = { user: 0, today: 45 };
  assert.strictEqual((await call('POST', '/', { json: { url: 'https://www.allrecipes.com/r/1' } })).status, 503);
  assert.strictEqual(spoonacular.extractRecipe.mock.callCount(), 0);
});

test('M5 a page that is not a recipe -> 422 and the call is logged as failed', async () => {
  spoonacular.extractRecipe.mock.mockImplementation(async () => ({ title: 'About us' }));
  assert.strictEqual((await call('POST', '/', { json: { url: 'https://www.allrecipes.com/about' } })).status, 422);
  assert.strictEqual(logged[0].status, 'failed');
});

test('M6 IDOR: another user can not read, edit, confirm or delete my draft (404)', async () => {
  const draft = await newDraft(sara);
  assert.strictEqual((await call('GET', `/drafts/${draft.id}`, { token: omar })).status, 404);
  assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { token: omar, json: { title: 'Mine now' } })).status, 404);
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`, { token: omar })).status, 404);
  assert.strictEqual((await call('DELETE', `/drafts/${draft.id}`, { token: omar })).status, 404);
  assert.strictEqual((await call('GET', `/drafts/${draft.id}`)).status, 200); // still there for Sara
});

test('M7 editing: XSS, unknown ids/units, mass assignment and bad numbers are refused', async () => {
  const draft = await newDraft();
  const good = { name: 'Egg', quantity: 2, unit: '', ingredientId: 'ing-egg' };
  const bad = [
    { title: '<script>alert(1)</script>' }, { notes: 'x<img src=x onerror=alert(1)>' }, { steps: ['<b>Bake</b>'] },
    { servings: 0 }, { servings: 21 }, { servings: 2.5 }, { userId: 'omar' }, { expiresAt: 9999999999 },
    { source: { url: 'https://evil.com', name: 'evil' } }, { ingredients: [{ ...good, quantity: -1 }] },
    { ingredients: [{ ...good, quantity: 99999 }] }, { ingredients: [{ ...good, quantity: 0.004 }] }, { ingredients: [{ ...good, quantity: '2; DROP TABLE x' }] }, { ingredients: [{ ...good, extra: 1 }] }, {},
    { ingredients: [{ ...good, ingredientId: 'ing-unicorn' }] }, { ingredients: [{ ...good, unit: 'bucket' }] }
  ];
  for (const json of bad) assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { json })).status, 400, JSON.stringify(json).slice(0, 60));
});

test('M8 confirm: incomplete -> 400; fixed -> saved in the library with the user token, draft deleted', async () => {
  const draft = await newDraft();
  let res = await call('POST', `/drafts/${draft.id}/confirm`);
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).error.message, /servings/);

  const ingredients = draft.ingredients.filter((item) => item.ingredientId).map(({ name, quantity, unit, ingredientId }) => ({ name, quantity, unit, ingredientId }));
  ingredients[0].name = 'Something else'; // the name of a matched ingredient comes from the dictionary
  res = await call('PATCH', `/drafts/${draft.id}`, { json: { servings: 12, ingredients } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).draft.ingredients[0].name, 'Butter');

  res = await call('POST', `/drafts/${draft.id}/confirm`);
  assert.strictEqual(res.status, 201);
  assert.deepStrictEqual(await res.json(), { recipeId: 'recipe-1' });
  assert.strictEqual(library[0].token, sara);
  // exactly the fields the Recipe Library accepts, with the checked photo link
  assert.deepStrictEqual(Object.keys(library[0].recipe).sort(), ['imageUrl', 'ingredients', 'notes', 'servings', 'sourceUrl', 'steps', 'title']);
  assert.strictEqual(library[0].recipe.imageUrl, 'https://img.spoonacular.com/recipes/1-556x370.jpg');
  assert.deepStrictEqual(library[0].recipe.ingredients[1], { ingredientId: 'ing-egg', name: 'Egg', quantity: 2, unit: '' });
  assert.strictEqual((await call('GET', `/drafts/${draft.id}`)).status, 404); // deleted after saving
});

async function readyDraft() {
  const draft = await newDraft();
  const ingredients = draft.ingredients.filter((item) => item.ingredientId).map(({ name, quantity, unit, ingredientId }) => ({ name, quantity, unit, ingredientId }));
  assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { json: { servings: 12, ingredients } })).status, 200);
  return draft;
}

test('M8c photo that fails the check (e.g. hidden location data): the recipe is saved WITHOUT it', async () => {
  const draft = await readyDraft();
  photoOk = false;
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 201);
  assert.strictEqual('imageUrl' in library[0].recipe, false);
});

test('M8b photo: can be removed, can NOT be swapped for another link; removed -> not sent', async () => {
  const draft = await readyDraft();
  assert.strictEqual(draft.image, 'https://img.spoonacular.com/recipes/1-556x370.jpg');
  assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { json: { image: 'https://evil.com/x.jpg' } })).status, 400);
  const res = await call('PATCH', `/drafts/${draft.id}`, { json: { image: null } });
  assert.strictEqual((await res.json()).draft.image, null);
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 201);
  assert.strictEqual('imageUrl' in library[0].recipe, false);
});

test('M9 double click: two confirms at once -> one saves, the other gets 409', async () => {
  const draft = await readyDraft();
  recipeLibrary.createRecipe.mock.mockImplementation(async (token, recipe) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    library.push({ token, recipe });
    return { id: 'recipe-2' };
  });
  const [a, b] = await Promise.all([call('POST', `/drafts/${draft.id}/confirm`), call('POST', `/drafts/${draft.id}/confirm`)]);
  assert.deepStrictEqual([a.status, b.status].sort(), [201, 409]);
  assert.strictEqual(library.length, 1);
});

test('M10 library refuses (duplicate) or is down -> clear error and the draft is KEPT for a retry', async () => {
  const draft = await readyDraft();
  recipeLibrary.createRecipe.mock.mockImplementation(async () => { throw new AppError(409, 'CONFLICT', 'You already have a recipe with this title.'); });
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 409);
  recipeLibrary.createRecipe.mock.mockImplementation(async () => { throw new AppError(502, 'SAVE_FAILED', 'down'); });
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 502);
  assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { json: { title: 'Cookies v2' } })).status, 200); // still editable
});

// ------------------------------------------------------------------------------- the SQS queue
function useQueue(t) {
  const sent = [];
  t.mock.method(importQueue, 'enabled', () => true);
  t.mock.method(importQueue, 'send', async (job) => { sent.push(job); });
  return sent;
}

test('Q1 with the queue: 202 at once, ONE job with only ids + the checked link, no editing/saving while reading', async (t) => {
  const sent = useQueue(t);
  const res = await call('POST', '/', { json: { url: 'https://www.allrecipes.com/recipe/10813/cookies/' } });
  assert.strictEqual(res.status, 202);
  const { draft } = await res.json();
  assert.strictEqual(draft.status, 'reading');
  assert.strictEqual(spoonacular.extractRecipe.mock.callCount(), 0);             // nothing slow in the request
  assert.deepStrictEqual(sent, [{ draftId: draft.id, userId: 'sara', url: 'https://www.allrecipes.com/recipe/10813/cookies/', host: 'www.allrecipes.com' }]);
  assert.ok(!JSON.stringify(sent).includes(sara), 'the login token is never put on the queue');
  assert.deepStrictEqual(logged, [{ userId: 'sara', host: 'www.allrecipes.com', status: 'ok' }]); // counted for the budget NOW
  assert.strictEqual((await (await call('GET', `/drafts/${draft.id}`)).json()).draft.status, 'reading');
  assert.strictEqual((await call('PATCH', `/drafts/${draft.id}`, { json: { title: 'Hack' } })).status, 409);
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 409);
  assert.strictEqual((await call('GET', `/drafts/${draft.id}`, { token: omar })).status, 404);  // still only mine
});

test('Q2 the worker fills the draft once; the same message again changes nothing', async (t) => {
  useQueue(t);
  const { draft } = await (await call('POST', '/', { json: { url: 'https://www.allrecipes.com/recipe/10813/cookies/' } })).json();
  const source = { url: 'https://www.allrecipes.com/recipe/10813/cookies/', host: 'www.allrecipes.com' };
  assert.strictEqual(await importService.fillDraft('sara', draft.id, source), 'filled');
  const ready = (await (await call('GET', `/drafts/${draft.id}`)).json()).draft;
  assert.strictEqual(ready.status, 'draft');
  assert.strictEqual(ready.id, draft.id);
  assert.strictEqual(ready.title, 'Best Chocolate Chip Cookies');
  assert.strictEqual(await importService.fillDraft('sara', draft.id, source), 'skipped'); // delivered twice
  assert.strictEqual(spoonacular.extractRecipe.mock.callCount(), 1);
});

test('Q3 not a recipe -> "failed" with a message, no retry; Spoonacular timeout -> retry, and on the 3rd try the user is told', async (t) => {
  useQueue(t);
  const source = { url: 'https://www.allrecipes.com/recipe/10813/cookies/', host: 'www.allrecipes.com' };
  const first = (await (await call('POST', '/', { json: { url: source.url } })).json()).draft;
  t.mock.method(spoonacular, 'extractRecipe', async () => { throw new AppError(422, 'NOT_A_RECIPE', 'That page does not look like a recipe.'); });
  assert.strictEqual(await importService.fillDraft('sara', first.id, source), 'failed');
  const failed = (await (await call('GET', `/drafts/${first.id}`)).json()).draft;
  assert.strictEqual(failed.status, 'failed');
  assert.strictEqual(failed.error, 'That page does not look like a recipe.');

  const second = (await (await call('POST', '/', { json: { url: source.url } })).json()).draft;
  t.mock.method(spoonacular, 'extractRecipe', async () => { throw new AppError(504, 'TIMEOUT', 'The recipe website took too long.'); });
  await assert.rejects(importService.fillDraft('sara', second.id, source), { status: 504 }); // SQS will retry
  assert.strictEqual((await (await call('GET', `/drafts/${second.id}`)).json()).draft.status, 'reading');
  await assert.rejects(importService.fillDraft('sara', second.id, source, { lastTry: true }), { status: 504 });
  assert.strictEqual((await (await call('GET', `/drafts/${second.id}`)).json()).draft.status, 'failed');
});

test('Q4 the queue is down -> 503, and no half-made draft is left behind', async (t) => {
  t.mock.method(importQueue, 'enabled', () => true);
  t.mock.method(importQueue, 'send', async () => { throw Object.assign(new Error('down'), { name: 'QueueDoesNotExist' }); });
  const before = drafts().items.size;
  const res = await call('POST', '/', { json: { url: 'https://www.allrecipes.com/recipe/10813/cookies/' } });
  assert.strictEqual(res.status, 503);
  assert.strictEqual(drafts().items.size, before); // the "reading" draft was removed again
  assert.deepStrictEqual(logged, []); // not counted against the budget
});

test('Q5 the worker does not trust messages: bad shape, unknown or foreign draft, changed host -> reported as failed', async (t) => {
  const sent = useQueue(t);
  const { draft } = await (await call('POST', '/', { json: { url: 'https://www.allrecipes.com/recipe/10813/cookies/' } })).json();
  const job = sent[0];
  const record = (body, id) => ({ messageId: id, body: typeof body === 'string' ? body : JSON.stringify(body), attributes: { ApproximateReceiveCount: '1' } });
  const result = await worker.handler({ Records: [
    record('not json', 'm1'),
    record({ ...job, extra: 'x' }, 'm2'),                                    // unknown field
    record({ ...job, userId: 'omar' }, 'm3'),                                // someone else's draft id
    record({ ...job, host: 'evil.com' }, 'm4'),                              // host does not match the link
    record({ ...job, url: 'http://169.254.169.254/latest/' }, 'm5'),         // SSRF smuggled into a message
    record(job, 'm6')                                                        // the real job: works
  ] });
  assert.deepStrictEqual(result.batchItemFailures.map((f) => f.itemIdentifier), ['m1', 'm2', 'm3', 'm4', 'm5']);
  assert.strictEqual((await (await call('GET', `/drafts/${draft.id}`)).json()).draft.status, 'draft');
});

test('M11 expired drafts are gone (404) even before DynamoDB removes them; discard works', async () => {
  const draft = await newDraft();
  drafts().items.get(`sara|${draft.id}`).draft.expiresAt = Math.floor(Date.now() / 1000) - 1;
  assert.strictEqual((await call('GET', `/drafts/${draft.id}`)).status, 404);
  assert.strictEqual((await call('POST', `/drafts/${draft.id}/confirm`)).status, 404);

  const other = await newDraft();
  assert.strictEqual((await call('DELETE', `/drafts/${other.id}`)).status, 204);
  assert.strictEqual((await call('GET', `/drafts/${other.id}`)).status, 404);
  assert.strictEqual((await call('GET', '/drafts/not-a-uuid')).status, 400);
});
