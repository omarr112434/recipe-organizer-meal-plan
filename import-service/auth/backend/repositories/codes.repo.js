// All SQL for the email_codes table. Same rules: parameters only, no SELECT *.
const db = require('./db');

// Cancels older unused codes of the same purpose, then saves the new one (all or nothing).
async function replaceCode({ userId, purpose, codeHash, minutes }) {
  await db.withTransaction(async (client) => {
    await client.query(
      `UPDATE email_codes SET consumed_at = now()
       WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [userId, purpose]
    );
    await client.query(
      `INSERT INTO email_codes (user_id, purpose, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [userId, purpose, codeHash, minutes]
    );
  });
}

// The newest code that is unused and not expired, or null.
async function findActive(userId, purpose) {
  const { rows } = await db.query(
    `SELECT id, code_hash FROM email_codes
     WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC LIMIT 1`,
    [userId, purpose]
  );
  return rows[0] || null;
}

// +1 wrong try. On the 5th wrong try the code is killed (consumed), so it can't be guessed.
async function addFailedAttempt(codeId) {
  await db.query(
    `UPDATE email_codes
     SET attempts = attempts + 1,
         consumed_at = CASE WHEN attempts + 1 >= 5 THEN now() ELSE consumed_at END
     WHERE id = $1 AND consumed_at IS NULL`,
    [codeId]
  );
}

// Uses the code once. "AND consumed_at IS NULL" keeps it single-use even if two
// requests arrive at the same moment: only one of them gets rowCount = 1.
async function consume(client, codeId) {
  const { rowCount } = await client.query(
    'UPDATE email_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL',
    [codeId]
  );
  return rowCount === 1;
}

// For the resend limit: how many codes in the last N minutes, and when the last one was sent.
async function recentStats(userId, purpose, minutes) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS count, max(created_at) AS last_sent
     FROM email_codes
     WHERE user_id = $1 AND purpose = $2 AND created_at > now() - make_interval(mins => $3)`,
    [userId, purpose, minutes]
  );
  return rows[0];
}

module.exports = { replaceCode, findActive, addFailedAttempt, consume, recentStats };
