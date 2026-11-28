// Emails a 6-digit code, for sign-up ('verify_email') or for login ('login').
// One place for both, so the limits are the same everywhere:
//   at most 1 code per minute, and at most 5 codes in 5 minutes (no inbox spam / email bombing).
const codesRepo = require('../repositories/codes.repo');
const codes = require('./codes');
const mailer = require('./mailer');
const { AppError } = require('../errors');

const GAP_SECONDS = 60;
const WINDOW_MINUTES = 5;
const MAX_IN_WINDOW = 5;

// which email to send for which purpose
const EMAIL_FOR = { verify_email: 'sendVerificationCode', login: 'sendLoginCode' };

async function sendCode(userId, email, purpose) {
  const stats = await codesRepo.recentStats(userId, purpose, WINDOW_MINUTES);
  const secondsSinceLast = stats.last_sent ? (Date.now() - new Date(stats.last_sent).getTime()) / 1000 : Infinity;

  if (secondsSinceLast < GAP_SECONDS) {
    const wait = Math.ceil(GAP_SECONDS - secondsSinceLast);
    throw new AppError(429, 'TOO_MANY_CODES', 'Please wait a minute before asking for a new code.', wait);
  }
  if (stats.count >= MAX_IN_WINDOW) {
    throw new AppError(429, 'TOO_MANY_CODES', 'Too many codes. Please wait 5 minutes.', WINDOW_MINUTES * 60);
  }

  const code = codes.makeCode();
  await codesRepo.replaceCode({
    userId,
    purpose,
    codeHash: codes.hashCode(code, userId, purpose), // only the hash is stored, never the code
    minutes: codes.CODE_MINUTES
  });
  await mailer[EMAIL_FOR[purpose]](email, code, codes.CODE_MINUTES);
}

// Same, but hitting the limit is not an error: returns false instead.
// (Used where telling the caller "too many codes" would reveal whether an account exists.)
async function sendCodeQuietly(userId, email, purpose) {
  try {
    await sendCode(userId, email, purpose);
    return true;
  } catch (error) {
    if (error.code === 'TOO_MANY_CODES') return false;
    throw error;
  }
}

module.exports = { sendCode, sendCodeQuietly };
