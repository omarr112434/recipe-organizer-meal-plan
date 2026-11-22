// End-to-end tests for the Recipe Library API: normal, wrong input and security cases.
//   npm test                                                   -> in-memory recipe store
//   TEST_RECIPES_DATABASE_URL=postgresql://... npm test        -> the real tables on Neon
//     (uses random user ids and deletes its own rows afterwards)
const need = require('../backend/packages'); // the API's installed packages (backend/node_modules)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { tokenFor, call, secret } = require('../../backend/tests/helpers');
const jwt = need('jsonwebtoken');
const { createApp } = require('../../backend/app');
const memoryStore = require('../../backend/storage/memoryStore');
const libraryRecipes = require('../../backend/integrations/libraryRecipes');
const { createRecipeLibrary } = require('../backend');
const { testNotes } = require('./fakeKms');
const imageService = require('../backend/imageService');

const run = randomUUID().slice(0, 8);
const aliceId = `test-alice-${run}`;
const bobId = `test-bob-${run}`;
const alice = tokenFor(aliceId);
const bob = tokenFor(bobId);

let api;
const removedImages = [];
const uploaded = new Map(); // pretend S3: key -> the bytes the browser uploaded

// first bytes of real photo formats, and a web page pretending to be a photo
const photos = require('./photos');
const PNG = photos.png({ metadata: false });
const JPEG = photos.jpeg({ metadata: false });
const WEBP = photos.webp({ metadata: false });
const HTML = Buffer.from('<html><script>alert(1)</script></html>');
const ids = {};

const soup = () => ({
  title: 'Lentil soup',
  steps: ['Fry the onion.', 'Add lentils and water, cook 20 minutes.'],
  notes: 'Good with lemon.',
  servings: 2,
  ingredients: [
    { ingredientId: 'ing-red-lentil', name: 'Red lentils', quantity: 200, unit: 'g' },
    { ingredientId: 'ing-onion', name: 'Onion', quantity: 1, unit: '' },
    { ingredientId: 'ing-salt', name: 'Salt', quantity: null, unit: '' }
  ]
});

async function makeRepo() {
  const url = process.env.TEST_RECIPES_DATABASE_URL;
  if (!url) return require('../backend/repository/memory').create();
  const repo = require('../backend/repository/postgres').create({ databaseUrl: url });
  // Row-Level Security: a delete only sees the rows of the user set for the transaction, so the
  // clean-up acts as each test user in turn (without that it would silently delete nothing).
  repo.cleanUp = async () => {
    const client = await repo.pool.connect();
    try {
      for (const userId of [aliceId, bobId]) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
        await client.query('DELETE FROM recipes WHERE user_id = $1', [userId]);
        await client.query('DELETE FROM tags WHERE user_id = $1', [userId]);
        const left = await client.query('SELECT (SELECT count(*) FROM recipes) + (SELECT count(*) FROM tags) AS n');
        await client.query('COMMIT');
        assert.equal(Number(left.rows[0].n), 0, `test rows left for ${userId}`);
      }
    } finally {
      client.release();
      await repo.close();
    }
  };
  return repo;
}

before(async () => {
  const repo = await makeRepo();
  // real presigned links (a local calculation); deleting is recorded instead of calling S3
  const images = imageService.create({
    bucket: 'team07-recipe-images',
    aws: { region: 'us-east-1', endpoint: 'http://localhost:4566', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } }
  });
  images.remove = async (key) => {
    removedImages.push(key);
    uploaded.delete(key);
  };
  images.read = async (key) => uploaded.get(key) || null;
  images.put = async (key, bytes) => { uploaded.set(key, Buffer.from(bytes)); };
  images.head = async (key, n) => (uploaded.has(key) ? { bytes: uploaded.get(key).subarray(0, n), size: uploaded.get(key).length } : null);
  // high limits here; the rate limit itself is tested on its own small app (S14)
  const recipeLibrary = createRecipeLibrary({ notes: testNotes(), repo, images, limits: { maxReads: 10000, maxWrites: 10000 } });
  const store = memoryStore.create();
  const app = createApp({ store, recipes: libraryRecipes.create(), recipeLibrary });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  api = {
    base: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.close();
      if (repo.cleanUp) await repo.cleanUp();
    }
  };
});

after(async () => {
  await api.stop();
});

const req = (method, path, options) => call(api.base, method, path, options);

function expectError(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error.code, code);
}

// ---------- normal cases ----------

test('R01 create tags', async () => {
  const dinner = await req('POST', '/api/tags', { token: alice, body: { name: 'Dinner' } });
  assert.equal(dinner.status, 201, JSON.stringify(dinner.body));
  const quick = await req('POST', '/api/tags', { token: alice, body: { name: 'Quick' } });
  assert.equal(quick.status, 201);
  ids.dinner = dinner.body.id;
  ids.quick = quick.body.id;

  const list = await req('GET', '/api/tags', { token: alice });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((tag) => tag.name), ['Dinner', 'Quick']);
});

test('R02 create a recipe -> 201 with structured ingredients and tags', async () => {
  const result = await req('POST', '/api/recipes', { token: alice, body: { ...soup(), tagIds: [ids.dinner, ids.quick] } });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.version, 1);
  assert.equal(result.body.userId, undefined, 'userId is never sent back');
  assert.deepEqual(result.body.tags.map((tag) => tag.name).sort(), ['Dinner', 'Quick']);
  assert.deepEqual(result.body.ingredients[0], { ingredientId: 'ing-red-lentil', name: 'Red lentils', quantity: 200, unit: 'g' });
  assert.match(result.headers.get('location'), /^\/api\/recipes\//);
  ids.soup = result.body.id;
});

test('R03 a hand-typed recipe (no ingredient ids) still gets ids for the shopping list', async () => {
  const result = await req('POST', '/api/recipes', {
    token: alice,
    body: {
      title: 'Chicken and rice',
      steps: ['Cook everything.'],
      servings: 4,
      tagIds: [ids.dinner],
      ingredients: [{ name: 'Chicken breasts', quantity: 500, unit: 'g' }, { name: 'Rice', quantity: 2, unit: 'cup' }]
    }
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.deepEqual(result.body.ingredients.map((item) => item.ingredientId), ['ing-chicken-breast', 'ing-rice']);
  ids.chicken = result.body.id;
});

test('R04 list my recipes -> 200, a plain list with paging headers', async () => {
  const result = await req('GET', '/api/recipes', { token: alice });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.map((recipe) => recipe.title), ['Chicken and rice', 'Lentil soup']);
  assert.equal(result.headers.get('x-total-count'), '2');
  assert.deepEqual(Object.keys(result.body[0]).sort(), ['id', 'imageUrl', 'servings', 'tagIds', 'tags', 'title']);
});

test('R05 search by title, by tag and by ingredient', async () => {
  const byTitle = await req('GET', '/api/recipes?q=SOUP', { token: alice });
  assert.deepEqual(byTitle.body.map((recipe) => recipe.id), [ids.soup]);

  const byTag = await req('GET', `/api/recipes?tag=${ids.quick}`, { token: alice });
  assert.deepEqual(byTag.body.map((recipe) => recipe.id), [ids.soup]);
  const byTagName = await req('GET', '/api/recipes?tag=dinner', { token: alice });
  assert.equal(byTagName.body.length, 2);

  const byIngredient = await req('GET', '/api/recipes?ingredient=chicken', { token: alice });
  assert.deepEqual(byIngredient.body.map((recipe) => recipe.id), [ids.chicken]);
  const byIngredientId = await req('GET', '/api/recipes?ingredient=ing-onion', { token: alice });
  assert.deepEqual(byIngredientId.body.map((recipe) => recipe.id), [ids.soup]);

  const none = await req('GET', '/api/recipes?q=pizza', { token: alice });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, []);
  const pastEnd = await req('GET', '/api/recipes?page=5', { token: alice });
  assert.deepEqual(pastEnd.body, []);
  assert.equal(pastEnd.headers.get('x-total-count'), '2');
});

test('R06 open a recipe, scaled 2 -> 6 servings; the saved recipe does not change', async () => {
  const scaled = await req('GET', `/api/recipes/${ids.soup}?servings=6`, { token: alice });
  assert.equal(scaled.status, 200);
  assert.equal(scaled.body.servings, 6);
  assert.equal(scaled.body.baseServings, 2);
  assert.equal(scaled.body.scaled, true);
  assert.deepEqual(scaled.body.ingredients.map((item) => item.quantity), [600, 3, null]);

  const saved = await req('GET', `/api/recipes/${ids.soup}`, { token: alice });
  assert.equal(saved.body.servings, 2);
  assert.equal(saved.body.ingredients[0].quantity, 200);
});

test('R07 edit the ingredients -> 200 and the version goes up', async () => {
  const result = await req('PATCH', `/api/recipes/${ids.soup}`, {
    token: alice,
    body: {
      version: 1,
      ingredients: [
        { ingredientId: 'ing-red-lentil', name: 'Red lentils', quantity: 250, unit: 'g' },
        { name: 'Carrots', quantity: 2, unit: '' }
      ]
    }
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.version, 2);
  assert.deepEqual(result.body.ingredients.map((item) => item.ingredientId), ['ing-red-lentil', 'ing-carrot']);
  assert.equal(result.body.title, 'Lentil soup', 'fields not sent stay the same');
});

test('R08 two edits at once: the older save is refused with 409', async () => {
  const stale = await req('PATCH', `/api/recipes/${ids.soup}`, { token: alice, body: { version: 1, notes: 'old tab' } });
  expectError(stale, 409, 'VERSION_CONFLICT');
  assert.equal(stale.body.error.message, 'Changed elsewhere, please reload.');
});

test('R09 Omar\'s planner sees my recipes and their ingredients', async () => {
  const list = await req('GET', '/api/recipes?q=lentil', { token: alice });
  assert.equal(list.body[0].id, ids.soup);

  const plan = await req('POST', '/api/mealplans', { token: alice, body: { weekStart: '2026-11-23' } });
  assert.equal(plan.status, 201);
  ids.plan = plan.body.id;
  for (const [day, meal] of [['mon', 'dinner'], ['tue', 'lunch'], ['wed', 'dinner']]) {
    const entry = await req('POST', `/api/mealplans/${ids.plan}/entries`, { token: alice, body: { recipeId: ids.soup, day, meal } });
    assert.equal(entry.status, 201, JSON.stringify(entry.body));
    assert.equal(entry.body.recipeTitle, 'Lentil soup');
  }
});

test('R10 photo upload link for PNG -> 201, private presigned link for a server-made name', async () => {
  const result = await req('POST', `/api/recipes/${ids.soup}/image`, { token: alice, body: { contentType: 'image/png', size: 150000 } });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.imageKey, `recipes/${aliceId}/${ids.soup}.png`);
  assert.match(result.body.uploadUrl, /X-Amz-Signature=/);
  assert.match(result.body.uploadUrl, /X-Amz-Expires=300/);

  uploaded.set(result.body.imageKey, PNG); // the browser uploads a real PNG with the link
  const saved = await req('PATCH', `/api/recipes/${ids.soup}`, { token: alice, body: { version: 2, imageKey: result.body.imageKey } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.match(saved.body.imageUrl, /X-Amz-Expires=600/);
});

test('R11 rename a tag; deleting a tag removes it from all recipes -> 204', async () => {
  const renamed = await req('PATCH', `/api/tags/${ids.quick}`, { token: alice, body: { name: 'Fast' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'Fast');

  const removed = await req('DELETE', `/api/tags/${ids.dinner}`, { token: alice });
  assert.equal(removed.status, 204);
  const chicken = await req('GET', `/api/recipes/${ids.chicken}`, { token: alice });
  assert.deepEqual(chicken.body.tagIds, []);
  const soupNow = await req('GET', `/api/recipes/${ids.soup}`, { token: alice });
  assert.deepEqual(soupNow.body.tags.map((tag) => tag.name), ['Fast']);
});

test('R12 delete a recipe -> 200, it leaves every meal plan and its photo is deleted', async () => {
  const result = await req('DELETE', `/api/recipes/${ids.soup}`, { token: alice });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { deleted: true, removedFromPlans: 3 });
  assert.deepEqual(removedImages, [`recipes/${aliceId}/${ids.soup}.png`]);

  const plan = await req('GET', '/api/mealplans?week=2026-11-23', { token: alice });
  assert.equal(plan.body.entries.length, 0);
  const gone = await req('GET', `/api/recipes/${ids.soup}`, { token: alice });
  expectError(gone, 404, 'RECIPE_NOT_FOUND');
});

// ---------- wrong input ----------

test('W01 no title -> 400', async () => {
  const body = soup();
  delete body.title;
  expectError(await req('POST', '/api/recipes', { token: alice, body }), 400, 'VALIDATION_ERROR');
});

test('W02 41 ingredients -> 400', async () => {
  const ingredients = Array.from({ length: 41 }, (_, i) => ({ name: `Spice ${i}`, quantity: 1, unit: 'tsp' }));
  expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Spicy', ingredients } }), 400);
});

test('W03 bad ingredient shape -> 400', async () => {
  for (const ingredients of [['2 cups flour'], [{ name: 'Flour', quantity: '2', unit: 'cup' }], [{ name: 'Flour', unit: 'cup' }], []]) {
    expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Bread', ingredients } }), 400);
  }
});

test('W04 servings 0 or 21 -> 400 (create and scale)', async () => {
  expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Big pot', servings: 0 } }), 400);
  expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Big pot', servings: 21 } }), 400);
  expectError(await req('GET', `/api/recipes/${ids.chicken}?servings=21`, { token: alice }), 400);
  expectError(await req('GET', `/api/recipes/${ids.chicken}?servings=abc`, { token: alice }), 400);
});

test('W05 same title (any case) or same source website -> 409', async () => {
  const dup = await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'CHICKEN AND RICE' } });
  expectError(dup, 409, 'DUPLICATE_RECIPE');
  assert.equal(dup.body.error.message, 'You already have a recipe with this title.');

  const first = await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Koshari', sourceUrl: 'https://example.com/koshari' } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  ids.koshari = first.body.id;
  expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Koshari 2', sourceUrl: 'https://example.com/koshari' } }), 409);

  // editing a recipe to another recipe's title is a duplicate too, keeping its own title is not
  expectError(await req('PATCH', `/api/recipes/${ids.koshari}`, { token: alice, body: { version: 1, title: 'Chicken and rice' } }), 409);
  const same = await req('PATCH', `/api/recipes/${ids.koshari}`, { token: alice, body: { version: 1, title: 'koshari' } });
  assert.equal(same.status, 200, JSON.stringify(same.body));
});

test('W06 extra field userId / id / createdAt -> 400', async () => {
  for (const field of ['userId', 'id', 'createdAt']) {
    expectError(await req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Extra', [field]: bobId } }), 400);
  }
});

test('W07 photo: GIF -> 415, 3 MB -> 413', async () => {
  expectError(await req('POST', `/api/recipes/${ids.chicken}/image`, { token: alice, body: { contentType: 'image/gif', size: 1000 } }), 415);
  expectError(await req('POST', `/api/recipes/${ids.chicken}/image`, { token: alice, body: { contentType: 'image/jpeg', size: 3 * 1024 * 1024 } }), 413);
});

test('W08 body is not JSON -> 415; broken JSON -> 400', async () => {
  expectError(await req('POST', '/api/recipes', { token: alice, raw: 'title=x', contentType: 'text/plain' }), 415);
  expectError(await req('POST', '/api/recipes', { token: alice, raw: '{"title":' }), 400);
});

test('W09 tag rules: same name -> 409, more than 30 -> 400', async () => {
  expectError(await req('POST', '/api/tags', { token: alice, body: { name: 'fast' } }), 409, 'DUPLICATE_TAG');
  expectError(await req('POST', '/api/tags', { token: alice, body: { name: 'no <b>' } }), 400);
  const existing = (await req('GET', '/api/tags', { token: alice })).body.length;
  for (let i = existing; i < 30; i += 1) {
    assert.equal((await req('POST', '/api/tags', { token: alice, body: { name: `Tag ${i}` } })).status, 201);
  }
  expectError(await req('POST', '/api/tags', { token: alice, body: { name: 'One too many' } }), 400);
});

test('W10 a PATCH without version -> 400', async () => {
  expectError(await req('PATCH', `/api/recipes/${ids.chicken}`, { token: alice, body: { notes: 'x' } }), 400);
});

// ---------- security ----------

test('S01 no token or a bad token -> 401 on every route', async () => {
  const routes = [
    ['GET', '/api/recipes'], ['POST', '/api/recipes'], ['GET', `/api/recipes/${ids.chicken}`],
    ['PATCH', `/api/recipes/${ids.chicken}`], ['DELETE', `/api/recipes/${ids.chicken}`],
    ['POST', `/api/recipes/${ids.chicken}/image`], ['GET', '/api/tags'], ['POST', '/api/tags']
  ];
  for (const [method, path] of routes) {
    const body = ['GET', 'DELETE'].includes(method) ? undefined : {};
    expectError(await req(method, path, { body }), 401, 'UNAUTHORIZED');
    expectError(await req(method, path, { token: 'not.a.token', body }), 401);
  }
});

test('S02 another user\'s recipe: open, edit, delete, photo -> 404 (never "not yours")', async () => {
  expectError(await req('GET', `/api/recipes/${ids.chicken}`, { token: bob }), 404, 'RECIPE_NOT_FOUND');
  expectError(await req('PATCH', `/api/recipes/${ids.chicken}`, { token: bob, body: { version: 1, title: 'Mine now' } }), 404);
  expectError(await req('DELETE', `/api/recipes/${ids.chicken}`, { token: bob }), 404);
  expectError(await req('POST', `/api/recipes/${ids.chicken}/image`, { token: bob, body: { contentType: 'image/png', size: 10 } }), 404);
  expectError(await req('GET', '/api/recipes/not-a-uuid', { token: bob }), 404);

  const bobsList = await req('GET', '/api/recipes', { token: bob });
  assert.deepEqual(bobsList.body, [], 'Bob sees none of Alice\'s recipes');
  const stillThere = await req('GET', `/api/recipes/${ids.chicken}`, { token: alice });
  assert.equal(stillThere.status, 200);
  assert.equal(stillThere.body.title, 'Chicken and rice');
});

test('S03 using another user\'s tag -> 400; renaming/deleting it -> 404', async () => {
  expectError(await req('POST', '/api/recipes', { token: bob, body: { ...soup(), tagIds: [ids.quick] } }), 400);
  expectError(await req('PATCH', `/api/tags/${ids.quick}`, { token: bob, body: { name: 'Hacked' } }), 404, 'TAG_NOT_FOUND');
  expectError(await req('DELETE', `/api/tags/${ids.quick}`, { token: bob }), 404);
});

test('S04 Omar\'s planner cannot use another user\'s recipe', async () => {
  const plan = await req('POST', '/api/mealplans', { token: bob, body: { weekStart: '2026-11-23' } });
  const entry = await req('POST', `/api/mealplans/${plan.body.id}/entries`, { token: bob, body: { recipeId: ids.chicken, day: 'mon', meal: 'lunch' } });
  assert.ok([400, 404].includes(entry.status), JSON.stringify(entry.body));
});

test('S05 a photo name for another user or recipe is refused -> 400', async () => {
  const chicken = (await req('GET', `/api/recipes/${ids.chicken}`, { token: alice })).body;
  for (const imageKey of [`recipes/${bobId}/${ids.chicken}.jpg`, `recipes/${aliceId}/${ids.koshari}.jpg`, '../../etc/passwd']) {
    expectError(await req('PATCH', `/api/recipes/${ids.chicken}`, { token: alice, body: { version: chicken.version, imageKey } }), 400);
  }
});

test('S06 a title like <script>alert(1)</script> is saved as plain text (pages use textContent)', async () => {
  const title = '<script>alert(1)</script>';
  const result = await req('POST', '/api/recipes', { token: bob, body: { ...soup(), title } });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.title, title);
  assert.match(result.headers.get('content-type'), /application\/json/);
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
});

// ---------- attacks: nothing may break a query, leak an error or reach another user ----------

const INJECTIONS = [
  "' OR '1'='1",
  "'; DROP TABLE recipes; --",
  '1); DELETE FROM tags; --',
  '%_%',
  "\\' UNION SELECT user_id, title FROM recipes --",
  '$1',
  bobId
];

test('S07 SQL injection strings in search only find matching text (no error, no other users)', async () => {
  for (const text of INJECTIONS) {
    for (const param of ['q', 'tag', 'ingredient']) {
      const result = await req('GET', `/api/recipes?${param}=${encodeURIComponent(text)}`, { token: alice });
      assert.equal(result.status, 200, `${param}=${text}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(result.body, [], `${param}=${text}`);
    }
  }
  const all = await req('GET', '/api/recipes', { token: alice });
  assert.ok(all.body.length >= 2, 'nothing was deleted');
});

test('S08 SQL injection strings are stored as plain text, never run', async () => {
  const title = "Soup'); DROP TABLE recipes; --";
  const created = await req('POST', '/api/recipes', {
    token: alice,
    body: {
      ...soup(),
      title,
      notes: "' OR 1=1 --",
      steps: ["'; DELETE FROM tags; --"],
      ingredients: [{ name: "Salt' OR '1'='1", quantity: 1, unit: 'tsp' }]
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const back = await req('GET', `/api/recipes/${created.body.id}`, { token: alice });
  assert.equal(back.body.title, title);
  assert.equal(back.body.steps[0], "'; DELETE FROM tags; --");
  const tags = await req('GET', '/api/tags', { token: alice });
  assert.equal(tags.status, 200);
  assert.ok(tags.body.length > 0, 'tags are still there');
});

test('S09 bad ids and ids built to break the query -> 404, never 500', async () => {
  const bad = ["1' OR '1'='1", '00000000-0000-0000-0000-000000000000', `${ids.chicken}'--`, 'x'.repeat(3000), '%00', '..%2F..%2Fetc'];
  for (const id of bad) {
    for (const method of ['GET', 'DELETE']) {
      const result = await req(method, `/api/recipes/${encodeURIComponent(id)}`, { token: alice });
      assert.equal(result.status, 404, `${method} ${id.slice(0, 40)}: ${result.status}`);
    }
    const tag = await req('DELETE', `/api/tags/${encodeURIComponent(id)}`, { token: alice });
    assert.equal(tag.status, 404);
  }
});

test('S10 text that would make Postgres fail (NUL byte, broken Unicode, control characters) -> 400', async () => {
  const bodies = [
    { ...soup(), title: 'Soup\u0000' },
    { ...soup(), title: 'Bad \ud800 half' },
    { ...soup(), title: 'Ring\u0007bell' },
    { ...soup(), steps: ['stir\u0000'] },
    { ...soup(), notes: 'x\u0000' },
    { ...soup(), ingredients: [{ name: 'Salt\u0000', quantity: 1, unit: '' }] },
    { ...soup(), ingredients: [{ name: 'Salt', quantity: 1e308, unit: '' }] },
    { ...soup(), ingredients: [{ name: 'Salt', quantity: 1, unit: 'g\u0000' }] },
    { ...soup(), servings: 1e10 },
    { ...soup(), tagIds: ["' OR 1=1 --"] },
    { ...soup(), sourceUrl: 'https://exa\u0000mple.com' }
  ];
  for (const body of bodies) {
    const result = await req('POST', '/api/recipes', { token: alice, body });
    assert.equal(result.status, 400, `${JSON.stringify(body).slice(0, 80)} -> ${JSON.stringify(result.body)}`);
  }
  for (const query of ['q=%00', 'q=%ED%A0%80', 'page=99999999999999999999', 'page=-1', 'q=a&q=b', 'tag[x]=1']) {
    const result = await req('GET', `/api/recipes?${query}`, { token: alice });
    assert.ok([200, 400].includes(result.status), `${query} -> ${result.status}`);
  }
  expectError(await req('GET', `/api/recipes/${ids.chicken}?servings=1e1`, { token: alice }), 400);
});

test('S11 "__proto__" and nested junk are refused, not merged', async () => {
  const raw = JSON.stringify({ ...soup(), title: 'Proto' }).replace(/}$/, ',"__proto__":{"admin":true}}');
  expectError(await req('POST', '/api/recipes', { token: alice, raw }), 400);
  const deep = { ...soup(), title: 'Deep', ingredients: [{ name: 'Salt', quantity: 1, unit: '', x: [[[[[[[1]]]]]]] }] };
  expectError(await req('POST', '/api/recipes', { token: alice, body: deep }), 400);
});

test('S12 forged tokens and user ids that are not plain ids -> 401', async () => {
  for (const sub of ['../../admin', 'alice/bob', 'a b', "x' OR '1'='1"]) {
    const token = jwt.sign({ role: 'user' }, secret, { subject: sub, expiresIn: '1h', algorithm: 'HS256' });
    expectError(await req('GET', '/api/recipes', { token }), 401, 'UNAUTHORIZED');
  }
  const forged = jwt.sign({ role: 'user' }, 'wrong-secret-wrong-secret-wrong-secret', { subject: aliceId, expiresIn: '1h', algorithm: 'HS256' });
  expectError(await req('GET', '/api/recipes', { token: forged }), 401);
  const header = Buffer.from('{"alg":"none"}').toString('base64url');
  const claims = Buffer.from(JSON.stringify({ sub: aliceId, role: 'user', exp: 9999999999 })).toString('base64url');
  expectError(await req('GET', '/api/recipes', { token: `${header}.${claims}.` }), 401);
  const expired = tokenFor(aliceId, 'user', { expiresIn: -10 });
  expectError(await req('GET', '/api/recipes', { token: expired }), 401);
});

test('S13 three creates with the same title at the same moment: one 201, two 409 (no 500)', async () => {
  const results = await Promise.all([1, 2, 3].map(() => req('POST', '/api/recipes', { token: alice, body: { ...soup(), title: 'Race soup' } })));
  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, [201, 409, 409], JSON.stringify(results.map((result) => result.body)));
});

test('S14 a flood of requests from one user -> 429 with Retry-After; other users are not affected', async () => {
  const fakeImages = { viewUrl: async () => null, uploadUrl: async () => '', remove: async () => {} };
  const library = createRecipeLibrary({ notes: testNotes(),
    repo: require('../backend/repository/memory').create(),
    images: fakeImages,
    limits: { maxReads: 5, maxWrites: 2 }
  });
  const app = createApp({ store: memoryStore.create(), recipes: libraryRecipes.create(), recipeLibrary: library });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const statuses = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await call(base, 'GET', '/api/recipes', { token: alice })).status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429]);
    const blocked = await call(base, 'GET', '/api/recipes', { token: alice });
    assert.equal(blocked.body.error.code, 'TOO_MANY_REQUESTS');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await call(base, 'GET', '/api/tags', { token: alice })).status, 200, 'tags are counted on their own');
    assert.equal((await call(base, 'GET', '/api/recipes', { token: bob })).status, 200, 'Bob is not blocked');
    const writes = [];
    for (let i = 0; i < 3; i += 1) writes.push((await call(base, 'POST', '/api/tags', { token: bob, body: { name: `T${i}` } })).status);
    assert.deepEqual(writes, [201, 201, 429]);
  } finally {
    server.close();
  }
});

test('S15 database errors are turned into safe answers (nothing from Postgres is sent back)', () => {
  const { translate } = require('../backend/repository/postgres');
  const cases = [
    [{ code: '23505', constraint: 'recipes_unique_title' }, 'ALREADY_EXISTS'],
    [{ code: '23503' }, 400],
    [{ code: '23514', constraint: 'tags_per_user_limit' }, 400],
    [{ code: '22P02', message: 'invalid input syntax for type uuid: "secret"' }, 400],
    [{ code: '22021', message: 'invalid byte sequence' }, 400],
    [{ code: '57014', message: 'canceling statement due to statement timeout' }, 503],
    [{ code: '53300', message: 'too many connections' }, 503],
    [{ code: 'ECONNREFUSED' }, 503],
    [{ message: 'timeout exceeded when trying to connect' }, 503]
  ];
  for (const [error, expected] of cases) {
    const out = translate(Object.assign(new Error(error.message || 'db'), error));
    if (expected === 'ALREADY_EXISTS') {
      assert.equal(out.code, 'ALREADY_EXISTS');
    } else {
      assert.equal(out.status, expected, JSON.stringify(error));
      assert.doesNotMatch(out.message, /secret|syntax|byte|statement|connections/);
    }
  }
});

test('R13 deleting still works when the meal plan store is down (recipe deleted, clean-up logged)', async () => {
  const { createRecipeService } = require('../backend/recipeService');
  const repo = require('../backend/repository/memory').create();
  const service = createRecipeService({ notes: testNotes(), repo, images: { viewUrl: async () => null, remove: async () => {} } });
  const recipe = await service.createRecipe(aliceId, soup());
  const downMealPlans = { removeRecipeEverywhere: async () => { throw new Error('DynamoDB unreachable'); } };
  assert.deepEqual(await service.deleteRecipe(aliceId, recipe.id, downMealPlans), { deleted: true, removedFromPlans: null });
  assert.equal(await repo.findRecipe(aliceId, recipe.id), null);
});

// ---------- the photo is checked by its real bytes, not by what the browser says ----------

async function photoAttempt(contentType, bytes, declaredSize = 1000) {
  const recipe = (await req('GET', `/api/recipes/${ids.chicken}`, { token: alice })).body;
  const link = await req('POST', `/api/recipes/${ids.chicken}/image`, { token: alice, body: { contentType, size: declaredSize } });
  assert.equal(link.status, 201, JSON.stringify(link.body));
  if (bytes) uploaded.set(link.body.imageKey, bytes);
  const saved = await req('PATCH', `/api/recipes/${ids.chicken}`, { token: alice, body: { version: recipe.version, imageKey: link.body.imageKey } });
  return { key: link.body.imageKey, saved };
}

test('P01 a web page renamed .png is refused (415) and deleted from S3', async () => {
  const { key, saved } = await photoAttempt('image/png', HTML);
  expectError(saved, 415, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(uploaded.has(key), false, 'the fake file was deleted');
  assert.equal((await req('GET', `/api/recipes/${ids.chicken}`, { token: alice })).body.imageKey, null);
});

test('P02 a real JPEG uploaded under a .png name is refused (415): the type must match', async () => {
  const { key, saved } = await photoAttempt('image/png', JPEG);
  expectError(saved, 415);
  assert.equal(uploaded.has(key), false);
});

test('P03 saving a photo name before uploading anything -> 400', async () => {
  const { saved } = await photoAttempt('image/png', null);
  expectError(saved, 400);
});

test('P04 a file bigger than 2 MB that got into S3 anyway -> 413 and deleted', async () => {
  const { key, saved } = await photoAttempt('image/png', Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]));
  expectError(saved, 413);
  assert.equal(uploaded.has(key), false);
});

test('P05 real WebP and JPEG photos are accepted', async () => {
  for (const [type, bytes] of [['image/webp', WEBP], ['image/jpeg', JPEG]]) {
    const { saved } = await photoAttempt(type, bytes);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.ok(saved.body.imageUrl);
  }
});
