// Admin "manage users" endpoints. requireAuth + requireRole('admin') already ran (see routes),
// so req.user is a verified admin here. Who is admin comes from the signed token, never the request.
const adminService = require('../services/admin.service');
const schemas = require('../validation/auth.schemas');

async function list(req, res, next) {
  try {
    const query = schemas.validate(schemas.adminList, req.query);
    res.status(200).json(await adminService.listUsers(query));
  } catch (error) {
    next(error);
  }
}

async function changeRole(req, res, next) {
  try {
    const { id } = schemas.validate(schemas.userIdParam, req.params);
    const { role } = schemas.validate(schemas.roleChange, req.body);
    const user = await adminService.changeRole(req.user.id, id, role, req.ip);
    res.status(200).json({ user });
  } catch (error) {
    next(error);
  }
}

async function remove(req, res, next) {
  try {
    const { id } = schemas.validate(schemas.userIdParam, req.params);
    await adminService.deleteUser(req.user.id, id, req.ip);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
}

module.exports = { list, changeRole, remove };
