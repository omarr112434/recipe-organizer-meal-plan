// /api/ingredients: any logged-in user (role user or admin). Checked HERE in the backend on
// every request; 401 without a valid token. (Changing the dictionary is admin-only: step 2c.)
const express = require('express');
const controller = require('../controllers/ingredients.controller');
const { requireAuth } = require('../../../auth/backend/middleware/require-auth');
const { limit, limitPerUser } = require('../../../auth/backend/rate-limit');
const config = require('../../../src/shared/config');
const { requireJson } = require('../../../auth/backend/middleware/require-json'); // CSRF: JSON bodies only (see the file)

const router = express.Router();

// DoS / scraping, in two layers (429 + Retry-After):
//  1. a HIGH per-address flood guard, BEFORE the token check (so guessing tokens is limited too);
//     high because a whole university Wi-Fi can share one address
//  2. the real limit PER USER, after login: one user can't use up another user's allowance
router.use(limit('ingredients-ip', config.ingredientsIpLimit, 15));
router.use(requireAuth);
router.use(limitPerUser('ingredients', config.ingredientsLimit, 15));

router.get('/', controller.search);
router.get('/options', controller.options);
router.post('/normalize', requireJson, controller.normalize);

module.exports = router;
