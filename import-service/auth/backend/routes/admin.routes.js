// /api/admin/users: ONLY for admins. The check happens HERE in the backend on every request
// (401 without a valid token, 403 for a normal user). Hiding the page in the menu is not security.
const express = require('express');
const controller = require('../controllers/admin.controller');
const { requireAuth, requireRole } = require('../middleware/require-auth');
const { limit } = require('../rate-limit');

function requireJson(req, res, next) {
  if (!req.is('application/json')) {
    return res.status(415).json({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }
    });
  }
  next();
}

const router = express.Router();

router.use(limit('admin', 300, 15));
router.use(requireAuth, requireRole('admin'));

router.get('/', controller.list);
router.patch('/:id/role', requireJson, controller.changeRole);
router.delete('/:id', controller.remove);

module.exports = router;
