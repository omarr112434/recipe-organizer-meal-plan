// HTTP layer of the import flow. requireAuth already ran, so req.user is the logged-in user.
// The user id ALWAYS comes from the signed token, never from the request.
// No try/catch needed: Express 5 sends any error thrown here to the safe error handler in src/app.js.
const service = require('../services/import.service');
const schemas = require('../validation/import.schemas');
const { validate } = require('../../../auth/backend/validation/auth.schemas');

// POST /api/import  {url}  -> 201 a draft to review, or 202 Accepted when the job went to the queue
// (the draft says status "reading"; the page asks GET /drafts/:id until it is ready)
async function preview(req, res) {
  const { url } = validate(schemas.preview, req.body);
  const draft = await service.preview(req.user.id, url, req.ip);
  res.status(draft.status === 'reading' ? 202 : 201).json({ draft });
}

// GET /api/import/drafts/:id
async function get(req, res) {
  const { id } = validate(schemas.draftId, req.params);
  res.status(200).json({ draft: await service.get(req.user.id, id) });
}

// PATCH /api/import/drafts/:id  {title?, servings?, notes?, steps?, ingredients?}
async function update(req, res) {
  const { id } = validate(schemas.draftId, req.params);
  const changes = validate(schemas.update, req.body);
  res.status(200).json({ draft: await service.update(req.user.id, id, changes) });
}

// POST /api/import/drafts/:id/confirm  -> 201 saved in the Recipe Library
async function confirm(req, res) {
  const { id } = validate(schemas.draftId, req.params);
  // the user's own token (already checked by requireAuth) is passed on to the Recipe Library
  const token = req.get('authorization').split(' ')[1];
  res.status(201).json(await service.confirm(req.user.id, id, token));
}

// DELETE /api/import/drafts/:id  -> 204
async function discard(req, res) {
  const { id } = validate(schemas.draftId, req.params);
  await service.discard(req.user.id, id);
  res.status(204).end();
}

module.exports = { preview, get, update, confirm, discard };
