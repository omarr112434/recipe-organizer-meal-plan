// Business rules for the admin dictionary (admins only: checked in the routes).
//  - the id is made by the SERVER from the name and never changes (other services store it)
//  - one text = one ingredient: a new name/alias can't already be any name or alias
//  - at most 20 aliases per ingredient (stops one ingredient swallowing the whole dictionary)
//  - locked ingredients (used by the Meal Plan sample recipes) can't be deleted
//  - every change is written to the audit log in the SAME transaction
const db = require('../repositories/db');
const repo = require('../repositories/admin-ingredients.repo');
const dictionary = require('./dictionary');
const { AppError } = require('../../../auth/backend/errors');
const { securityEvent } = require('../../../auth/backend/security-log');

const MAX_ALIASES = 20;
const PAGE_SIZE = 25;

const notFound = () => new AppError(404, 'NOT_FOUND', 'Ingredient not found.');
const taken = (text) => new AppError(409, 'CONFLICT', `"${text}" is already used by an ingredient.`);

// "Pita bread" -> "ing-pita-bread". The client never chooses the id (no id tampering / overwriting).
function makeId(name) {
  return `ing-${name.toLowerCase().replace(/'/g, '').replace(/[^a-z]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 64);
}

async function list({ search, category, page }) {
  const { total, items } = await repo.list({ search, category, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
  return { ingredients: items, page, pageSize: PAGE_SIZE, total };
}

async function create(adminId, { name, defaultUnit, category, aliases }) {
  const item = await db.withTransaction(async (client) => {
    if (!(await repo.unitExists(client, defaultUnit))) throw new AppError(400, 'VALIDATION_ERROR', 'Unknown unit.');
    if (await repo.textTaken(client, name)) throw taken(name);
    const id = makeId(name);
    if (await repo.idExists(client, id)) throw taken(name);
    for (const alias of aliases) {
      if (alias === name.toLowerCase() || (await repo.textTaken(client, alias))) throw taken(alias);
    }

    const created = await repo.insert(client, { id, name, defaultUnit, category });
    for (const alias of aliases) await repo.addAlias(client, id, alias);
    await repo.audit(client, { adminId, action: 'create', ingredientId: id, detail: name });
    return { ...created, aliases: [...aliases].sort() };
  });
  dictionary.clear(); // this copy sees the change at once, the other 2 copies within 5 minutes
  return item;
}

async function update(adminId, id, changes) {
  const item = await db.withTransaction(async (client) => {
    const before = await repo.getForUpdate(client, id);
    if (!before) throw notFound();
    if (changes.defaultUnit !== undefined && !(await repo.unitExists(client, changes.defaultUnit))) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Unknown unit.');
    }
    if (changes.name !== undefined && changes.name.toLowerCase() !== before.name.toLowerCase()) {
      if (await repo.textTaken(client, changes.name, id)) throw taken(changes.name);
    }

    const after = await repo.update(client, id, changes);
    const detail = Object.keys(changes).map((key) => `${key}: ${before[key]} -> ${after[key]}`).join('; ');
    await repo.audit(client, { adminId, action: 'update', ingredientId: id, detail });
    return { ...after, aliases: await repo.aliasesOf(client, id) };
  });
  dictionary.clear();
  return item;
}

async function remove(adminId, id, ip) {
  await db.withTransaction(async (client) => {
    const item = await repo.getForUpdate(client, id);
    if (!item) throw notFound();
    if (item.locked) {
      securityEvent('locked_delete_refused', { userId: adminId, ingredientId: id, ip });
      throw new AppError(409, 'LOCKED', 'This ingredient is used by other parts of the app and cannot be deleted.');
    }
    await repo.remove(client, id); // its aliases are removed with it (ON DELETE CASCADE)
    await repo.audit(client, { adminId, action: 'delete', ingredientId: id, detail: item.name });
  });
  dictionary.clear();
}

async function addAlias(adminId, id, alias) {
  const aliases = await db.withTransaction(async (client) => {
    if (!(await repo.getForUpdate(client, id))) throw notFound(); // the row lock also stops two admins passing the 20-alias limit together
    const current = await repo.aliasesOf(client, id);
    if (current.length >= MAX_ALIASES) throw new AppError(409, 'LIMIT', `An ingredient can have at most ${MAX_ALIASES} other names.`);
    if (await repo.textTaken(client, alias)) throw taken(alias);
    await repo.addAlias(client, id, alias);
    await repo.audit(client, { adminId, action: 'alias_add', ingredientId: id, detail: alias });
    return [...current, alias].sort();
  });
  dictionary.clear();
  return aliases;
}

async function removeAlias(adminId, id, alias) {
  await db.withTransaction(async (client) => {
    // same 404 whether the ingredient or the alias is missing (reveals nothing extra)
    if (!(await repo.removeAlias(client, id, alias))) throw notFound();
    await repo.audit(client, { adminId, action: 'alias_remove', ingredientId: id, detail: alias });
  });
  dictionary.clear();
}

module.exports = { list, create, update, remove, addAlias, removeAlias, makeId };
