// Reads the request, validates it, calls the service and picks the HTTP status.
// Errors are passed to next(error): the error handler in src/app.js answers them safely.
const authService = require('../services/auth.service');
const loginService = require('../services/login.service');
const sessions = require('../services/session.service');
const schemas = require('../validation/auth.schemas');
const config = require('../../../src/shared/config');

// 202 Accepted: "we got it, check your email" (the account is not usable yet).
async function register(req, res, next) {
  try {
    const body = schemas.validate(schemas.register, req.body);
    const message = await authService.register(body, req.ip);
    res.status(202).json({ message });
  } catch (error) {
    next(error);
  }
}

// Right code -> the account is verified AND the user is logged in (same answer as a login:
// access token in the body, refresh token as an httpOnly cookie).
async function verifyEmail(req, res, next) {
  try {
    const body = schemas.validate(schemas.verifyEmail, req.body);
    const result = await authService.verifyEmail(body, { ip: req.ip, userAgent: req.get('user-agent') });
    sendSession(res, result);
  } catch (error) {
    next(error);
  }
}

async function resendCode(req, res, next) {
  try {
    const body = schemas.validate(schemas.resendCode, req.body);
    const message = await authService.resendCode(body, req.ip);
    res.status(202).json({ message });
  } catch (error) {
    next(error);
  }
}

// ---------------------------------------------------------------------------- login (1c)

// Both auth cookies use the same safe settings:
//   httpOnly        -> page JavaScript can't read them, so an XSS bug can't steal them
//   sameSite strict -> never sent when another website makes the request (CSRF)
//   path /api/auth  -> only sent to the auth routes, not to every page or API
//   secure          -> HTTPS only once deployed
const DEVICE_COOKIE = 'td';  // "trust this device" (2 days)
const REFRESH_COOKIE = 'rt'; // refresh token (7 days)
function cookieOptions(days) {
  const options = { httpOnly: true, sameSite: 'strict', secure: config.cookieSecure, path: '/api/auth' };
  return days ? { ...options, maxAge: days * 24 * 60 * 60 * 1000 } : options;
}

// Sends a successful login / refresh: refresh token as a cookie, access token in the body.
// The body never contains the password hash, the refresh token or the device token.
function sendSession(res, result) {
  res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions(result.refreshDays));
  res.status(200).json({
    accessToken: result.accessToken,
    expiresIn: result.expiresIn,
    user: { email: result.user.email, role: result.user.role }
  });
}

// 200 + token when the browser is trusted, otherwise 202 "code sent" + the short mfaToken.
async function login(req, res, next) {
  try {
    const body = schemas.validate(schemas.login, req.body);
    const result = await loginService.login(body, {
      ip: req.ip, deviceCookie: req.cookies[DEVICE_COOKIE], userAgent: req.get('user-agent')
    });
    if (result.accessToken) return sendSession(res, result);
    res.status(202).json({ mfaRequired: true, mfaToken: result.mfaToken, message: result.message });
  } catch (error) {
    next(error);
  }
}

async function verifyLoginCode(req, res, next) {
  try {
    const body = schemas.validate(schemas.loginVerify, req.body);
    const result = await loginService.verifyLoginCode(body, { ip: req.ip, userAgent: req.get('user-agent') });
    if (result.deviceToken) {
      res.cookie(DEVICE_COOKIE, result.deviceToken, cookieOptions(result.trustDays));
    }
    sendSession(res, result);
  } catch (error) {
    next(error);
  }
}

async function resendLoginCode(req, res, next) {
  try {
    const body = schemas.validate(schemas.loginResend, req.body);
    const message = await loginService.resendLoginCode(body);
    res.status(202).json({ message });
  } catch (error) {
    next(error);
  }
}

// ---------------------------------------------------------------------- sessions (1d)

// New access token from the refresh-token cookie. The cookie is rotated every time.
async function refresh(req, res, next) {
  try {
    const result = await sessions.refresh({
      refreshCookie: req.cookies[REFRESH_COOKIE], userAgent: req.get('user-agent'), ip: req.ip
    });
    sendSession(res, result);
  } catch (error) {
    if (error.status === 401) res.clearCookie(REFRESH_COOKIE, cookieOptions());
    next(error);
  }
}

// 204: logged out on this browser (session cancelled, device no longer trusted, cookies removed).
async function logout(req, res, next) {
  try {
    await sessions.logout({
      refreshCookie: req.cookies[REFRESH_COOKIE], deviceCookie: req.cookies[DEVICE_COOKIE], ip: req.ip
    });
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
    res.clearCookie(DEVICE_COOKIE, cookieOptions());
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

// 204: logged out on EVERY browser. Needs a valid access token (requireAuth runs first).
async function logoutAll(req, res, next) {
  try {
    await sessions.logoutAll(req.user.id, req.ip);
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
    res.clearCookie(DEVICE_COOKIE, cookieOptions());
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

module.exports = {
  register, verifyEmail, resendCode, login, verifyLoginCode, resendLoginCode, refresh, logout, logoutAll
};
