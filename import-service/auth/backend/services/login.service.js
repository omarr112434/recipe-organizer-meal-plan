// Login rules: step 1 email + password, step 2 the 6-digit code from the email (MFA).
// A "trusted device" cookie lets the user skip step 2 on that browser for 2 days.
// Knows nothing about HTTP: the controller handles cookies and status codes.
const db = require('../repositories/db');
const usersRepo = require('../repositories/users.repo');
const codesRepo = require('../repositories/codes.repo');
const attemptsRepo = require('../repositories/attempts.repo');
const devicesRepo = require('../repositories/devices.repo');
const passwords = require('./password');
const codes = require('./codes');
const tokens = require('./tokens');
const mailer = require('./mailer');
const sessions = require('./session.service');
const { AppError } = require('../errors');
const { securityEvent } = require('../security-log');

const LOGIN = 'login';
const MAX_FAILURES = 5;        // wrong passwords allowed...
const LOCK_MINUTES = 15;       // ...in this many minutes, then the email is locked
const TRUST_DAYS = 2;          // "trust this device" lasts 2 days
const RESEND_GAP_SECONDS = 60;
const RESEND_MAX = 5;          // max codes in 5 minutes

// One answer for unknown email AND wrong password (no hint which one was wrong).
const BAD_LOGIN = new AppError(401, 'INVALID_LOGIN', 'Email or password is wrong.');
const BAD_CODE = new AppError(400, 'INVALID_CODE', 'The code is wrong or has expired.');

async function sendLoginCode(user) {
  const stats = await codesRepo.recentStats(user.id, LOGIN, 5);
  if (stats.last_sent && (Date.now() - new Date(stats.last_sent).getTime()) / 1000 < RESEND_GAP_SECONDS) {
    throw new AppError(429, 'TOO_MANY_CODES', 'Please wait a minute before asking for a new code.', RESEND_GAP_SECONDS);
  }
  if (stats.count >= RESEND_MAX) {
    throw new AppError(429, 'TOO_MANY_CODES', 'Too many codes. Please wait 5 minutes.', 300);
  }
  const code = codes.makeCode();
  await codesRepo.replaceCode({
    userId: user.id,
    purpose: LOGIN,
    codeHash: codes.hashCode(code, user.id, LOGIN),
    minutes: codes.CODE_MINUTES
  });
  await mailer.sendLoginCode(user.email, code, codes.CODE_MINUTES);
}

// What a successful login returns (the controller turns it into the HTTP answer + cookies).
async function finishLogin(user, reason, ip, userAgent) {
  await attemptsRepo.record({ email: user.email, userId: user.id, ip, success: true, reason });
  securityEvent('login', { email: user.email, outcome: reason, ip });
  const session = await sessions.startSession(user.id, userAgent); // refresh token (1d)
  return { accessToken: tokens.signAccessToken(user), expiresIn: tokens.ACCESS_MINUTES * 60, user, ...session };
}

// STEP 1: email + password.
// Returns either { accessToken... } (trusted device) or { mfaToken } (a code was emailed).
async function login({ email, password }, { ip, deviceCookie, userAgent }) {
  // Lock check FIRST, by email (also for emails that don't exist -> no enumeration).
  const { failures } = await attemptsRepo.recentFailures(email, LOCK_MINUTES);
  if (failures >= MAX_FAILURES) {
    await attemptsRepo.record({ email, ip, success: false, reason: 'locked' });
    securityEvent('login', { email, outcome: 'locked', ip });
    throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong attempts. Try again in 15 minutes.', LOCK_MINUTES * 60);
  }

  const user = await usersRepo.findForLogin(email);
  const passwordOk = user
    ? await passwords.matches(password, user.password_hash)
    : await passwords.wasteSameTime(password); // same ~250 ms when the email doesn't exist

  if (!passwordOk) {
    await attemptsRepo.record({ email, userId: user ? user.id : null, ip, success: false, reason: 'bad_credentials' });
    securityEvent('login', { email, outcome: 'bad_credentials', ip });
    throw BAD_LOGIN;
  }

  // Password is right from here on, so it is safe to say what is missing.
  const publicUser = { id: user.id, email: user.email, role: user.role };

  if (!user.email_verified_at) {
    await attemptsRepo.record({ email, userId: user.id, ip, success: false, reason: 'unverified' });
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email first (check your inbox for the code).');
  }

  // Trusted browser (cookie set at an earlier login) -> no code needed.
  if (deviceCookie && await devicesRepo.isTrusted(user.id, tokens.sha256(deviceCookie))) {
    return finishLogin(publicUser, 'trusted_device', ip, userAgent);
  }

  // Send a code. If one was sent less than a minute ago we don't send another (no inbox spam),
  // but the user can still continue with the code that is already in their inbox.
  let message = 'We sent a 6-digit code to your email.';
  try {
    await sendLoginCode(publicUser);
  } catch (error) {
    if (error.code !== 'TOO_MANY_CODES') throw error;
    message = 'We already sent you a code a moment ago. Please use the code in your email.';
  }
  await attemptsRepo.record({ email, userId: user.id, ip, success: false, reason: 'code_sent' });
  return { mfaToken: tokens.signMfaToken(user.id), message };
}

// STEP 2: the code from the email. trustDevice = the "trust this device for 2 days" tick.
async function verifyLoginCode({ mfaToken, code, trustDevice }, { ip, userAgent }) {
  const userId = tokens.readMfaToken(mfaToken); // 401 if forged or older than 10 minutes
  const user = await usersRepo.findById(userId);
  if (!user) throw BAD_CODE;

  const active = await codesRepo.findActive(user.id, LOGIN);
  if (!active || !codes.codeMatches(code, user.id, LOGIN, active.code_hash)) {
    if (active) await codesRepo.addFailedAttempt(active.id); // 5 wrong tries kill the code
    await attemptsRepo.record({ email: user.email, userId: user.id, ip, success: false, reason: 'code_failed' });
    securityEvent('login', { email: user.email, outcome: 'code_failed', ip });
    throw BAD_CODE;
  }

  await db.withTransaction(async (client) => {
    if (!await codesRepo.consume(client, active.id)) throw BAD_CODE; // single use
  });

  let deviceToken = null;
  if (trustDevice) {
    deviceToken = tokens.randomToken(); // goes to the browser as a cookie
    await devicesRepo.create({ userId: user.id, tokenHash: tokens.sha256(deviceToken), userAgent, days: TRUST_DAYS });
  }

  const result = await finishLogin(user, 'code_ok', ip, userAgent);
  return { ...result, deviceToken, trustDays: TRUST_DAYS };
}

// New login code (same limits). The mfaToken proves the password step was done.
async function resendLoginCode({ mfaToken }) {
  const user = await usersRepo.findById(tokens.readMfaToken(mfaToken));
  if (!user) throw BAD_CODE;
  await sendLoginCode(user);
  return 'We sent a new code to your email.';
}

module.exports = { login, verifyLoginCode, resendLoginCode, TRUST_DAYS };
