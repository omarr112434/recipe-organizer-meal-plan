// /api/admin/ingredients: ONLY for admins. Checked HERE in the backend on every request
// (401 without a valid token, 403 for a normal user). Hiding the page in the menu is not security.
const express = require('express');
const controller = require('../controllers/admin-ingredients.controller');
const { requireAuth, requireRole } = require('../../../auth/backend/middleware/require-auth');
const { limit, limitPerUser } = require('../../../auth/backend/rate-limit');
const { requireJson } = require('../../../auth/backend/middleware/require-json'); // CSRF: JSON bodies only

const router = express.Router();

// DoS / brute force: per-address flood guard first, then token, then role, then the limit per admin.
router.use(limit('admin-ingredients-ip', 3000, 15));
router.use(requireAuth, requireRole('admin'));
router.use(limitPerUser('admin-ingredients', 300, 15));

router.get('/', controller.list);
router.post('/', requireJson, controller.create);
router.patch('/:id', requireJson, controller.update);
router.delete('/:id', controller.remove);
router.post('/:id/aliases', requireJson, controller.addAlias);
router.delete('/:id/aliases/:alias', controller.removeAlias);

module.exports = router;
