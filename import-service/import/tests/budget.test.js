// The import budget (5 per user per hour, 45 per day for the whole app).
// The counts are faked, so no rows are written to the real, append-only import log.
const test = require('node:test');
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });
const assert = require('node:assert');
const importLog = require('../backend/repositories/import-log.repo');
const { checkBudget } = require('../backend/services/budget');

function fakeCounts(t, { user, today }) {
  const added = [];
  t.mock.method(importLog, 'userCallsLastHour', async () => user);
  t.mock.method(importLog, 'callsToday', async () => today);
  t.mock.method(importLog, 'add', async (row) => { added.push(row); });
  return added;
}

test('B1 under both limits -> allowed, nothing logged yet', async (t) => {
  const added = fakeCounts(t, { user: 4, today: 44 });
  await checkBudget('user-1', 'a.com');
  assert.strictEqual(added.length, 0);
});

test('B2 6th import in an hour -> 429 with Retry-After, attempt recorded as "limited"', async (t) => {
  const added = fakeCounts(t, { user: 5, today: 0 });
  await assert.rejects(checkBudget('user-1', 'a.com'), { status: 429, retryAfter: 3600 });
  assert.deepStrictEqual(added, [{ userId: 'user-1', host: 'a.com', status: 'limited' }]);
});

test('B3 app used 45 today -> 503 until midnight UTC, even for a new user', async (t) => {
  fakeCounts(t, { user: 0, today: 45 });
  await assert.rejects(checkBudget('someone-new', 'a.com'), (error) => error.status === 503 && error.retryAfter > 0 && error.retryAfter <= 86400);
});

test('B4 the real counting queries run on Neon (read-only)', { skip: !process.env.INGREDIENTS_DATABASE_URL }, async () => {
  assert.strictEqual(typeof await importLog.callsToday(), 'number');
  assert.strictEqual(await importLog.userCallsLastHour('nobody-has-this-id'), 0);
  await require('../../ingredients/backend/repositories/db').pool.end();
});
