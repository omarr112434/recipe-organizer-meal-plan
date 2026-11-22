// Removes data that is no longer useful. Run once a day by EventBridge (see src/cleanup.js).
// Keeping less data = less to leak, and the tables stay small and fast.
const db = require('./db');

async function runCleanup() {
  const removed = {};

  // codes: expired or used more than a day ago
  removed.emailCodes = (await db.query(
    `DELETE FROM email_codes
     WHERE expires_at < now() - interval '1 day' OR consumed_at < now() - interval '1 day'`
  )).rowCount;

  // refresh tokens: only once EXPIRED. Revoked ones are kept until then on purpose, so a
  // stolen old token that is used again is still recognised as theft (reuse detection).
  removed.refreshTokens = (await db.query(
    'DELETE FROM refresh_tokens WHERE expires_at < now()'
  )).rowCount;

  // trusted browsers: expired, or cancelled more than a day ago
  removed.trustedDevices = (await db.query(
    `DELETE FROM trusted_devices
     WHERE expires_at < now() OR revoked_at < now() - interval '1 day'`
  )).rowCount;

  // sign-ups never verified within 24 hours (also frees the email for the real owner)
  removed.unverifiedUsers = (await db.query(
    `DELETE FROM users
     WHERE email_verified_at IS NULL AND created_at < now() - interval '24 hours'`
  )).rowCount;

  // login_attempts are NOT deleted here: the API user can only add to the security log.
  return removed;
}

module.exports = { runCleanup };
