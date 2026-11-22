// In-memory Recipe Library store: used by the tests and when no Neon database is set.
// Same behaviour as postgres.js (unique titles and tag names, version checks, tag links).
const { AlreadyExistsError, VersionConflictError } = require('../../../backend/storage/errors');

const { badRequest } = require('../../../backend/services/errors');

const MAX_RECIPES = 500; // same limit as the trigger in db/001_recipes.sql
const copy = (value) => (value ? structuredClone(value) : null);

function create() {
  const recipes = new Map(); // id -> recipe (with userId)
  const tags = new Map(); // id -> tag (with userId)

  const tagsOf = (userId) => [...tags.values()].filter((tag) => tag.userId === userId);
  const recipesOf = (userId) => [...recipes.values()].filter((recipe) => recipe.userId === userId);

  function withTags(recipe) {
    const out = copy(recipe);
    out.tags = recipe.tagIds.map((id) => tags.get(id)).filter(Boolean).map(({ id, name }) => ({ id, name }));
    return out;
  }

  function assertUnique(recipe, excludeId) {
    for (const other of recipesOf(recipe.userId)) {
      if (other.id === excludeId) continue;
      if (other.titleLower === recipe.titleLower) throw new AlreadyExistsError('title');
      if (recipe.sourceUrl && other.sourceUrl === recipe.sourceUrl) throw new AlreadyExistsError('source');
    }
  }

  function assertOwnTags(userId, tagIds) {
    for (const id of tagIds) {
      const tag = tags.get(id);
      if (!tag || tag.userId !== userId) throw new Error('tag of another user'); // like the FK in Postgres
    }
  }

  return {
    kind: 'memory',

    // ---------- tags ----------
    async listTags(userId) {
      return tagsOf(userId)
        .sort((a, b) => a.nameLower.localeCompare(b.nameLower))
        .map(({ id, name, createdAt }) => ({ id, name, createdAt }));
    },

    async countTags(userId) {
      return tagsOf(userId).length;
    },

    async findTagsByIds(userId, ids) {
      return ids.map((id) => tags.get(id)).filter((tag) => tag && tag.userId === userId)
        .map(({ id, name }) => ({ id, name }));
    },

    async createTag(tag) {
      if (tagsOf(tag.userId).some((other) => other.nameLower === tag.nameLower)) throw new AlreadyExistsError();
      tags.set(tag.id, copy(tag));
      return { id: tag.id, name: tag.name, createdAt: tag.createdAt };
    },

    async renameTag(userId, id, name) {
      const nameLower = name.toLowerCase();
      const tag = tags.get(id);
      if (!tag || tag.userId !== userId) return null;
      if (tagsOf(userId).some((other) => other.id !== id && other.nameLower === nameLower)) throw new AlreadyExistsError();
      Object.assign(tag, { name, nameLower });
      return { id: tag.id, name: tag.name, createdAt: tag.createdAt };
    },

    // Deleting a tag removes it from all of this user's recipes. Returns null if not found.
    async deleteTag(userId, id) {
      const tag = tags.get(id);
      if (!tag || tag.userId !== userId) return null;
      tags.delete(id);
      let recipesUpdated = 0;
      for (const recipe of recipesOf(userId)) {
        if (recipe.tagIds.includes(id)) {
          recipe.tagIds = recipe.tagIds.filter((tagId) => tagId !== id);
          recipesUpdated += 1;
        }
      }
      return { recipesUpdated };
    },

    // ---------- recipes ----------
    async findDuplicate(userId, { title, sourceUrl }, excludeId = null) {
      const titleLower = title ? title.toLowerCase() : '';
      for (const other of recipesOf(userId)) {
        if (other.id === excludeId) continue;
        if (titleLower && other.titleLower === titleLower) return 'title';
        if (sourceUrl && other.sourceUrl === sourceUrl) return 'source';
      }
      return null;
    },

    async createRecipe(recipe) {
      if (recipesOf(recipe.userId).length >= MAX_RECIPES) throw badRequest('Your library is full (500 recipes). Delete a recipe first.');
      assertUnique(recipe);
      assertOwnTags(recipe.userId, recipe.tagIds);
      recipes.set(recipe.id, copy(recipe));
      return withTags(recipe);
    },

    async findRecipe(userId, id) {
      const recipe = recipes.get(id);
      return recipe && recipe.userId === userId ? withTags(recipe) : null;
    },

    async listRecipes(userId, { q = '', tag = '', ingredient = '', limit = 20, offset = 0 } = {}) {
      const matches = recipesOf(userId)
        .filter((recipe) => !q || recipe.titleLower.includes(q))
        .filter((recipe) => !tag || recipe.tagIds.some((id) => {
          const found = tags.get(id);
          return found && (found.id === tag || found.nameLower === tag);
        }))
        .filter((recipe) => !ingredient || recipe.ingredients.some((item) =>
          item.ingredientId === ingredient || item.name.toLowerCase().includes(ingredient)))
        .sort((a, b) => a.titleLower.localeCompare(b.titleLower) || a.id.localeCompare(b.id));
      return {
        total: matches.length,
        items: matches.slice(offset, offset + limit).map(withTags)
      };
    },

    // Saves the new fields only if nobody saved since `expectedVersion` was read.
    async updateRecipe(userId, id, expectedVersion, fields) {
      const current = recipes.get(id);
      if (!current || current.userId !== userId) return null;
      if (current.version !== expectedVersion) throw new VersionConflictError();
      const next = { ...copy(current), ...copy(fields), version: current.version + 1 };
      assertUnique(next, id);
      assertOwnTags(userId, next.tagIds);
      recipes.set(id, next);
      return withTags(next);
    },

    async deleteRecipe(userId, id) {
      const recipe = recipes.get(id);
      if (!recipe || recipe.userId !== userId) return null;
      recipes.delete(id);
      return copy(recipe);
    },

    async close() {}
  };
}

module.exports = { create };
