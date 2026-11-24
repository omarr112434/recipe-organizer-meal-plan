// Admin dictionary endpoints. requireAuth + requireRole('admin') already ran (see routes), so
// req.user is a verified admin. The admin id saved in the audit log comes from the signed
// token, never from the request body (no spoofing who made a change).
// No try/catch needed: Express 5 sends any error thrown here to the safe error handler in src/app.js.
const service = require('../services/admin-ingredients.service');
const schemas = require('../validation/ingredients.schemas');
const { validate } = require('../../../auth/backend/validation/auth.schemas');

// GET /api/admin/ingredients?search=&category=&page=
async function list(req, res) {
  res.status(200).json(await service.list(validate(schemas.adminList, req.query)));
}

// POST /api/admin/ingredients  {name, defaultUnit, category?, aliases?}
async function create(req, res) {
  const body = validate(schemas.createIngredient, req.body);
  res.status(201).json({ ingredient: await service.create(req.user.id, body) });
}

// PATCH /api/admin/ingredients/:id  {name?, defaultUnit?, category?}
async function update(req, res) {
  const { id } = validate(schemas.idParam, req.params);
  const changes = validate(schemas.updateIngredient, req.body);
  res.status(200).json({ ingredient: await service.update(req.user.id, id, changes) });
}

// DELETE /api/admin/ingredients/:id
async function remove(req, res) {
  const { id } = validate(schemas.idParam, req.params);
  await service.remove(req.user.id, id, req.ip);
  res.status(204).end();
}

// POST /api/admin/ingredients/:id/aliases  {alias}
async function addAlias(req, res) {
  const { id } = validate(schemas.idParam, req.params);
  const { alias } = validate(schemas.addAlias, req.body);
  res.status(201).json({ aliases: await service.addAlias(req.user.id, id, alias) });
}

// DELETE /api/admin/ingredients/:id/aliases/:alias
async function removeAlias(req, res) {
  const { id, alias } = validate(schemas.aliasParam, req.params);
  await service.removeAlias(req.user.id, id, alias);
  res.status(204).end();
}

module.exports = { list, create, update, remove, addAlias, removeAlias };
