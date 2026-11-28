// The import log (ingredients database). The API may only ADD rows and count them:
// it can't edit or delete them (see ingredients/db/001_init.sql).
// SQL INJECTION: values are always passed as $1, $2... parameters, never put into the SQL text.
const db = require('../../../ingredients/backend/repositories/db');

// statuses that used one of our paid Spoonacular calls
const CALLED = ['ok', 'failed'];

async function add({ userId, host, status }) {
  await db.query('INSERT INTO import_log (user_id, url_host, status) VALUES ($1, $2, $3)', [userId, host || null, status]);
}

// calls by everyone since midnight UTC (Spoonacular's daily quota resets at midnight UTC)
async function callsToday() {
  const { rows } = await db.query(
    "SELECT count(*)::int AS calls FROM import_log WHERE status = ANY($1) AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    [CALLED]
  );
  return rows[0].calls;
}

// calls by one user in the last hour
async function userCallsLastHour(userId) {
  const { rows } = await db.query(
    "SELECT count(*)::int AS calls FROM import_log WHERE user_id = $1 AND status = ANY($2) AND created_at > now() - interval '1 hour'",
    [userId, CALLED]
  );
  return rows[0].calls;
}

module.exports = { add, callsToday, userCallsLastHour };
