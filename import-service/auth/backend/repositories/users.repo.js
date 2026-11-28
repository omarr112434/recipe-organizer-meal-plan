// All SQL for the users table.
// Rules: (1) user values ONLY as $1, $2... parameters, never glued into the SQL text;
//        (2) never SELECT *: every query lists only the columns it needs.
const db = require('./db');

// Sign-up / verification only need: does this email exist, and is it verified?
async function findByEmail(email) {
  const { rows } = await db.query(
    'SELECT id, email_verified_at FROM users WHERE email = $1',
    [email]
  );
  return rows[0] || null;
}

// Login needs a bit more (this is the ONLY query that reads password_hash).
async function findForLogin(email) {
  const { rows } = await db.query(
    'SELECT id, email, password_hash, role, email_verified_at FROM users WHERE email = $1',
    [email]
  );
  return rows[0] || null;
}

// After the code step we only know the user id (from the short MFA token).
async function findById(userId) {
  const { rows } = await db.query(
    'SELECT id, email, role FROM users WHERE id = $1',
    [userId]
  );
  return rows[0] || null;
}

// The profile page: only the name, email and role of a VERIFIED account (never the password hash).
async function findProfile(userId) {
  const { rows } = await db.query(
    'SELECT display_name, email, role FROM users WHERE id = $1 AND email_verified_at IS NOT NULL',
    [userId]
  );
  return rows[0] || null;
}

// Returns { id } of the new user, or null if the email is already taken.
// "role" is not in the INSERT, so the database always sets its default: 'user'.
// ON CONFLICT DO NOTHING = no error and no timing difference, so attackers learn nothing.
async function createUser({ email, displayName, passwordHash }) {
  const { rows } = await db.query(
    `INSERT INTO users (email, display_name, password_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [email, displayName, passwordHash] // the values for $1, $2, $3 (nothing secret is returned)
  );
  return rows[0] || null;
}

// Someone signs up again with an email that is still NOT verified: the newest name and
// password win. This blocks "pre-account takeover": an attacker who registered the
// victim's email first can't keep their own password on it, and can't verify it anyway
// (only the real inbox owner gets the code).
async function updatePendingUser({ userId, displayName, passwordHash }) {
  await db.query(
    `UPDATE users SET display_name = $2, password_hash = $3
     WHERE id = $1 AND email_verified_at IS NULL`,
    [userId, displayName, passwordHash]
  );
}

// Only flips an UNverified account to verified. Returns true if it changed.
async function markEmailVerified(client, userId) {
  const { rowCount } = await client.query(
    'UPDATE users SET email_verified_at = now() WHERE id = $1 AND email_verified_at IS NULL',
    [userId]
  );
  return rowCount === 1;
}

module.exports = { findByEmail, findForLogin, findById, findProfile, createUser, updatePendingUser, markEmailVerified };
