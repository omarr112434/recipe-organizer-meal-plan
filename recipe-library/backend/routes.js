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

module.exports = { recipeRoutes, tagRoutes };
