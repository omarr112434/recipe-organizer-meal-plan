// Sign-up and email-verification rules. Knows nothing about HTTP (no req / res here).
const db = require('../repositories/db');
const usersRepo = require('../repositories/users.repo');
const codesRepo = require('../repositories/codes.repo');
const passwords = require('./password');
const codes = require('./codes');
const mailer = require('./mailer');
const { sendCode, sendCodeQuietly } = require('./email-codes');
const { assertEmailDomain } = require('./email-domain');
const attemptsRepo = require('../repositories/attempts.repo');
const sessions = require('./session.service');
const { AppError } = require('../errors');
const { securityEvent } = require('../security-log');

const VERIFY = 'verify_email';

// The SAME answer for every sign-up, new email or not, so nobody can use this page
// to find out which emails have accounts (user enumeration).
const SAME_ANSWER = 'If this email can be used, we sent a 6-digit code to it.';

// One answer for every wrong case (unknown email, wrong / expired / used code).
const BAD_CODE = new AppError(400, 'INVALID_CODE', 'The code is wrong or has expired.');

async function register({ displayName, email, password }, ip) {
  const problems = passwords.checkPolicy(password, email);
  if (problems.length > 0) {
    throw new AppError(400, 'WEAK_PASSWORD', `Password needs: ${problems.join(', ')}.`);
  }

  // The part after @ must be a domain that can receive email (DNS MX check).
  // This depends only on the domain, not on any account, so it reveals nothing about users.
  await assertEmailDomain(email);

  // Hash BEFORE checking whether the email exists, so both cases take the same ~250 ms
  // (an attacker can't tell "new" from "taken" by measuring the response time).
  const passwordHash = await passwords.hash(password);

  const created = await usersRepo.createUser({ email, displayName, passwordHash });
  if (created) {
    await sendCode(created.id, email, VERIFY);
    securityEvent('register', { email, outcome: 'created', ip });
    return SAME_ANSWER;
  }

  // The email already exists. The website shows the same answer either way.
  const existing = await usersRepo.findByEmail(email);
  if (existing && existing.email_verified_at) {
    await mailer.sendAlreadyRegistered(email); // only the real inbox owner sees this
    securityEvent('register', { email, outcome: 'already_registered', ip });
  } else if (existing) {
    await usersRepo.updatePendingUser({ userId: existing.id, displayName, passwordHash });
    await sendCodeQuietly(existing.id, email, VERIFY);
    securityEvent('register', { email, outcome: 'pending_updated', ip });
  }
  return SAME_ANSWER;
}

// The right code proves the person owns the inbox (the same proof the login code gives),
// and they just chose the password, so they are logged in straight away: no second code.
async function verifyEmail({ email, code }, { ip, userAgent }) {
  const user = await usersRepo.findByEmail(email);
  if (!user || user.email_verified_at) {
    securityEvent('verify_email', { email, outcome: 'failed', ip });
    throw BAD_CODE;
  }

  const active = await codesRepo.findActive(user.id, VERIFY);
  if (!active || !codes.codeMatches(code, user.id, VERIFY, active.code_hash)) {
    if (active) await codesRepo.addFailedAttempt(active.id); // 5 wrong tries kill the code
    securityEvent('verify_email', { email, outcome: 'failed', ip });
    throw BAD_CODE;
  }

  // use the code AND activate the account together, or not at all
  await db.withTransaction(async (client) => {
    const used = await codesRepo.consume(client, active.id);
    if (!used) throw BAD_CODE; // another request used it a moment ago
    await usersRepo.markEmailVerified(client, user.id);
  });

  securityEvent('verify_email', { email, outcome: 'verified', ip });

  // log in: same result as a successful login (access token + refresh-token session)
  const verified = await usersRepo.findById(user.id);
  await attemptsRepo.record({ email, userId: verified.id, ip, success: true, reason: 'code_ok' });
  return sessions.logIn(verified, userAgent);
}

// Same answer whether the email exists or not; limits are applied silently.
async function resendCode({ email }, ip) {
  const user = await usersRepo.findByEmail(email);
  if (user && !user.email_verified_at) {
    await sendCodeQuietly(user.id, email, VERIFY);
  }
  securityEvent('resend_code', { email, ip });
  return SAME_ANSWER;
}

// The logged-in user's OWN profile. The id comes from the signed token (never from the request),
// so nobody can read someone else's profile (no IDOR). A deleted account -> 404.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function profile(userId) {
  const user = UUID.test(userId) ? await usersRepo.findProfile(userId) : null;
  if (!user) throw new AppError(404, 'NOT_FOUND', 'Account not found.');
  return { displayName: user.display_name, email: user.email, role: user.role };
}

module.exports = { register, verifyEmail, resendCode, profile, SAME_ANSWER };
