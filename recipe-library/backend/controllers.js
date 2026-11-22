// Turns HTTP requests into service calls. The user is ALWAYS req.user.id (from the login token),
// never an id the browser sends.
function recipeController(service, shares) {
  return {
    async list(req, res) {
      const result = await service.listRecipes(req.user.id, req.query);
      // The body stays a plain list (the planner page reads it like that); paging goes in headers.
      res.set('X-Total-Count', String(result.total));
      res.set('X-Page', String(result.page));
      res.set('X-Page-Size', String(result.pageSize));
      res.status(200).json(result.items);
    },

    async get(req, res) {
      res.status(200).json(await service.getRecipe(req.user.id, req.params.id, req.query));
    },

    async create(req, res) {
      const recipe = await service.createRecipe(req.user.id, req.body);
      res.status(201).location(`/api/recipes/${recipe.id}`).json(recipe);
    },

    async update(req, res) {
      res.status(200).json(await service.updateRecipe(req.user.id, req.params.id, req.body));
    },

    async remove(req, res) {
      res.status(200).json(await service.deleteRecipe(req.user.id, req.params.id, req.app.locals.mealPlans));
    },

    async imageUpload(req, res) {
      res.status(201).json(await service.createImageUpload(req.user.id, req.params.id, req.body));
    },

    // share links of one recipe (owner only)
    async createShare(req, res) {
      res.status(201).json(await shares.createShare(req.user.id, req.params.id, req.body));
    },

    async listShares(req, res) {
      res.status(200).json(await shares.listShares(req.user.id, req.params.id));
    },

    async revokeShare(req, res) {
      await shares.revokeShare(req.user.id, req.params.id, req.params.shareId);
      res.status(204).end();
    }
  };
}

// The public side of a share link: no login, the code in the body.
function sharedController(shares) {
  return {
    async open(req, res) {
      res.set('Referrer-Policy', 'no-referrer');
      res.status(200).json(await shares.openShared(req.body));
    }
  };
}

function tagController(service) {
  return {
    async list(req, res) {
      res.status(200).json(await service.listTags(req.user.id));
    },

    async create(req, res) {
      res.status(201).json(await service.createTag(req.user.id, req.body));
    },

    async rename(req, res) {
      res.status(200).json(await service.renameTag(req.user.id, req.params.id, req.body));
    },

    async remove(req, res) {
      await service.deleteTag(req.user.id, req.params.id);
      res.status(204).end();
    }
  };
}

module.exports = { recipeController, tagController, sharedController };
