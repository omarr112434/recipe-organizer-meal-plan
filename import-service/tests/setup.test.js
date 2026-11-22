// Step 0 smoke tests: the app starts, answers health, and never leaks internals on errors.
const test = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = 'x'.repeat(48);
const { createApp } = require('../src/app');

async function start() {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('health answers 200 with security headers', async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/api/import-service/health`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('x-powered-by'), null);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  } finally {
    server.close();
  }
});

test('unknown route answers 404 in the shared error shape', async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/api/nope`);
    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(await res.json(), { error: { code: 'NOT_FOUND', message: 'Not found.' } });
  } finally {
    server.close();
  }
});

test('broken JSON answers 400 without leaking parser details', async () => {
  const { server, base } = await start();
  try {
    const res = await fetch(`${base}/api/import-service/health`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":'
    });
    const body = await res.json();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.error.code, 'VALIDATION_ERROR');
    assert.doesNotMatch(JSON.stringify(body), /Unexpected|SyntaxError|at /);
  } finally {
    server.close();
  }
});

test('config refuses a short JWT secret and a non-SSL database URL', () => {
  const config = require('../src/shared/config');
  const saved = { ...config };
  config.jwtSecret = 'short';
  config.authDatabaseUrl = 'postgresql://u:p@host/auth';
  const problems = config.check();
  Object.assign(config, saved);
  assert.ok(problems.some((p) => p.includes('JWT_SECRET')));
  assert.ok(problems.some((p) => p.includes('sslmode')));
});
