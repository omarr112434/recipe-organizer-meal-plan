// Password rules and hashing.
const bcrypt = require('bcryptjs');

// 12 rounds = about 250 ms per hash: fine for one login, very slow for an attacker
// trying millions of guesses on a stolen database.
const BCRYPT_ROUNDS = 12;

// bcrypt only reads the first 72 BYTES of a password and silently ignores the rest,
// so we refuse longer passwords instead of pretending they are fully used.
const MAX_BYTES = 72;
const MIN_LENGTH = 10;

// A few of the most used passwords (a real app would load a bigger list).
const COMMON = new Set([
  'password1234', 'password123!', 'qwerty123456', '123456789012', 'iloveyou1234',
  'admin1234567', 'welcome12345', 'letmein12345', 'football1234', 'abc123456789',
  'passw0rd1234', 'p@ssword1234', 'qwertyuiop12', '1q2w3e4r5t6y', 'changeme1234'
]);

// Returns a list of problems (empty list = the password is acceptable).
function checkPolicy(password, email) {
  const problems = [];

  if (password.length < MIN_LENGTH) problems.push(`at least ${MIN_LENGTH} characters`);
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES) problems.push(`at most ${MAX_BYTES} bytes`);
  if (!/[a-z]/.test(password)) problems.push('a lower-case letter');
  if (!/[A-Z]/.test(password)) problems.push('an upper-case letter');
  if (!/[0-9]/.test(password)) problems.push('a number');
  if (COMMON.has(password.toLowerCase())) problems.push('not a common password');

  // the part before @ (e.g. "sara" from sara@example.com) must not be inside the password
  const name = email.split('@')[0];
  if (name.length >= 3 && password.toLowerCase().includes(name)) {
    problems.push('must not contain your email name');
  }

  return problems;
}

function hash(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

function matches(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

// For an email that does NOT exist we still run one bcrypt compare against this fake hash,
// so "unknown email" takes as long as "wrong password" (no timing hint for attackers).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-just-for-timing', BCRYPT_ROUNDS);
async function wasteSameTime(password) {
  await bcrypt.compare(password, DUMMY_HASH);
  return false;
}

module.exports = { checkPolicy, hash, matches, wasteSameTime };
