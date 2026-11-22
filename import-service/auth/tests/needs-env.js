// Some tests use the REAL auth database on Neon and SES on Floci. They need import-service/.env
// (database password and secrets), which is never in Git. Without it those test files are
// skipped with a clear message, instead of hanging while trying to reach the database.
const path = require('path');
require('dotenv').config({ quiet: true, path: path.join(__dirname, '..', '..', '.env') });

const ready = Boolean(process.env.AUTH_DATABASE_URL && process.env.JWT_SECRET && process.env.OTP_SECRET);

// Returns true when the calling test file should stop (and records one skipped test).
function skipWithoutEnv(test) {
  if (!ready) {
    test('needs import-service/.env (Neon database + secrets): get it privately from Ahmed Bassem', { skip: true }, () => {});
  }
  return !ready;
}

module.exports = { ready, skipWithoutEnv };
