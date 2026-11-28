// Sessions = refresh tokens. The access token lives 15 min; the refresh token (an httpOnly
// cookie, 7 days) quietly gets a new access token. Every refresh gives a NEW refresh token
// and cancels the old one ("rotation"). If an old one is ever used again, it was copied:
// the whole session is cancelled ("reuse detection").
const crypto = require('crypto');
const db = require('../repositories/db');
const usersRepo = require('../repositories/users.repo');
const refreshRepo = require('../repositories/refresh.repo');
const devicesRepo = require('../repositories/devices.repo');
const tokens = require('./tokens');
const { AppError } = require('../errors');
const { securityEvent } = require('../security-log');

const REFRESH_DAYS = 7;
const NO_SESSION = new AppError(401, 'SESSION_EXPIRED', 'Your session has ended. Please log in again.');

// Starts a new session after a successful login. familyId groups this login's tokens.
async function startSession(userId, userAgent) {
  const refreshToken = tokens.randomToken(); // goes to the browser, never stored as-is
  await refreshRepo.create({
    userId,
    familyId: crypto.randomUUID(),
    tokenHash: tokens.sha256(refreshToken),
    userAgent,
    days: REFRESH_DAYS
  });
  return { refreshToken, refreshDays: REFRESH_DAYS };
}

// What every successful login returns: a short access token + a new session (refresh token).
// Used by both login and "verify email" (a verified email logs the user in straight away).
async function logIn(user, userAgent) {
  const session = await startSession(user.id, userAgent);
  return { accessToken: tokens.signAccessToken(user), expiresIn: tokens.ACCESS_MINUTES * 60, user, ...session };
}

async function refresh({ refreshCookie, userAgent, ip }) {
  if (!refreshCookie) throw NO_SESSION;
  const row = await refreshRepo.findByHash(tokens.sha256(refreshCookie));
  if (!row || row.expired) throw NO_SESSION;

  if (row.revoked_reason) {
    // An already-rotated token came back. If it is not the "two tabs at once" case,
    // someone copied it: cancel the whole session so the copy AND the real one stop working.
    if (row.revoked_reason === 'rotated' && !row.revoked_just_now) {
      await refreshRepo.revokeFamily(row.family_id, 'reuse_detected');
      securityEvent('refresh_reuse_detected', { userId: row.user_id, ip });
    }
    throw NO_SESSION;
  }

  // Read the user again: a role change or a deleted account takes effect right here.
  const user = await usersRepo.findById(row.user_id);
  if (!user) throw NO_SESSION;

  const refreshToken = tokens.randomToken();
  await db.withTransaction(async (client) => {
    const newId = await refreshRepo.create({
      userId: user.id,
      familyId: row.family_id,
      tokenHash: tokens.sha256(refreshToken),
      userAgent,
      days: REFRESH_DAYS
    }, client);
    // only one request may rotate this token; the loser's new token is rolled back
    if (!await refreshRepo.markRotated(client, row.id, newId)) throw NO_SESSION;
  });

  return {
    accessToken: tokens.signAccessToken(user),
    expiresIn: tokens.ACCESS_MINUTES * 60,
    user: { email: user.email, role: user.role },
    refreshToken,
    refreshDays: REFRESH_DAYS
  };
}

// Logout on this browser: cancel this session and stop trusting this device.
// Always succeeds (logging out twice is fine).
async function logout({ refreshCookie, deviceCookie, ip }) {
  if (refreshCookie) {
    const row = await refreshRepo.findByHash(tokens.sha256(refreshCookie));
    if (row) {
      await refreshRepo.revokeFamily(row.family_id, 'logout');
      securityEvent('logout', { userId: row.user_id, ip });
    }
  }
  if (deviceCookie) await devicesRepo.revokeByHash(tokens.sha256(deviceCookie));
}

// Logout everywhere: every session and every trusted device of this user.
async function logoutAll(userId, ip) {
  await refreshRepo.revokeAllForUser(userId, 'logout_all');
  await devicesRepo.revokeAllForUser(userId);
  securityEvent('logout_all', { userId, ip });
}

module.exports = { startSession, logIn, refresh, logout, logoutAll, REFRESH_DAYS };
