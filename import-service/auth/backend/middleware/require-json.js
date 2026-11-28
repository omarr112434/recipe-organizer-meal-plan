// CSRF: only JSON bodies are accepted. A hidden form on another website can only send
// form/text bodies, and a cross-site JSON request needs CORS approval, which only our own
// site gets. On top of that, the login token travels in the Authorization header (not a
// cookie), so the browser never adds it to a request by itself.
function requireJson(req, res, next) {
  if (!req.is('application/json')) {
    return res.status(415).json({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
    });
  }
  next();
}

module.exports = { requireJson };
