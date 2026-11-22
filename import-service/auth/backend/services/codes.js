// 6-digit email codes: make one, hash it for the database, check a typed code.
const crypto = require('crypto');
const config = require('../../../src/shared/config');

const CODE_MINUTES = 10; // how long a code works

// crypto.randomInt is cryptographically random (Math.random is NOT safe for codes).
// padStart keeps leading zeros: 7 -> "000007".
function makeCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// HMAC = a hash mixed with our secret OTP_SECRET.
// A plain hash of a 6-digit code could be cracked in a second (only 1 million options);
// without the secret, a stolen database gives an attacker nothing.
// The user id and purpose are mixed in too, so a code only works for that user and purpose.
function hashCode(code, userId, purpose) {
  return crypto
    .createHmac('sha256', config.otpSecret)
    .update(`${purpose}:${userId}:${code}`)
    .digest('hex');
}

// timingSafeEqual takes the same time whether the first or last character is wrong,
// so an attacker can't guess the code one digit at a time by measuring response times.
function codeMatches(code, userId, purpose, storedHash) {
  const typed = Buffer.from(hashCode(code, userId, purpose), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return typed.length === stored.length && crypto.timingSafeEqual(typed, stored);
}

module.exports = { CODE_MINUTES, makeCode, hashCode, codeMatches };
