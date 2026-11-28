// Admin rules for managing user accounts. Only reachable through requireRole('admin').
const db = require('../repositories/db');
const adminRepo = require('../repositories/admin-users.repo');
const refreshRepo = require('../repositories/refresh.repo');
const { AppError } = require('../errors');
const { securityEvent } = require('../security-log');

const PAGE_SIZE = 20;
const NOT_FOUND = new AppError(404, 'USER_NOT_FOUND', 'User not found.');

async function listUsers({ q, page }) {
  const { users, total } = await adminRepo.list({ q, page, pageSize: PAGE_SIZE });
  return { users, page, pageSize: PAGE_SIZE, total };
}

async function changeRole(adminId, userId, role, ip) {
  // An admin can't change their OWN role: no accidental self-lockout, and an admin
  // account can't quietly downgrade itself to hide what it did.
  if (adminId === userId) {
    throw new AppError(400, 'CANNOT_CHANGE_SELF', 'You cannot change your own role.');
  }

  const updated = await db.withTransaction(async (client) => {
    const admins = await adminRepo.lockAdmins(client);
    const user = await adminRepo.findForUpdate(client, userId);
    if (!user) throw NOT_FOUND;
    if (user.role === role) return user; // nothing to change

    if (user.role === 'admin' && admins.length <= 1) {
      throw new AppError(409, 'LAST_ADMIN', 'This is the last admin. Make someone else admin first.');
    }
    return adminRepo.setRole(client, userId, role);
  });

  // End the user's sessions so the new role is used from their next login, instead of the old
  // role living on through the refresh cookie. (An access token already issued keeps its old
  // role until it expires: at most 15 minutes.)
  await refreshRepo.revokeAllForUser(userId, 'admin');
  securityEvent('role_changed', { adminId, userId, role, ip });
  return updated;
}

async function deleteUser(adminId, userId, ip) {
  if (adminId === userId) {
    throw new AppError(400, 'CANNOT_DELETE_SELF', 'You cannot delete your own account here.');
  }

  await db.withTransaction(async (client) => {
    const admins = await adminRepo.lockAdmins(client);
    const user = await adminRepo.findForUpdate(client, userId);
    if (!user) throw NOT_FOUND;
    if (user.role === 'admin' && admins.length <= 1) {
      throw new AppError(409, 'LAST_ADMIN', 'This is the last admin and cannot be deleted.');
    }
    await adminRepo.remove(client, userId);
  });

  securityEvent('user_deleted', { adminId, userId, ip });
}

module.exports = { listUsers, changeRole, deleteUser };
