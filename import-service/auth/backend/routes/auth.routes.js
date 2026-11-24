// URL + method -> controller function. Plus the guards that run BEFORE the controller.
const express = require('express');
const controller = require('../controllers/auth.controller');
const config = require('../../../src/shared/config');
const { requireAuth } = require('../middleware/require-auth');
const { limit, limitPerUser } = require('../rate-limit'); // counters in DynamoDB on Lambda, memory on a PC

// Only JSON bodies are accepted on these routes (415 otherwise, same as the labs).
function requireJson(req, res, next) {
  if (!req.is('application/json')) {
    return res.status(415).json({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
    });
  }
  next();
}

const router = express.Router();

const limits = config.authLimits; // default: 10 / 20 / 10 requests per 15 minutes per IP

router.post('/register', limit('register', limits.register, 15), requireJson, controller.register);
router.post('/verify-email', limit('verify_email', limits.verify, 15), requireJson, controller.verifyEmail);
router.post('/resend-code', limit('resend_code', limits.resend, 15), requireJson, controller.resendCode);

// login (1c): per-IP limits on top of the per-email lock (5 wrong passwords -> 15 min)
router.post('/login', limit('login', limits.login, 15), requireJson, controller.login);
router.post('/login/verify', limit('login_verify', limits.verify, 15), requireJson, controller.verifyLoginCode);
router.post('/login/resend', limit('login_resend', limits.resend, 15), requireJson, controller.resendLoginCode);

// sessions (1d). requireJson here is also a CSRF guard: another website can't send a
// cross-site request with Content-Type: application/json without our CORS permission.
router.post('/refresh', limit('refresh', limits.refresh, 15), requireJson, controller.refresh);
router.post('/logout', requireJson, controller.logout);
router.post('/logout-all', requireJson, requireAuth, controller.logoutAll);

// profile (only your own: the user id is read from the signed token).
// Per-address flood guard, then the limit per user (shared Wi-Fi users don't block each other).
router.get('/me', limit('profile-ip', 3000, 15), requireAuth, limitPerUser('profile', 300, 15), controller.me);

module.exports = router;
