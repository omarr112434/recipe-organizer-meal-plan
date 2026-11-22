const need = require('./packages'); // the API's installed packages (backend/node_modules)
const express = need('express');
const { requireAuth } = require('../../backend/middleware/auth');
const requireJson = require('../../backend/middleware/requireJson');
const { checkUserId, rateLimit } = require('./guards');

// Every route: valid login token (401) -> plain user id (401) -> per-user rate limit (429).
function guarded(limits) {
  const router = express.Router();
  router.use(requireAuth, checkUserId, rateLimit(limits));
  return router;
}

// Mounted at /api/recipes.
function recipeRoutes(controller, limits) {
  const router = guarded(limits);

  router.get('/', controller.list); //                       F3 list and search
  router.post('/', requireJson, controller.create); //        F1 create
  router.get('/:id', controller.get); //                      F4 open (and scale with ?servings=)
  router.patch('/:id', requireJson, controller.update); //    F2 edit
  router.delete('/:id', controller.remove); //                F5 delete (+ clean the meal plans)
  router.post('/:id/image', requireJson, controller.imageUpload); // F6 photo upload link
  router.get('/:id/shares', controller.listShares); //                    share links (owner only)
  router.post('/:id/shares', requireJson, controller.createShare);
  router.delete('/:id/shares/:shareId', controller.revokeShare);

  return router;
}

// Mounted at /api/tags (F7).
function tagRoutes(controller, limits) {
  const router = guarded(limits);

  router.get('/', controller.list);
  router.post('/', requireJson, controller.create);
  router.patch('/:id', requireJson, controller.rename);
  router.delete('/:id', controller.remove);

  return router;
}

// Mounted at /api/shared: the ONLY route of this service without a login (share links).
// POST, not GET: the code goes in the body, so it never appears in an address, a log or a Referer.
// Rate limit per network address, so nobody can try codes quickly (429).
function sharedRoutes(controller, publicLimits = {}) {
  const router = express.Router();
  router.use(rateLimit({ maxReads: 60, maxWrites: 30, ...publicLimits, keyOf: (req) => `ip:${req.ip || 'unknown'}` }));
  router.post('/open', requireJson, controller.open);
  return router;
}

module.exports = { recipeRoutes, tagRoutes, sharedRoutes };
