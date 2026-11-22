// Tokens made by the auth service.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../../../src/shared/config');
const { AppError } = require('../errors');

const ACCESS_MINUTES = 15;
const MFA_MINUTES = 10;

// ACCESS TOKEN: exactly the format Omar's middleware/auth.js checks:
// HS256, signed with the shared JWT_SECRET, claims sub (user id), role, exp.
function signAccessToken(user) {
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    subject: user.id,
    expiresIn: `${ACCESS_MINUTES}m`,
    algorithm: 'HS256'
  });
}

// MFA TOKEN: proves "this browser already typed the right password" between the two
// login steps. It is signed with a DIFFERENT secret (OTP_SECRET) and has no role,
// so it can never be used as an access token on any route.
function signMfaToken(userId) {
  return jwt.sign({ purpose: 'login-mfa' }, config.otpSecret, {
    subject: userId,
    expiresIn: `${MFA_MINUTES}m`,
    algorithm: 'HS256'
  });
}

function readMfaToken(token) {
  try {
    const claims = jwt.verify(token, config.otpSecret, { algorithms: ['HS256'] });
    if (claims.purpose !== 'login-mfa' || typeof claims.sub !== 'string') throw new Error('bad claims');
    return claims.sub;
  } catch {
    throw new AppError(401, 'LOGIN_EXPIRED', 'Your login step expired. Please log in again.');
  }
}

// Random value for cookies (trusted device, refresh token). 32 bytes = impossible to guess.
function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// What we store in the database instead of the cookie value.
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

module.exports = { ACCESS_MINUTES, signAccessToken, signMfaToken, readMfaToken, randomToken, sha256 };
