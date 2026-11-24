// HTTP layer only: check the input, call the service, send the answer.
// No try/catch needed: Express 5 sends any error thrown here to the error handler in src/app.js,
// which never shows stack traces or database messages.
const service = require('../services/normalize.service');
const schemas = require('../validation/ingredients.schemas');
const { validate } = require('../../../auth/backend/validation/auth.schemas');

// POST /api/ingredients/normalize  {"lines": ["2 cups chopped onions", ...]}
async function normalize(req, res) {
  const { lines } = validate(schemas.normalize, req.body);
  res.status(200).json({ ingredients: await service.normalize(lines, req.user.id) });
}

// GET /api/ingredients?search=oni
async function search(req, res) {
  const { search: text } = validate(schemas.search, req.query);
  res.status(200).json({ ingredients: await service.search(text) });
}

// GET /api/ingredients/options  -> { units, categories } for the pages' drop-down lists
async function options(req, res) {
  const { units } = await service.options();
  res.status(200).json({ units, categories: schemas.CATEGORIES });
}

module.exports = { normalize, search, options };
