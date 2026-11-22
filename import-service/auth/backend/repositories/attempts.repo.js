// SQL for login_attempts: the security log of every login try.
// The database only lets auth_app ADD rows here, never edit or delete them.
const db = require('./db');

async function record({ email, userId = null, ip = null, success, reason }) {
  await db.query(
    `INSERT INTO login_attempts (email, user_id, ip, success, reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [email.slice(0, 254), userId, ip, success, reason]
  );
}

// Wrong passwords for this email in the last N minutes, counted only AFTER the last
// successful login (a success "resets" the counter). Works for emails that don't exist too,
// so the lock can't be used to find out which emails have accounts.
async function recentFailures(email, minutes) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS failures, max(created_at) AS last_failure
     FROM login_attempts
     WHERE email = $1
       AND reason = 'bad_credentials'
       AND created_at > now() - make_interval(mins => $2)
       AND created_at > COALESCE(
             (SELECT max(created_at) FROM login_attempts WHERE email = $1 AND success),
             '-infinity')`,
    [email, minutes]
  );
  return rows[0];
}

module.exports = { record, recentFailures };
