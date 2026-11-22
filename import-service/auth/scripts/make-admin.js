// Makes ONE existing, verified user an admin. There is no API or page that lets anyone make
// themselves admin: the very first admin is created by whoever runs the service, with this script
// (it needs the database password from .env). After that, admins can promote others in the app.
//   npm run make-admin -- someone@example.com
require('dotenv').config({ quiet: true });
const db = require('../backend/repositories/db');

(async () => {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  if (!email.includes('@')) {
    console.log('Usage: npm run make-admin -- someone@example.com');
    process.exit(1);
  }

  const { rows } = await db.query(
    `UPDATE users SET role = 'admin'
     WHERE email = $1 AND email_verified_at IS NOT NULL
     RETURNING id`,
    [email]
  );
  console.log(rows.length
    ? `${email} is now an admin. Log out and in again to get an admin token.`
    : 'No verified user with that email. Sign up and verify the email first.');
  await db.pool.end();
  process.exit(rows.length ? 0 : 1);
})().catch((error) => {
  console.error('Could not run:', error.code || error.message);
  process.exit(1);
});
