// Recipe Library service (Ahmed Shakib). The whole service is in recipe-library/ (next to backend/):
//
//   backend/   the API code (this folder); packages.js loads the API's installed packages
//     rules.js             business rules as small pure functions (limits, ingredients, scaling, photos)
//     recipeService.js     F1-F6: create, edit, list/search, open + scale, delete (+ meal plans), photos
//     tagService.js        F7: tags
//     shareService.js      share links that expire (read-only, no login for the friend)
//     controllers.js       HTTP -> service calls (user id from the token only)
//     routes.js            /api/recipes and /api/tags, all behind requireAuth
//     guards.js            user id format check and per-user rate limit (429)
//     imageService.js      private S3 bucket, presigned upload/view links
//     photoMetadata.js     removes hidden GPS location / camera / owner data from photos
//     notesCrypto.js       private notes encrypted with AWS KMS (envelope encryption)
//     secrets.js           on Lambda: the Neon URL from Secrets Manager
//     repository/          postgres.js (Neon) and memory.js (tests / no database)
//   db/        SQL for Neon: neon-setup.sql (user + rights), 001_recipes.sql (tables, RLS)
//   frontend/  the pages: recipes.html, recipe-form.html, recipe.html (served at /recipes/)
//   tests/     npm test (run in backend/)
//
// app.js mounts it; services/recipeService.js gives Omar's planner the two functions it needs.
const need = require('./packages'); // the API's installed packages (backend/node_modules)
const path = require('node:path');
const express = need('express');
const recipesConfig = require('./config');
const logger = require('../../backend/logger');
const { createRecipeService } = require('./recipeService');
const { createTagService } = require('./tagService');
const { createShareService } = require('./shareService');
const { createNotesCrypto, createKms } = require('./notesCrypto');
const { recipeController, tagController, sharedController } = require('./controllers');
const { recipeRoutes, tagRoutes, sharedRoutes } = require('./routes');

let current = null; // the library the running app uses (read by services/recipeService.js)

// notes: the encryption of private notes. Required: there is no plain-text fallback.
function createRecipeLibrary({ repo, images, notes, limits, publicLimits }) {
  if (!notes) throw new Error('createRecipeLibrary needs the notes encryption (notesCrypto.js)');
  const recipes = createRecipeService({ repo, images, notes });
  const tags = createTagService({ repo });
  const shares = createShareService({ repo, images, notes });
  const library = {
    kind: repo.kind,
    repo,
    recipes,
    tags,
    shares,
    // each router counts on its own, so a burst of tag edits does not block reading recipes
    recipeRouter: recipeRoutes(recipeController(recipes, shares), limits),
    tagRouter: tagRoutes(tagController(tags), limits),
    // /api/shared: opening a share link (no login, rate limited per address)
    sharedRouter: sharedRoutes(sharedController(shares), publicLimits),
    // the pages (../frontend), served at /recipes/ (nginx forwards /recipes/ to the API, like /auth/)
    pagesRouter: express.static(path.join(__dirname, '..', 'frontend'), {
      dotfiles: 'deny',
      index: false,
      redirect: false,
      fallthrough: true
    })
  };
  current = library;
  return library;
}

// The real setup: Neon (RECIPES_DATABASE_URL) + S3 bucket for photos + KMS key for the notes.
// Without a Neon address (for example a fresh clone without the private .env) the recipes are kept in
// memory, so the app still starts and works; they are lost on restart (same idea as DATA_STORE=memory).
function createDefaultLibrary() {
  if (current) return current;
  let repo;
  if (recipesConfig.databaseUrl) {
    repo = require('./repository/postgres').create({ databaseUrl: recipesConfig.databaseUrl });
  } else {
    logger.warn('Recipe Library: RECIPES_DATABASE_URL is not set, so recipes are kept in memory and lost on restart. '
      + 'Get the Neon settings privately from Ahmed Shakib (see recipe-library/README.md).', { event: 'recipes_memory_store' });
    repo = require('./repository/memory').create();
  }
  const images = require('./imageService').create({
    bucket: recipesConfig.imagesBucket,
    aws: recipesConfig.aws,
    publicEndpoint: recipesConfig.imagesPublicEndpoint,
    uploadLinkSeconds: recipesConfig.uploadLinkSeconds,
    viewLinkSeconds: recipesConfig.viewLinkSeconds
  });
  const notes = createNotesCrypto({ kms: createKms({ aws: recipesConfig.aws, keyId: recipesConfig.notesKeyId, need }) });
  return createRecipeLibrary({ repo, images, notes });
}

function currentLibrary() {
  return current || createDefaultLibrary();
}

module.exports = { createRecipeLibrary, createDefaultLibrary, currentLibrary };
