// Builds the Express app (no listen), so the same app runs locally (server.js) and on Lambda.
const path = require('path');
const net = require('net');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const config = require('./shared/config');
const log = require('./shared/log');
const { AppError } = require('../auth/backend/errors');
const authRoutes = require('../auth/backend/routes/auth.routes');
const adminRoutes = require('../auth/backend/routes/admin.routes');
const ingredientRoutes = require('../ingredients/backend/routes/ingredients.routes');
const adminIngredientRoutes = require('../ingredients/backend/routes/admin-ingredients.routes');
const importRoutes = require('../import/backend/routes/import.routes');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false); // answers are never cached (Cache-Control: no-store), so no ETag needed

  // req.ip is used for rate limits and logs. Behind our proxy chain (browser -> nginx -> API Gateway
  // -> Lambda) the real address is in X-Forwarded-For. We only trust its LAST entry: that is the
  // one written by OUR proxy (nginx overwrites whatever the browser sent; on real AWS, API Gateway
  // appends the true address). Anything the browser adds in front is ignored, so the IP can't be
  // faked to dodge rate limits. Without a proxy (your PC) the header is ignored completely.
  app.use((req, res, next) => {
    if (config.trustProxy) {
      const hops = (req.get('x-forwarded-for') || '').split(',').map((part) => part.trim()).filter(Boolean);
      const last = hops[hops.length - 1];
      if (last && net.isIP(last)) Object.defineProperty(req, 'ip', { value: last, configurable: true });
    }
    next();
  });

  // Security headers. JSON answers only need a short set: don't guess the content type, never
  // run anything from it, never show it in a frame, send no referrer. The full set (helmet)
  // is only for the web pages under /auth/, where it actually protects the browser.
  app.use('/api', (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer'
    });
    next();
  });
  // "upgrade-insecure-requests" makes the browser load CSS/images over https. Locally everything
  // is plain http, so it is only switched on when the app runs on https (COOKIE_SECURE=true).
  // Clickjacking: our pages may never be shown inside a frame, not even by our own site
  // (DENY / frame-ancestors 'none', the same rule the website's nginx sends).
  app.use(['/auth', '/ingredients'], helmet({
    frameguard: { action: 'deny' },
    contentSecurityPolicy: {
      directives: { upgradeInsecureRequests: config.cookieSecure ? [] : null, frameAncestors: ["'none'"] }
    }
  }));
  // The import page also shows the recipe photo, so it may load pictures from Spoonacular's
  // picture server, and ONLY from there (every other outside image is still blocked).
  app.use('/import', helmet({
    frameguard: { action: 'deny' },
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: config.cookieSecure ? [] : null,
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:', 'https://img.spoonacular.com']
      }
    }
  }));

  // only our frontend may call this API from a browser; credentials = the refresh-token cookie (1d)
  app.use(cors({
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['X-Served-By'] // the S3 website may read which copy answered (the badge)
  }));

  // DoS: small request bodies only. A full recipe draft (30 steps x 500 chars + 40 ingredients)
  // needs more room, so ONLY the import routes get 64 kb; everything else stays at 20 kb.
  app.use('/api/import', express.json({ limit: '64kb' }));
  app.use(express.json({ limit: '20kb' }));
  app.use(cookieParser()); // reads the httpOnly cookies (trusted device, refresh token)
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/import-service/health', (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/admin/users', adminRoutes);
  app.use('/api/ingredients', ingredientRoutes);
  app.use('/api/admin/ingredients', adminIngredientRoutes);
  app.use('/api/import', importRoutes);

  // The auth pages live under /auth/ (login.html, register.html, admin-users.html...).
  // On the full app, Omar's website (nginx, port 8080) forwards /auth/ and /api/auth/ here,
  // so pages, API and cookies all share ONE address.
  app.use('/auth', express.static(path.join(__dirname, '..', 'auth', 'frontend'), { index: false }));
  // import page (/import/import.html) and admin dictionary page (/ingredients/admin-ingredients.html)
  app.use('/import', express.static(path.join(__dirname, '..', 'import', 'frontend'), { index: false }));
  app.use('/ingredients', express.static(path.join(__dirname, '..', 'ingredients', 'frontend'), { index: false }));

  // unknown route: same JSON error shape as the rest of the API
  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });

  // Last stop for every error. Known (AppError) -> its own status and message.
  // Anything else -> a generic 500. Stack traces and database messages never reach the user.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is not valid JSON.' } });
    }
    log.error({ msg: 'unhandled error', name: err.name, code: err.code, path: req.path });
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again later.' } });
  });

  return app;
}

module.exports = { createApp };
