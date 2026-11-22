// SQL for refresh_tokens. Only the SHA-256 hash of the cookie value is stored.
// family_id links every token created from ONE login by rotation, so if a stolen old
// token is reused we can cancel that whole login session at once.
const db = require('./db');
const config = require('../../../src/shared/config');

async function create({ userId, familyId, tokenHash, userAgent, days }, client = db) {
  const { rows } = await client.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
     RETURNING id`,
    [userId, familyId, tokenHash, userAgent ? userAgent.slice(0, 200) : null, days]
  );
  return rows[0].id;
}

async function findByHash(tokenHash) {
  const { rows } = await db.query(
    `SELECT id, user_id, family_id, revoked_reason,
            expires_at <= now() AS expired,
            revoked_at > now() - make_interval(secs => $2) AS revoked_just_now
     FROM refresh_tokens WHERE token_hash = $1`,
    [tokenHash, config.refreshReuseGraceSeconds]
  );
  return rows[0] || null;
}

// Marks the old token as used ("rotated") and links it to the new one.
// "AND revoked_at IS NULL" = only ONE request can rotate a token, even at the same moment.
async function markRotated(client, oldId, newId) {
  const { rowCount } = await client.query(
    `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated', replaced_by = $2
     WHERE id = $1 AND revoked_at IS NULL`,
    [oldId, newId]
  );
  return rowCount === 1;
}

// Cancels every still-active token of one login session.
async function revokeFamily(familyId, reason) {
  await db.query(
    `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = $2
     WHERE family_id = $1 AND revoked_at IS NULL`,
    [familyId, reason]
  );
}

// Cancels every still-active token of a user ("log out everywhere", password change, ban).
async function revokeAllForUser(userId, reason) {
  await db.query(
    `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = $2
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, reason]
  );
}

module.exports = { create, findByHash, markRotated, revokeFamily, revokeAllForUser };
