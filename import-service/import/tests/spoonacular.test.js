// Link checks, the Spoonacular client and the answer cleaner. Spoonacular and DNS are FAKED here,
// so these tests never spend real API calls (free plan = 50 a day) and run without internet.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/shared/config');
const { checkRecipeUrl, checkUrlShape, isPrivateAddress } = require('../backend/services/url-guard');
const { extractRecipe, MAX_ANSWER_BYTES } = require('../backend/services/spoonacular');
const { cleanRecipe } = require('../backend/services/clean-recipe');

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
const statusOf = async (promise) => promise.then(() => 'ok', (error) => error.status);

test('S1 SSRF: dangerous links are refused before anything is sent', () => {
  const bad = [
    'http://www.allrecipes.com/recipe/1',          // not https
    'file:///etc/passwd', 'ftp://site.com/x', 'javascript:alert(1)', 'data:text/html,<b>x</b>',
    'https://localhost/x', 'https://LOCALHOST:3001/api/admin',
    'https://127.0.0.1/', 'https://2130706433/',    // 127.0.0.1 written as one number
    'https://0x7f.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/', 'https://192.168.1.1/',
    'https://user:pass@www.allrecipes.com/',        // hidden credentials
    'https://www.allrecipes.com:22/',               // other ports
    'https://printer.local/', 'https://db.internal/', 'https://intranet/',
    `https://site.com/${'a'.repeat(2001)}`, 'not a link', ''
  ];
  for (const link of bad) assert.throws(() => checkUrlShape(link), { status: 400 }, link);
});

test('S2 good links pass; the #part is dropped; the website name is kept for the credit', () => {
  assert.deepStrictEqual(checkUrlShape('  https://WWW.AllRecipes.com/recipe/10813/cookies/#reviews '), {
    url: 'https://www.allrecipes.com/recipe/10813/cookies/', host: 'www.allrecipes.com'
  });
});

test('S3 DNS rebinding: a public-looking name that points to a private address is refused', async () => {
  const sneaky = async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }];
  assert.strictEqual(await statusOf(checkRecipeUrl('https://recipes.evil.com/x', sneaky)), 400);
  assert.strictEqual(await statusOf(checkRecipeUrl('https://x.evil.com/', async () => [{ address: '::ffff:10.0.0.1' }])), 400);
  assert.strictEqual(await statusOf(checkRecipeUrl('https://nope.example/', async () => { throw new Error('ENOTFOUND'); })), 400);
  assert.deepStrictEqual(await checkRecipeUrl('https://www.allrecipes.com/r/1', publicDns), { url: 'https://www.allrecipes.com/r/1', host: 'www.allrecipes.com' });
  assert.ok(isPrivateAddress('fd00::1') && isPrivateAddress('169.254.1.1') && !isPrivateAddress('8.8.8.8'));
});

test('S4 the API key travels in a header, never in the URL; no redirects; time limit set', async () => {
  const saved = config.recipeApiKey;
  config.recipeApiKey = 'fake-key-for-tests';
  let seen;
  const fakeFetch = async (url, options) => {
    seen = { url, options };
    return new Response(JSON.stringify({ title: 'Cake' }), { status: 200 });
  };
  try {
    await extractRecipe('https://www.allrecipes.com/r/1?a=1&b=2', fakeFetch);
    assert.ok(!seen.url.includes('fake-key-for-tests'));
    assert.strictEqual(seen.options.headers['x-api-key'], 'fake-key-for-tests');
    assert.strictEqual(new URL(seen.url).searchParams.get('url'), 'https://www.allrecipes.com/r/1?a=1&b=2'); // link encoded safely
    assert.strictEqual(seen.options.redirect, 'error');
    assert.ok(seen.options.signal instanceof AbortSignal);
  } finally {
    config.recipeApiKey = saved;
  }
});

test('S5 provider problems become safe answers (no raw errors, no details)', async () => {
  const saved = config.recipeApiKey;
  config.recipeApiKey = 'fake-key-for-tests';
  const answer = (status, body = '{}') => async () => new Response(body, { status });
  try {
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(402))), 503);   // daily quota used up
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(401))), 503);   // key rejected
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(429))), 503);   // too fast
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(400))), 422);   // not a recipe page
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(500))), 502);
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(200, '<html>not json'))), 502);
    const timeout = async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', timeout)), 504);
    const huge = answer(200, `{"title":"${'x'.repeat(MAX_ANSWER_BYTES + 10)}"}`);
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', huge)), 502);           // over 1 MB
    config.recipeApiKey = '';
    assert.strictEqual(await statusOf(extractRecipe('https://a.com/', answer(200))), 503);    // no key configured
  } finally {
    config.recipeApiKey = saved;
  }
});

test('S6 the answer is cleaned: HTML/scripts removed, wrong types and sizes fixed', () => {
  const source = { url: 'https://www.allrecipes.com/r/1', host: 'www.allrecipes.com' };
  const recipe = cleanRecipe({
    title: '<script>alert(1)</script>Best <b>Cookies</b> &amp; Milk',
    servings: '4; DROP TABLE recipes',
    readyInMinutes: 1e308,
    image: 'javascript:alert(1)',
    sourceUrl: 'https://evil.com/',            // ignored: we use the link WE checked
    extendedIngredients: [{ original: '2 cups <img src=x onerror=alert(1)>flour' }, { original: 42 }, null, ...Array(60).fill({ original: '1 egg' })],
    analyzedInstructions: [{ steps: [{ step: 'Mix‮ everything' }, { step: '<a href="javascript:x">Bake</a>' }] }],
    unexpected: { deep: 'ignored' }
  }, source);
  assert.strictEqual(recipe.title, 'alert(1) Best Cookies & Milk');
  assert.strictEqual(recipe.servings, null);
  assert.strictEqual(recipe.readyInMinutes, null);
  assert.strictEqual(recipe.image, null);
  assert.deepStrictEqual(recipe.source, { url: source.url, name: source.host });
  assert.strictEqual(recipe.ingredientLines[0], '2 cups flour');
  assert.strictEqual(recipe.ingredientLines.length, 50);
  assert.deepStrictEqual(recipe.steps, ['Mix everything', 'Bake']);
  assert.ok(!JSON.stringify(recipe).includes('<'), 'no tag survives');
  assert.strictEqual('unexpected' in recipe, false);
});

test('S6b photos: only https://img.spoonacular.com is kept (no tracking pixels from other servers)', () => {
  const source = { url: 'https://a.com/', host: 'a.com' };
  const photo = (image) => cleanRecipe({ title: 'Cake', image, extendedIngredients: [{ original: '1 egg' }] }, source).image;
  assert.strictEqual(photo('https://img.spoonacular.com/recipes/1-556x370.jpg'), 'https://img.spoonacular.com/recipes/1-556x370.jpg');
  for (const bad of ['https://evil.com/pixel.gif', 'http://img.spoonacular.com/x.jpg', 'https://img.spoonacular.com.evil.com/x.jpg',
    'https://user@img.spoonacular.com/x.jpg', 'https://img.spoonacular.com:8443/x.jpg', 'data:image/png;base64,AAAA']) {
    assert.strictEqual(photo(bad), null, bad);
  }
});

test('S7 a page with no title or no ingredients is not a recipe', () => {
  const source = { url: 'https://a.com/', host: 'a.com' };
  assert.strictEqual(cleanRecipe({ title: 'Only a title' }, source), null);
  assert.strictEqual(cleanRecipe({ extendedIngredients: [{ original: '1 egg' }] }, source), null);
  assert.strictEqual(cleanRecipe('just text', source), null);
  assert.strictEqual(cleanRecipe([1, 2], source), null);
});
