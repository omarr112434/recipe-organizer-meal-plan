// Proves the auth database rejects bad data on its own, connected as the API user (auth_app).
// Everything runs inside one transaction that is rolled back: nothing is left in the database.
//   node auth/db/check-protections.js
require('dotenv').config({ quiet: true });
const { Client } = require('pg');

const HASH = 'a'.repeat(64);
const BCRYPT = '$2b$12$' + 'A'.repeat(53);

const cases = [
  ['valid user is accepted', true,
    `INSERT INTO users (id, email, display_name, password_hash) VALUES ('00000000-0000-0000-0000-000000000001', 'sara@example.com', 'Sara', '${BCRYPT}')`],
  ['duplicate email', false,
    `INSERT INTO users (email, display_name, password_hash) VALUES ('sara@example.com', 'Sara 2', '${BCRYPT}')`],
  ['upper-case email (would allow look-alike accounts)', false,
    `INSERT INTO users (email, display_name, password_hash) VALUES ('Sara@Example.com', 'Sara', '${BCRYPT}')`],
  ['malformed email', false,
    `INSERT INTO users (email, display_name, password_hash) VALUES ('not-an-email', 'X', '${BCRYPT}')`],
  ['plain-text password', false,
    `INSERT INTO users (email, display_name, password_hash) VALUES ('p@example.com', 'P', 'Password123!')`],
  ['unknown role "superadmin"', false,
    `INSERT INTO users (email, display_name, password_hash, role) VALUES ('r@example.com', 'R', '${BCRYPT}', 'superadmin')`],
  ['empty display name', false,
    `INSERT INTO users (email, display_name, password_hash) VALUES ('e@example.com', '   ', '${BCRYPT}')`],
  ['email code valid for 1 hour', false,
    `INSERT INTO email_codes (user_id, purpose, code_hash, expires_at) VALUES ('00000000-0000-0000-0000-000000000001', 'login', '${HASH}', now() + interval '1 hour')`],
  ['email code stored in plain text', false,
    `INSERT INTO email_codes (user_id, purpose, code_hash, expires_at) VALUES ('00000000-0000-0000-0000-000000000001', 'login', '123456', now() + interval '10 minutes')`],
  ['6th wrong code attempt', false,
    `INSERT INTO email_codes (user_id, purpose, code_hash, expires_at, attempts) VALUES ('00000000-0000-0000-0000-000000000001', 'login', '${HASH}', now() + interval '10 minutes', 6)`],
  ['refresh token valid for 30 days', false,
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES ('00000000-0000-0000-0000-000000000001', gen_random_uuid(), '${HASH}', now() + interval '30 days')`],
  ['trusted device for 10 days', false,
    `INSERT INTO trusted_devices (user_id, token_hash, expires_at) VALUES ('00000000-0000-0000-0000-000000000001', '${HASH}', now() + interval '10 days')`],
  ['token for a user that does not exist', false,
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES (gen_random_uuid(), gen_random_uuid(), '${HASH}', now() + interval '1 day')`],
  ['login attempt is recorded', true,
    `INSERT INTO login_attempts (email, success, reason) VALUES ('sara@example.com', false, 'bad_credentials')`],
  ['failed attempt marked as success', false,
    `INSERT INTO login_attempts (email, success, reason) VALUES ('sara@example.com', true, 'bad_credentials')`],
  ['API edits the security log (hide tracks)', false, `UPDATE login_attempts SET success = true`],
  ['API deletes the security log (hide tracks)', false, `DELETE FROM login_attempts`],
  ['API drops a table', false, `DROP TABLE users`],
  ['API creates a table', false, `CREATE TABLE evil (id int)`],
  ['API wipes a table with TRUNCATE', false, `TRUNCATE users`]
];

(async () => {
  const db = new Client({ connectionString: process.env.AUTH_DATABASE_URL });
  await db.connect();
  const who = (await db.query('SELECT current_user')).rows[0].current_user;
  console.log(`connected as ${who}\n`);

  let pass = 0;
  await db.query('BEGIN');
  for (const [name, shouldWork, sql] of cases) {
    await db.query('SAVEPOINT s');
    let worked = true;
    let why = '';
    try {
      await db.query(sql);
    } catch (error) {
      worked = false;
      why = `${error.code} ${error.constraint || error.message}`;
      await db.query('ROLLBACK TO SAVEPOINT s');
    }
    const ok = worked === shouldWork;
    if (ok) pass += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${shouldWork ? 'accepted' : 'rejected'}: ${name}${why ? `  (${why})` : ''}`);
  }

  // SQL injection attempt sent the safe way (parameter): stored as plain text, nothing executed
  await db.query('SAVEPOINT s');
  const evil = "x'); DROP TABLE users; --@example.com";
  try {
    await db.query('SELECT id FROM users WHERE email = $1', [evil]);
    const still = (await db.query("SELECT to_regclass('public.users') IS NOT NULL AS exists")).rows[0].exists;
    console.log(`${still ? 'PASS' : 'FAIL'}  SQL injection in a parameter is treated as text, users table still exists`);
    if (still) pass += 1;
  } catch (error) {
    console.log('FAIL  injection test errored:', error.code);
  }

  await db.query('ROLLBACK');
  await db.end();
  console.log(`\n${pass}/${cases.length + 1} passed, transaction rolled back (no data kept)`);
  process.exit(pass === cases.length + 1 ? 0 : 1);
})().catch((error) => {
  console.error('could not run:', error.code || error.message);
  process.exit(1);
});
