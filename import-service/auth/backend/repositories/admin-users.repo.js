// SQL for the admin "manage users" screen. Same rules: parameters only, no SELECT *,
// and never password_hash / tokens in what we return.
const db = require('./db');

// What an admin may see about a user. A fixed text written here (never user input), so putting it
// into the SQL with ${...} is safe; user values still go only through $1, $2...
const ADMIN_VIEW = `id, email, display_name, role,
  email_verified_at IS NOT NULL AS verified, created_at`;

// In LIKE, % and _ are wildcards. A user typing "%" must search for a real "%", not "everything".
function escapeLike(text) {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// Newest first, 20 per page, optional search in email or name.
async function list({ q, page, pageSize }) {
  const search = q ? `%${escapeLike(q)}%` : null;
  const { rows } = await db.query(
    `SELECT ${ADMIN_VIEW}, count(*) OVER ()::int AS total
     FROM users
     WHERE $1::text IS NULL OR email ILIKE $1 ESCAPE '\\' OR display_name ILIKE $1 ESCAPE '\\'
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [search, pageSize, (page - 1) * pageSize]
  );
  const total = rows.length ? rows[0].total : 0;
  return { users: rows.map(({ total: _, ...user }) => user), total };
}

// Locks every admin row until the transaction ends, so two admins demoting each other at
// the same moment can't BOTH succeed and leave the app with no admin at all.
async function lockAdmins(client) {
  const { rows } = await client.query("SELECT id FROM users WHERE role = 'admin' FOR UPDATE");
  return rows.map((row) => row.id);
}

async function findForUpdate(client, userId) {
  const { rows } = await client.query(`SELECT ${ADMIN_VIEW} FROM users WHERE id = $1 FOR UPDATE`, [userId]);
  return rows[0] || null;
}

async function setRole(client, userId, role) {
  const { rows } = await client.query(
    `UPDATE users SET role = $2 WHERE id = $1 RETURNING ${ADMIN_VIEW}`,
    [userId, role]
  );
  return rows[0];
}

// Deleting the user also deletes their codes, sessions and trusted devices (ON DELETE CASCADE).
// Their login_attempts rows stay as security history (user_id becomes NULL).
async function remove(client, userId) {
  const { rowCount } = await client.query('DELETE FROM users WHERE id = $1', [userId]);
  return rowCount === 1;
}

module.exports = { list, lockAdmins, findForUpdate, setRole, remove };
