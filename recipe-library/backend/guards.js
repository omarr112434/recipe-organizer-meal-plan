// Extra guards for the Recipe Library routes (after requireAuth):
//   checkUserId  the user id from the token is used in SQL parameters and S3 file names, so it must
//                be a plain id (no "/", "..", spaces...). Tokens with anything else are refused (401).
//   rateLimit    per user: a flood of requests (scripted attack, stuck page) gets 429 instead of
//                filling the database or using up Neon's connections. Counted in memory per API
//                instance (on Lambda: per container), which is enough to stop one abusive user.
const logger = require('../../backend/logger');

const USER_ID = /^[A-Za-z0-9_.@-]{1,128}$/;

function checkUserId(req, res, next) {
  if (req.user && USER_ID.test(req.user.id) && !req.user.id.includes('..')) return next();
  logger.warn('auth failed', { event: 'auth_failed', reason: 'bad_user_id', path: req.baseUrl });
  res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Log in first (missing, invalid or expired token).' } });
}

// keyOf: who is counted. Logged-in routes count per user; the public share route counts per address.
function rateLimit({ windowMs = 60000, maxReads = 300, maxWrites = 60, maxUsers = 10000, keyOf = (req) => req.user.id } = {}) {
  const hits = new Map(); // "userId|read|write" -> { count, resetAt }

  return function limit(req, res, next) {
    const now = Date.now();
    const kind = req.method === 'GET' ? 'read' : 'write';
    const max = kind === 'read' ? maxReads : maxWrites;
    const who = keyOf(req);
    const key = `${who}|${kind}`;

    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (hits.size >= maxUsers) {
        // keep the map small: drop windows that are over
        for (const [oldKey, old] of hits) if (old.resetAt <= now) hits.delete(oldKey);
        if (hits.size >= maxUsers) hits.delete(hits.keys().next().value);
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      if (entry.count === max + 1) {
        logger.warn('rate limited', { event: 'recipe_rate_limited', who, kind });
      }
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: `Too many requests. Try again in ${retryAfter} seconds.` } });
    }
    next();
  };
}

module.exports = { checkUserId, rateLimit };
