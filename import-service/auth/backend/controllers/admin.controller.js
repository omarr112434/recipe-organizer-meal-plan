// Admin "manage users" endpoints. requireAuth + requireRole('admin') already ran (see routes),
// so req.user is a verified admin here. Who is admin comes from the signed token, never the request.
// No try/catch needed: Express 5 sends any error thrown here to the safe error handler in src/app.js.
const adminService = require('../services/admin.service');
const schemas = require('../validation/auth.schemas');

async function list(req, res) {
  const query = schemas.validate(schemas.adminList, req.query);
  res.status(200).json(await adminService.listUsers(query));
}

async function changeRole(req, res) {
  const { id } = schemas.validate(schemas.userIdParam, req.params);
  const { role } = schemas.validate(schemas.roleChange, req.body);
  res.status(200).json({ user: await adminService.changeRole(req.user.id, id, role, req.ip) });
}

async function remove(req, res) {
  const { id } = schemas.validate(schemas.userIdParam, req.params);
  await adminService.deleteUser(req.user.id, id, req.ip);
  res.status(204).end();
}

module.exports = { list, changeRole, remove };
