const express = require('express');
const { requireAuth } = require('../middleware/auth');
const requireJson = require('../middleware/requireJson');

// Mounted at /api/recipes. Every route needs a valid login token (401 otherwise).
function recipeRoutes(controller) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', controller.list); //                       F3 list and search
  router.post('/', requireJson, controller.create); //        F1 create
  router.get('/:id', controller.get); //                      F4 open (and scale with ?servings=)
  router.patch('/:id', requireJson, controller.update); //    F2 edit
  router.delete('/:id', controller.remove); //                F5 delete (+ clean the meal plans)
  router.post('/:id/image', requireJson, controller.imageUpload); // F6 photo upload link

  return router;
}

// Mounted at /api/tags (F7).
function tagRoutes(controller) {
  const router = express.Router();
  router.use(requireAuth);

  router.get('/', controller.list);
  router.post('/', requireJson, controller.create);
  router.patch('/:id', requireJson, controller.rename);
  router.delete('/:id', controller.remove);

  return router;
}

module.exports = { recipeRoutes, tagRoutes };
