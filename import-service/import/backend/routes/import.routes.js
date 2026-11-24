// /api/import: any logged-in user (role user or admin). 401 without a valid token.
// Each user only ever sees their OWN drafts (the draft key includes the user id from the token).
const express = require('express');
const controller = require('../controllers/import.controller');
const { requireAuth } = require('../../../auth/backend/middleware/require-auth');
const { limit, limitPerUser } = require('../../../auth/backend/rate-limit');
const { requireJson } = require('../../../ingredients/backend/middleware/require-json'); // CSRF: JSON bodies only

const router = express.Router();

// DoS: a high per-address flood guard first, then the real limit PER USER after login
// (the paid Spoonacular calls have their own, stricter budget: 5 per user per hour)
router.use(limit('import-ip', 1200, 15));
router.use(requireAuth);
router.use(limitPerUser('import', 120, 15));

router.post('/', requireJson, controller.preview);
router.get('/drafts/:id', controller.get);
router.patch('/drafts/:id', requireJson, controller.update);
router.post('/drafts/:id/confirm', controller.confirm);
router.delete('/drafts/:id', controller.discard);

module.exports = router;
