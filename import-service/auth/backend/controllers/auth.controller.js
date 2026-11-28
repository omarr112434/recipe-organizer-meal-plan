// Reads the request, validates it, calls the service and picks the HTTP status.
// No try/catch needed: Express 5 sends any error thrown here to the error handler in src/app.js,
// which answers it safely (no stack traces or database details).
const authService = require('../services/auth.service');
const loginService = require('../services/login.service');
const sessions = require('../services/session.service');
const schemas = require('../validation/auth.schemas');
const config = require('../../../src/shared/config');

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

function clearCookies(res) {
  res.clearCookie(REFRESH_COOKIE, cookieOptions());
  res.clearCookie(DEVICE_COOKIE, cookieOptions());
}

// Who is asking (for logs, rate limits and the "trusted device" list)
const client = (req) => ({ ip: req.ip, userAgent: req.get('user-agent') });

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

// ---------------------------------------------------------------------------- sign-up (1b)

// 202 Accepted: "we got it, check your email" (the account is not usable yet).
async function register(req, res) {
  const body = schemas.validate(schemas.register, req.body);
  res.status(202).json({ message: await authService.register(body, req.ip) });
}

// Right code -> the account is verified AND the user is logged in.
async function verifyEmail(req, res) {
  const body = schemas.validate(schemas.verifyEmail, req.body);
  sendSession(res, await authService.verifyEmail(body, client(req)));
}

async function resendCode(req, res) {
  const body = schemas.validate(schemas.resendCode, req.body);
  res.status(202).json({ message: await authService.resendCode(body, req.ip) });
}

// ---------------------------------------------------------------------------- login (1c)

// 200 + token when the browser is trusted, otherwise 202 "code sent" + the short mfaToken.
async function login(req, res) {
  const body = schemas.validate(schemas.login, req.body);
  const result = await loginService.login(body, { ...client(req), deviceCookie: req.cookies[DEVICE_COOKIE] });
  if (result.accessToken) return sendSession(res, result);
  res.status(202).json({ mfaRequired: true, mfaToken: result.mfaToken, message: result.message });
}

async function verifyLoginCode(req, res) {
  const body = schemas.validate(schemas.loginVerify, req.body);
  const result = await loginService.verifyLoginCode(body, client(req));
  if (result.deviceToken) res.cookie(DEVICE_COOKIE, result.deviceToken, cookieOptions(result.trustDays));
  sendSession(res, result);
}

async function resendLoginCode(req, res) {
  const body = schemas.validate(schemas.loginResend, req.body);
  res.status(202).json({ message: await loginService.resendLoginCode(body) });
}

// ---------------------------------------------------------------------- sessions (1d)

// New access token from the refresh-token cookie. The cookie is rotated every time.
// A dead session also removes the cookie, so the browser stops sending it.
async function refresh(req, res) {
  try {
    sendSession(res, await sessions.refresh({ ...client(req), refreshCookie: req.cookies[REFRESH_COOKIE] }));
  } catch (error) {
    if (error.status === 401) res.clearCookie(REFRESH_COOKIE, cookieOptions());
    throw error;
  }
}

// 204: logged out on this browser (session cancelled, device no longer trusted, cookies removed).
async function logout(req, res) {
  await sessions.logout({ refreshCookie: req.cookies[REFRESH_COOKIE], deviceCookie: req.cookies[DEVICE_COOKIE], ip: req.ip });
  clearCookies(res);
  res.status(204).end();
}

// 204: logged out on EVERY browser. Needs a valid access token (requireAuth runs first).
async function logoutAll(req, res) {
  await sessions.logoutAll(req.user.id, req.ip);
  clearCookies(res);
  res.status(204).end();
}

// 200: the logged-in user's own name, email and role (profile page and the menu circle).
async function me(req, res) {
  res.status(200).json({ user: await authService.profile(req.user.id) });
}

module.exports = {
  register, verifyEmail, resendCode, login, verifyLoginCode, resendLoginCode, refresh, logout, logoutAll, me
};
