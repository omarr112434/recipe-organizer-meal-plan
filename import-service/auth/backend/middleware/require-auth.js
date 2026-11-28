// Protects routes: checks the access token on every request and puts the user on req.user.
// Same rules as Omar's backend/middleware/auth.js, so one token works the same everywhere:
//   header Authorization: Bearer <token>, HS256 only, claims sub + role + exp.
const jwt = require('jsonwebtoken');
const config = require('../../../src/shared/config');
const { securityEvent } = require('../security-log');

const ROLES = new Set(['user', 'admin']);

function deny(req, res, reason) {
  securityEvent('auth_failed', { reason, method: req.method, path: req.originalUrl.split('?')[0], ip: req.ip });
  res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Log in first (missing, invalid or expired token).' } });
}

function requireAuth(req, res, next) {
  const [scheme, token] = (req.get('authorization') || '').split(' ');
  if (scheme !== 'Bearer' || !token) return deny(req, res, 'missing_token');

  let claims;
  try {
    // TOKEN FORGERY: the signature is checked with our secret, and the algorithm is fixed, so a
    // token with "alg": "none" (no signature) or any other algorithm is refused
    claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch (error) {
    return deny(req, res, error.name === 'TokenExpiredError' ? 'expired_token' : 'invalid_token');
  }

  // a correctly signed token must still carry a user id, a known role and an expiry time
  if (typeof claims.sub !== 'string' || !claims.sub || !ROLES.has(claims.role) || typeof claims.exp !== 'number') {
    return deny(req, res, 'bad_claims');
  }

  req.user = { id: claims.sub, role: claims.role };
  next();
}

// Must come AFTER requireAuth. PRIVILEGE ESCALATION: the role is read from the signed token, never
// from the request body or a header, so a user can't simply say "I am an admin".
function requireRole(role) {
  return (req, res, next) => {
    if (req.user && req.user.role === role) return next();
    securityEvent('forbidden', { userId: req.user ? req.user.id : null, path: req.originalUrl.split('?')[0], ip: req.ip });
    res.status(403).json({ error: { code: 'FORBIDDEN', message: 'You do not have permission to do this.' } });
  };
}

module.exports = { requireAuth, requireRole };
