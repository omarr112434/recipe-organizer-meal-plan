// End-to-end and security checks against the RUNNING website on Floci (Docker mode, START.bat).
// Every request goes through the real path: browser address (nginx :8080) -> load balancer ->
// one of the 3 copies of the service, or the API container (:3000) for the Recipe Library and the
// meal plan, exactly like the pages.
//
//   node infra/check-website.js            (from import-service/, with START.bat running)
//
// Login tokens come from the API container's dev-token script (same JWT_SECRET as the real login),
// each run uses NEW random users, and everything it creates is deleted at the end.
// It makes ONE real Spoonacular call (free plan: 50 a day).
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const SITE = process.env.SITE_URL || 'http://localhost:8080';
const API = process.env.API_URL || 'http://localhost:3000';
const RECIPE_LINK = process.env.RECIPE_LINK || 'https://www.allrecipes.com/recipe/10813/best-chocolate-chip-cookies/';
const COMPOSE = path.join(__dirname, '..', '..', 'infra', 'floci', 'docker-compose.yml');

const results = [];
function record(id, scenario, expected, actual, pass) {
  results.push({ id, scenario, expected, actual: String(actual), pass: Boolean(pass) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id.padEnd(4)} ${scenario}  (expected ${expected}, got ${actual})`);
}

function token(userId, role = 'user') {
  return execFileSync('docker', ['compose', '-f', COMPOSE, 'exec', '-T', 'api', 'node', 'scripts/dev-token.js', userId, role],
    { encoding: 'utf8' }).trim();
}

async function call(base, method, url, { auth, json, body, headers = {} } = {}) {
  const options = { method, headers: { ...headers }, signal: AbortSignal.timeout(60000) };
  if (auth) options.headers.authorization = `Bearer ${auth}`;
  if (json !== undefined) {
    options.headers['content-type'] = 'application/json';
    options.body = JSON.stringify(json);
  } else if (body !== undefined) {
    options.body = body;
  }
  const res = await fetch(base + url, options);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, data, text };
}
const site = (...args) => call(SITE, ...args);
const api = (...args) => call(API, ...args);

function nextMonday() {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + ((8 - day.getUTCDay()) % 7 || 7));
  return day.toISOString().slice(0, 10);
}

async function main() {
  const alice = crypto.randomUUID();
  const bob = crypto.randomUUID();
  const aliceToken = token(alice);
  const bobToken = token(bob);
  const adminToken = token(crypto.randomUUID(), 'admin');
  const cleanup = [];

  console.log(`\nWebsite ${SITE}, API ${API}\n\n-- Integrated flow (import -> Recipe Library -> meal plan -> shopping list)`);

  // E1 every page of the three services loads through the website, with security headers
  const pages = ['/index.html', '/planner.html', '/auth/login.html', '/auth/profile.html', '/import/import.html',
    '/ingredients/admin-ingredients.html', '/recipes/recipes.html'];
  const pageStatus = [];
  let headersOk = true;
  for (const page of pages) {
    const res = await site('GET', page);
    pageStatus.push(res.status);
    // a header sent by both the app and nginx arrives as "a, b": every copy must be strict
    const csp = res.headers.get('content-security-policy') || '';
    const nosniff = (res.headers.get('x-content-type-options') || '').split(',').map((v) => v.trim());
    const frames = (res.headers.get('x-frame-options') || '').split(',').map((v) => v.trim().toUpperCase());
    if (!csp.includes("frame-ancestors 'none'") || /frame-ancestors 'self'/.test(csp)
      || !nosniff.length || nosniff.some((v) => v !== 'nosniff') || frames.some((v) => v !== 'DENY')) headersOk = false;
  }
  record('E1', 'All pages load with CSP + nosniff headers', '200 x7, headers', `${pageStatus.join(',')}, headers ${headersOk ? 'ok' : 'missing'}`,
    pageStatus.every((s) => s === 200) && headersOk);

  // E2 ingredient dictionary search (Ingredient service, Neon)
  let res = await site('GET', '/api/ingredients?search=egg', { auth: aliceToken });
  record('E2', 'Ingredient search finds "egg"', '200 + Egg', `${res.status} ${(res.data?.ingredients || []).map((i) => i.name).slice(0, 3).join('/')}`,
    res.status === 200 && res.data.ingredients.some((i) => i.id === 'ing-egg'));

  // E3 import a real recipe link: SSRF checks -> job on the SQS queue (202, "reading") -> the
  // import-worker Lambda reads it with Spoonacular -> the draft becomes "draft". Asks every 2 s.
  res = await site('POST', '/api/import', { auth: aliceToken, json: { url: RECIPE_LINK } });
  const accepted = res.status;
  let draft = res.data?.draft;
  for (let i = 0; draft && draft.status === 'reading' && i < 30; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 2000); });
    draft = (await site('GET', `/api/import/drafts/${draft.id}`, { auth: aliceToken })).data?.draft;
  }
  const ready = draft && draft.status === 'draft';
  record('E3', 'Import a real recipe link (queue -> worker) -> draft', '202 then a ready draft',
    `${accepted} then ${draft ? `${draft.status}${ready ? `, "${draft.title}", ${draft.ingredients.length} ingredients` : ''}` : res.text.slice(0, 120)}`,
    [201, 202].includes(accepted) && ready);
  if (!ready) return finish(cleanup);

  // E4 the user fixes the draft: keep the recognised ingredients, choose servings
  const matched = draft.ingredients.filter((item) => item.ingredientId)
    .map(({ name, quantity, unit, ingredientId }) => ({ name, quantity, unit, ingredientId }));
  res = await site('PATCH', `/api/import/drafts/${draft.id}`, { auth: aliceToken, json: { servings: 4, ingredients: matched } });
  record('E4', 'Fix the draft (servings, matched ingredients)', '200', `${res.status} (${matched.length} matched)`,
    res.status === 200 && matched.length > 0);

  // E5 save it: Import service -> Recipe Library with the user's own token
  res = await site('POST', `/api/import/drafts/${draft.id}/confirm`, { auth: aliceToken });
  const recipeId = res.data?.recipeId;
  record('E5', 'Save the draft into the Recipe Library', '201 + recipeId', `${res.status} ${recipeId || res.text.slice(0, 120)}`,
    res.status === 201 && recipeId);
  if (!recipeId) return finish(cleanup);
  cleanup.push(() => api('DELETE', `/api/recipes/${recipeId}`, { auth: aliceToken }));

  // E6 the recipe is in Alice's library with the source link and dictionary ids
  res = await api('GET', `/api/recipes/${recipeId}`, { auth: aliceToken });
  const recipe = res.data?.recipe || res.data;
  const photo = /^https:\/\/img\.spoonacular\.com\/recipes\//.test(recipe?.imageUrl || '');
  record('E6', 'Recipe is in the library (source link, checked photo, ingredient ids)', '200 + photo + same ids',
    `${res.status} ${recipe?.sourceUrl ? 'source ok' : 'no source'}, ${photo ? 'photo ok' : 'no photo'}, ${recipe?.ingredients?.length} ingredients`,
    res.status === 200 && recipe.sourceUrl && photo && recipe.ingredients.every((i) => matched.some((m) => m.ingredientId === i.ingredientId)));

  // E7 the draft copy of Spoonacular's data is gone after saving
  res = await site('GET', `/api/import/drafts/${draft.id}`, { auth: aliceToken });
  record('E7', 'Draft deleted after saving', '404', res.status, res.status === 404);

  // E8 meal plan -> shopping list uses the imported recipe's ingredients
  res = await api('POST', '/api/mealplans', { auth: aliceToken, json: { weekStart: nextMonday() } });
  const plan = res.data?.plan || res.data;
  if (plan?.id) cleanup.unshift(() => api('DELETE', `/api/mealplans/${plan.id}`, { auth: aliceToken }));
  const added = plan?.id ? await api('POST', `/api/mealplans/${plan.id}/entries`, { auth: aliceToken, json: { recipeId, day: 'mon', meal: 'dinner' } }) : { status: 'no plan' };
  const list = plan?.id ? await api('POST', `/api/mealplans/${plan.id}/shoppinglist`, { auth: aliceToken }) : { status: 'no plan' };
  const items = (list.data?.shoppingList || list.data)?.items || [];
  record('E8', 'Plan the recipe and build the shopping list', '201, 201/200, items',
    `${res.status}, ${added.status}/${list.status}, ${items.length} items`,
    res.status === 201 && added.status === 201 && [200, 201].includes(list.status) && items.length > 0);

  // ------------------------------------------------------------------------------ security tests
  console.log('\n-- Security tests');

  // S1 unauthenticated access is refused by every service
  const noLogin = await Promise.all([
    site('GET', '/api/ingredients?search=egg'), site('POST', '/api/import', { json: { url: RECIPE_LINK } }),
    api('GET', '/api/recipes'), api('GET', `/api/mealplans?week=${nextMonday()}`), site('GET', '/api/auth/me')]);
  record('S1', 'No login: ingredients, import, recipes, meal plan, profile', '401 x5', noLogin.map((r) => r.status).join(','),
    noLogin.every((r) => r.status === 401));

  // S2 forged tokens: wrong secret, and "alg": "none"
  const forged = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: alice, role: 'admin', exp: 9999999999 })).toString('base64url')}.${crypto.randomBytes(32).toString('base64url')}`;
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: alice, role: 'admin', exp: 9999999999 })).toString('base64url')}.`;
  const fake = await Promise.all([site('GET', '/api/admin/ingredients', { auth: forged }), site('GET', '/api/admin/ingredients', { auth: none }),
    api('GET', '/api/recipes', { auth: forged })]);
  record('S2', 'Forged token (wrong key, alg none) as admin', '401 x3', fake.map((r) => r.status).join(','), fake.every((r) => r.status === 401));

  // S3 unauthorized role: a normal user on admin routes
  const admin = await Promise.all([site('GET', '/api/admin/ingredients', { auth: aliceToken }), site('GET', '/api/admin/users', { auth: aliceToken }),
    site('DELETE', '/api/admin/ingredients/ing-egg', { auth: aliceToken })]);
  const adminOk = await site('GET', '/api/admin/ingredients', { auth: adminToken });
  record('S3', 'User role on admin routes (admin allowed)', '403 x3, admin 200', `${admin.map((r) => r.status).join(',')}, admin ${adminOk.status}`,
    admin.every((r) => r.status === 403) && adminOk.status === 200);

  // S4 SSRF: links to private or internal places are refused before any call is made
  const ssrf = [];
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'https://localhost/api/admin', 'https://10.0.0.5/', 'https://2130706433/', 'file:///etc/passwd']) {
    ssrf.push((await site('POST', '/api/import', { auth: bobToken, json: { url } })).status);
  }
  record('S4', 'SSRF links (metadata, localhost, private IP, file:)', '400 x5', ssrf.join(','), ssrf.every((s) => s === 400));

  // S5 invalid input: script tags, unknown fields, wrong type, too large, not JSON
  const bad = await Promise.all([
    site('POST', '/api/ingredients/normalize', { auth: bobToken, json: { lines: ['<script>alert(1)</script> 2 eggs'] } }),
    site('POST', '/api/import', { auth: bobToken, json: { url: RECIPE_LINK, userId: alice } }),
    site('POST', '/api/import', { auth: bobToken, json: { url: 42 } }),
    site('POST', '/api/import', { auth: bobToken, json: { url: `https://a.com/${'a'.repeat(600)}` } }),
    site('POST', '/api/import', { auth: bobToken, body: 'url=https://a.com', headers: { 'content-type': 'application/x-www-form-urlencoded' } })]);
  record('S5', 'Invalid input (XSS, extra field, type, length, form)', '400,400,400,400,415', bad.map((r) => r.status).join(','),
    bad.slice(0, 4).every((r) => r.status === 400) && bad[4].status === 415);

  // S6 SQL injection in the search box is just text (no error, no data leak)
  res = await site('GET', `/api/ingredients?search=${encodeURIComponent("egg' OR '1'='1")}`, { auth: bobToken });
  record('S6', 'SQL injection in ingredient search', '400 or 200 without everything', `${res.status} ${res.data?.ingredients?.length ?? ''}`,
    res.status === 400 || (res.status === 200 && res.data.ingredients.length < 20));

  // S7 ownership: Bob can't see or use Alice's draft or recipe
  const own = await Promise.all([site('GET', `/api/import/drafts/${draft.id}`, { auth: bobToken }), api('GET', `/api/recipes/${recipeId}`, { auth: bobToken }),
    api('DELETE', `/api/recipes/${recipeId}`, { auth: bobToken })]);
  record('S7', "Another user's draft / recipe (read, delete)", '404 x3', own.map((r) => r.status).join(','), own.every((r) => r.status === 404));

  // S8 unknown routes: inside the service's area the login is checked FIRST, so without a login an
  // unknown route gets 401 (nobody can probe which routes exist); with a login it is a plain 404
  const unknownNoLogin = await Promise.all([site('DELETE', '/api/ingredients'), site('GET', '/api/import/drafts')]);
  const unknown = await Promise.all([site('GET', '/api/nope'), site('DELETE', '/api/ingredients', { auth: bobToken }),
    site('GET', '/api/import/drafts', { auth: bobToken })]);
  record('S8', 'Unknown routes: no login -> 401 (no route probing), logged in -> 404', '401 x2, 404 x3',
    `${unknownNoLogin.map((r) => r.status).join(',')}, ${unknown.map((r) => r.status).join(',')}`,
    unknownNoLogin.every((r) => r.status === 401) && unknown.every((r) => r.status === 404));

  // S9 wrong password: same answer for a wrong password and an unknown email (no account guessing)
  const login = await Promise.all([
    site('POST', '/api/auth/login', { json: { email: `nobody-${crypto.randomUUID()}@example.com`, password: 'Wrong-password-123!' } }),
    site('POST', '/api/auth/login', { json: { email: 'not an email', password: 'x' } })]);
  record('S9', 'Login with unknown account / bad email', '401, 400', login.map((r) => r.status).join(','),
    login[0].status === 401 && login[1].status === 400);

  // S10 secret exposure: no stack traces, database links, keys or secrets in any answer
  const leakTexts = [...noLogin, ...fake, ...admin, ...bad, ...own, ...unknown, ...login].map((r) => r.text).join('\n');
  const leak = /(postgres(ql)?:\/\/|JWT_SECRET|OTP_SECRET|x-api-key|RECIPE_API_KEY|"stack"|at [A-Za-z]+ \(.*\.js:\d+)/i.exec(leakTexts);
  record('S10', 'Secret exposure in error answers', 'nothing found', leak ? `found "${leak[0]}"` : 'nothing found', !leak);

  // S11 the Spoonacular key never reaches the browser
  const pageCode = (await Promise.all(['/import/js/import.js', '/import/js/api.js', '/import/import.html'].map((p) => site('GET', p)))).map((r) => r.text).join('\n');
  record('S11', 'API key not in any import page or script', 'not found', /apiKey|x-api-key|spoonacular\.com\/recipes\/extract/i.test(pageCode) ? 'found' : 'not found',
    !/apiKey|x-api-key|spoonacular\.com\/recipes\/extract/i.test(pageCode));

  // S13 the Recipe Library refuses photo links that are not Spoonacular's exact picture address
  const badPhotos = [];
  for (const imageUrl of ['https://evil.com/pixel.gif', 'https://img.spoonacular.com.evil.com/recipes/1-556x370.jpg', 'javascript:alert(1)']) {
    badPhotos.push((await api('POST', '/api/recipes', { auth: bobToken, json: {
      title: 'Photo trick', servings: 1, steps: ['x'], ingredients: [{ name: 'Egg', quantity: 1, unit: '' }], imageUrl } })).status);
  }
  record('S13', 'Fake photo links (tracking pixel, look-alike host, script)', '400 x3', badPhotos.join(','), badPhotos.every((s) => s === 400));

  // S14 profile: a token for an account that does not exist gets 404 (no one else's data)
  res = await site('GET', '/api/auth/me', { auth: bobToken });
  record('S14', 'Profile with a token for no real account', '404', res.status, res.status === 404);

  // S12 monitoring: the SSRF attempts from S4 were counted by the CloudWatch metric behind the
  // "import-ssrf-probe" alarm (log line -> metric filter -> metric). Needs the AWS CLI on this PC.
  record('S12', 'SSRF attempts counted in CloudWatch (alarm metric)', '>= 5 in the last 10 min', ...await blockedImportsMetric());

  return finish(cleanup);
}

async function blockedImportsMetric() {
  const env = { ...process.env, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_DEFAULT_REGION: 'us-east-1', MSYS_NO_PATHCONV: '1' };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const now = new Date();
      const out = execFileSync('aws', ['--endpoint-url', 'http://localhost:4566', 'cloudwatch', 'get-metric-statistics',
        '--namespace', 'RecipeOrganizer/Auth', '--metric-name', 'BlockedImports', '--period', '600', '--statistics', 'Sum',
        '--start-time', new Date(now - 10 * 60000).toISOString(), '--end-time', now.toISOString(), '--output', 'json'],
      { encoding: 'utf8', env });
      const sum = JSON.parse(out).Datapoints.reduce((total, point) => total + point.Sum, 0);
      if (sum >= 5) return [sum, true];
      if (attempt === 5) return [sum, false];
    } catch (error) {
      return [`could not read (${error.code === 'ENOENT' ? 'AWS CLI not installed' : 'error'})`, false];
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return ['no data', false];
}

async function finish(cleanup) {
  for (const step of cleanup) {
    try { await step(); } catch { /* best effort */ }
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((r) => r.id).join(', ')}` : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((error) => {
  console.error('Could not run the checks:', error.message);
  process.exitCode = 1;
});
