// Recipe Library service (Ahmed Shakib). Everything of this service is in this folder:
//
//   rules.js             business rules as small pure functions (limits, ingredients, scaling, photos)
//   recipeService.js     F1-F6: create, edit, list/search, open + scale, delete (+ meal plans), photos
//   tagService.js        F7: tags
//   controllers.js       HTTP -> service calls (user id from the token only)
//   routes.js            /api/recipes and /api/tags, all behind requireAuth
//   imageService.js      private S3 bucket, presigned upload/view links
//   repository/          postgres.js (Neon) and memory.js (tests / no database)
//   db/                  SQL for Neon: neon-setup.sql (user + rights), 001_recipes.sql (tables)
//
// app.js mounts it; services/recipeService.js gives Omar's planner the two functions it needs.
const recipesConfig = require('./config');
const { createRecipeService } = require('./recipeService');
const { createTagService } = require('./tagService');
const { recipeController, tagController } = require('./controllers');
const { recipeRoutes, tagRoutes } = require('./routes');

let current = null; // the library the running app uses (read by services/recipeService.js)

function createRecipeLibrary({ repo, images }) {
  const recipes = createRecipeService({ repo, images });
  const tags = createTagService({ repo });
  const library = {
    kind: repo.kind,
    repo,
    recipes,
    tags,
    recipeRouter: recipeRoutes(recipeController(recipes)),
    tagRouter: tagRoutes(tagController(tags))
  };
  current = library;
  return library;
}

// The real setup: Neon (RECIPES_DATABASE_URL) + S3 bucket for photos.
function createDefaultLibrary() {
  if (current) return current;
  const repo = require('./repository/postgres').create({ databaseUrl: recipesConfig.databaseUrl });
  const images = require('./imageService').create({
    bucket: recipesConfig.imagesBucket,
    aws: recipesConfig.aws,
    uploadLinkSeconds: recipesConfig.uploadLinkSeconds,
    viewLinkSeconds: recipesConfig.viewLinkSeconds
  });
  return createRecipeLibrary({ repo, images });
}

function currentLibrary() {
  return current || createDefaultLibrary();
}

module.exports = { createRecipeLibrary, createDefaultLibrary, currentLibrary };
