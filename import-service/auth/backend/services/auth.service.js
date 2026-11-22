// Sign-up and email-verification rules. Knows nothing about HTTP (no req / res here).
const db = require('../repositories/db');
const usersRepo = require('../repositories/users.repo');
const codesRepo = require('../repositories/codes.repo');
const passwords = require('./password');
const codes = require('./codes');
const mailer = require('./mailer');
const { assertEmailDomain } = require('./email-domain');
const attemptsRepo = require('../repositories/attempts.repo');
const sessions = require('./session.service');
const tokens = require('./tokens');
const { AppError } = require('../errors');
const { securityEvent } = require('../security-log');

const VERIFY = 'verify_email';
const RESEND_GAP_SECONDS = 60;    // at most 1 code per minute
const RESEND_WINDOW_MINUTES = 5;  // and at most 5 codes...
const RESEND_MAX = 5;             // ...in 5 minutes

// The SAME answer for every sign-up, new email or not, so nobody can use this page
// to find out which emails have accounts (user enumeration).
const SAME_ANSWER = 'If this email can be used, we sent a 6-digit code to it.';

// One answer for every wrong case (unknown email, wrong / expired / used code).
const BAD_CODE = new AppError(400, 'INVALID_CODE', 'The code is wrong or has expired.');

// Makes a new code, saves its hash and emails it. Respects the resend limits.
async function sendCode(userId, email, purpose) {
  const stats = await codesRepo.recentStats(userId, purpose, RESEND_WINDOW_MINUTES);

  if (stats.last_sent) {
    const secondsSince = (Date.now() - new Date(stats.last_sent).getTime()) / 1000;
    if (secondsSince < RESEND_GAP_SECONDS) {
      throw new AppError(429, 'TOO_MANY_CODES', 'Please wait a minute before asking for a new code.',
        Math.ceil(RESEND_GAP_SECONDS - secondsSince));
    }
  }
  if (stats.count >= RESEND_MAX) {
    throw new AppError(429, 'TOO_MANY_CODES', 'Too many codes. Please wait 5 minutes.', RESEND_WINDOW_MINUTES * 60);
  }

  const code = codes.makeCode();
  await codesRepo.replaceCode({
    userId,
    purpose,
    codeHash: codes.hashCode(code, userId, purpose), // only the hash is stored
    minutes: codes.CODE_MINUTES
  });
  await mailer.sendVerificationCode(email, code, codes.CODE_MINUTES);
}

// Same as sendCode, but a rate-limit refusal is kept silent (see register / resend).
async function sendCodeQuietly(userId, email, purpose) {
  try {
    await sendCode(userId, email, purpose);
  } catch (error) {
    if (error.code !== 'TOO_MANY_CODES') throw error;
  }
}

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
  const session = await sessions.startSession(verified.id, userAgent);
  return {
    accessToken: tokens.signAccessToken(verified),
    expiresIn: tokens.ACCESS_MINUTES * 60,
    user: verified,
    ...session
  };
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

module.exports = { register, verifyEmail, resendCode, SAME_ANSWER };
