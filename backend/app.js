// Builds the Express app. server.js starts it; the tests start it on a random port.
const express = require('express');
const cors = require('cors');
const config = require('./config');
const requestLogger = require('./middleware/requestLogger');
const { notFound, errorHandler } = require('./middleware/errors');
const { createMealPlanService } = require('./services/mealPlanService');
const { createShoppingListService } = require('./services/shoppingListService');
const { createPantryService } = require('./services/pantryService');
const { createAdminService } = require('./services/adminService');
const mealPlanController = require('./controllers/mealPlans');
const shoppingListController = require('./controllers/shoppingLists');
const pantryController = require('./controllers/pantry');
const adminController = require('./controllers/admin');
const mealPlanRoutes = require('./routes/mealPlans');
const shoppingListRoutes = require('./routes/shoppingLists');
const pantryRoutes = require('./routes/pantry');
const adminRoutes = require('./routes/admin');
const sampleRecipeRoutes = require('./routes/sampleRecipes');
const { createDefaultLibrary } = require('../recipe-library/backend');

function createApp({ store, recipes, recipeLibrary }) {
  const app = express();
  app.disable('x-powered-by');

  // 1. log every request (after it finishes, so we know the status)
  app.use(requestLogger);

  // 2. only our frontend origins may call the API from a browser
  app.use(cors({
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['X-Total-Count', 'X-Page', 'X-Page-Size'] // Recipe Library paging
  }));

  // 3. small JSON bodies only (a plan entry or an item edit is a few hundred bytes)
  app.use(express.json({ limit: '20kb' }));
  // on the Lambda, lambda.js parses the body and reports problems here (same 400/413 answers)
  app.use((req, res, next) => next(req.bodyError ? Object.assign(new Error('Bad request body'), req.bodyError) : undefined));

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/', (req, res) => {
    res.status(200).json({
      name: 'Recipe Organizer API: Meal Plan and Shopping List service',
      endpoints: ['/api/health', '/api/mealplans', '/api/shoppinglists', '/api/pantry', '/api/admin', '/api/recipes', '/api/tags']
    });
  });

  // health check without touching the database
  app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'ok', storage: store.kind, recipes: recipes.kind });
  });

  const mealPlans = createMealPlanService({ store, recipes });
  const shoppingLists = createShoppingListService({ store });
  const pantry = createPantryService({ store });
  const admin = createAdminService({ store });

  // For the Recipe Library: req.app.locals.mealPlans.removeRecipeEverywhere(userId, recipeId)
  // after a recipe is deleted (see docs/integration-notes.md).
  app.locals.mealPlans = mealPlans;

  app.use('/api/mealplans', mealPlanRoutes(mealPlanController(mealPlans)));
  app.use('/api/shoppinglists', shoppingListRoutes(shoppingListController(shoppingLists)));
  app.use('/api/pantry', pantryRoutes(pantryController(pantry)));
  app.use('/api/admin', adminRoutes(adminController(admin)));
  // Recipe Library (recipe-library/, next to backend/): mounted with RECIPE_SOURCE=library, or when the tests pass one in
  const library = recipeLibrary || (recipes.kind === 'library' ? createDefaultLibrary() : null);
  if (library) {
    app.use('/api/recipes', library.recipeRouter);
    app.use('/api/tags', library.tagRouter);
    app.use('/api/shared', library.sharedRouter); // share links: the only route without a login
    app.use('/recipes', library.pagesRouter); // its pages (nginx forwards /recipes/ here)
  } else if (recipes.kind === 'sample') {
    app.use('/api/recipes', sampleRecipeRoutes(recipes));
  }

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
