// /api/admin/users: ONLY for admins. The check happens HERE in the backend on every request
// (401 without a valid token, 403 for a normal user). Hiding the page in the menu is not security.
const express = require('express');
const controller = require('../controllers/admin.controller');
const { requireAuth, requireRole } = require('../middleware/require-auth');
const { limit, limitPerUser } = require('../rate-limit');
const { requireJson } = require('../middleware/require-json'); // CSRF: JSON bodies only

const router = express.Router();

// DoS / brute force: per-address flood guard, then token, then role (403 for non-admins),
// then the limit per admin
router.use(limit('admin-ip', 3000, 15));
router.use(requireAuth, requireRole('admin'));
router.use(limitPerUser('admin', 300, 15));

router.get('/', controller.list);
router.patch('/:id/role', requireJson, controller.changeRole);
router.delete('/:id', controller.remove);

module.exports = router;
