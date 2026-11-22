// SQL for trusted_devices: browsers allowed to skip the login code until expires_at.
// Only a SHA-256 hash of the cookie value is stored, never the value itself.
const db = require('./db');

async function create({ userId, tokenHash, userAgent, days }) {
  await db.query(
    `INSERT INTO trusted_devices (user_id, token_hash, user_agent, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
    [userId, tokenHash, userAgent ? userAgent.slice(0, 200) : null, days]
  );
}

// True only if this cookie belongs to THIS user, is not expired and was not cancelled.
async function isTrusted(userId, tokenHash) {
  const { rows } = await db.query(
    `SELECT 1 FROM trusted_devices
     WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > now()`,
    [userId, tokenHash]
  );
  return rows.length === 1;
}

// Logout on this browser: this device must ask for the code again next time.
async function revokeByHash(tokenHash) {
  await db.query(
    'UPDATE trusted_devices SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
    [tokenHash]
  );
}

// "Log out everywhere": no browser is trusted any more.
async function revokeAllForUser(userId) {
  await db.query(
    'UPDATE trusted_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
}

module.exports = { create, isTrusted, revokeByHash, revokeAllForUser };
