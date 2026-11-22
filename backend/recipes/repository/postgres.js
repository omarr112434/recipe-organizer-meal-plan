// Recipe Library store on Neon (Postgres). Every query is parameterised ($1, $2...), never built
// from user text, so SQL injection is not possible. Every query also filters on user_id from the
// login token: a user can only ever read or change their own rows.
const { Pool } = require('pg');
const { AlreadyExistsError, VersionConflictError } = require('../../storage/errors');
const { badRequest } = require('../../services/errors');
const logger = require('../../logger');

const RECIPE_COLUMNS = `
  r.id, r.user_id, r.title, r.title_lower, r.steps, r.notes, r.servings, r.image_key, r.source_url,
  r.created_at, r.updated_at, r.version,
  COALESCE((SELECT json_agg(json_build_object(
              'ingredientId', i.ingredient_id, 'name', i.name, 'quantity', i.quantity, 'unit', i.unit)
            ORDER BY i.position)
            FROM recipe_ingredients i WHERE i.recipe_id = r.id), '[]'::json) AS ingredients,
  COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name) ORDER BY t.name_lower)
            FROM recipe_tags rt JOIN tags t ON t.id = rt.tag_id
            WHERE rt.recipe_id = r.id), '[]'::json) AS tags`;

function toRecipe(row) {
  const tags = row.tags || [];
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    titleLower: row.title_lower,
    steps: row.steps,
    notes: row.notes,
    servings: row.servings,
    ingredients: (row.ingredients || []).map((item) => ({
      ...item,
      quantity: item.quantity === null ? null : Number(item.quantity)
    })),
    tagIds: tags.map((tag) => tag.id),
    tags,
    imageKey: row.image_key,
    sourceUrl: row.source_url,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    version: row.version
  };
}

const toTag = (row) => ({ id: row.id, name: row.name, createdAt: new Date(row.created_at).toISOString() });

// Postgres error codes -> the same errors the memory store throws
function translate(error) {
  if (error.code === '23505') {
    const which = /source/.test(error.constraint || '') ? 'source' : 'title';
    return new AlreadyExistsError(which);
  }
  if (error.code === '23503') return badRequest('One of the tags does not exist.');
  if (error.code === '23514') return badRequest('The recipe breaks a database rule.');
  return error;
}

function create({ databaseUrl, pool: givenPool } = {}) {
  if (!givenPool && !databaseUrl) {
    throw new Error('RECIPES_DATABASE_URL is not set. Put the Neon connection string for recipes_app in backend/.env.');
  }
  const pool = givenPool || new Pool({
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 8000 // Neon may need a few seconds to wake up
  });
  pool.on('error', (error) => logger.error('recipes db pool error', { event: 'db_error', code: error.code }));

  async function query(text, params = []) {
    try {
      return await pool.query(text, params);
    } catch (error) {
      throw translate(error);
    }
  }

  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw translate(error);
    } finally {
      client.release();
    }
  }

  async function writeChildren(client, recipeId, userId, ingredients, tagIds) {
    await client.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [recipeId]);
    await client.query('DELETE FROM recipe_tags WHERE recipe_id = $1', [recipeId]);

    if (ingredients.length > 0) {
      const values = [];
      const params = [recipeId];
      ingredients.forEach((item, index) => {
        const base = params.length;
        params.push(index, item.ingredientId, item.name, item.quantity, item.unit);
        values.push(`($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`);
      });
      await client.query(
        `INSERT INTO recipe_ingredients (recipe_id, position, ingredient_id, name, quantity, unit) VALUES ${values.join(', ')}`,
        params
      );
    }
    if (tagIds.length > 0) {
      // the foreign key on (tag_id, user_id) refuses another user's tag
      await client.query(
        `INSERT INTO recipe_tags (recipe_id, tag_id, user_id)
         SELECT $1, tag_id, $2 FROM unnest($3::uuid[]) AS tag_id`,
        [recipeId, userId, tagIds]
      );
    }
  }

  async function readRecipe(client, userId, id) {
    const { rows } = await client.query(`SELECT ${RECIPE_COLUMNS} FROM recipes r WHERE r.user_id = $1 AND r.id = $2`, [userId, id]);
    return rows.length > 0 ? toRecipe(rows[0]) : null;
  }

  return {
    kind: 'postgres',
    pool,

    // ---------- tags ----------
    async listTags(userId) {
      const { rows } = await query('SELECT id, name, created_at FROM tags WHERE user_id = $1 ORDER BY name_lower', [userId]);
      return rows.map(toTag);
    },

    async countTags(userId) {
      const { rows } = await query('SELECT count(*)::int AS n FROM tags WHERE user_id = $1', [userId]);
      return rows[0].n;
    },

    async findTagsByIds(userId, ids) {
      if (ids.length === 0) return [];
      const { rows } = await query('SELECT id, name FROM tags WHERE user_id = $1 AND id = ANY($2::uuid[])', [userId, ids]);
      return rows.map(({ id, name }) => ({ id, name }));
    },

    async createTag(tag) {
      const { rows } = await query(
        'INSERT INTO tags (id, user_id, name, name_lower, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, created_at',
        [tag.id, tag.userId, tag.name, tag.nameLower, tag.createdAt]
      );
      return toTag(rows[0]);
    },

    async renameTag(userId, id, name, nameLower) {
      const { rows } = await query(
        'UPDATE tags SET name = $3, name_lower = $4 WHERE user_id = $1 AND id = $2 RETURNING id, name, created_at',
        [userId, id, name, nameLower]
      );
      return rows.length > 0 ? toTag(rows[0]) : null;
    },

    async deleteTag(userId, id) {
      return transaction(async (client) => {
        const links = await client.query('SELECT count(*)::int AS n FROM recipe_tags WHERE user_id = $1 AND tag_id = $2', [userId, id]);
        // ON DELETE CASCADE removes the tag from every recipe that had it
        const { rowCount } = await client.query('DELETE FROM tags WHERE user_id = $1 AND id = $2', [userId, id]);
        return rowCount === 0 ? null : { recipesUpdated: links.rows[0].n };
      });
    },

    // ---------- recipes ----------
    async findDuplicate(userId, { titleLower, sourceUrl }, excludeId = null) {
      const { rows } = await query(
        `SELECT CASE WHEN title_lower = $2 THEN 'title' ELSE 'source' END AS kind
         FROM recipes
         WHERE user_id = $1 AND ($4::uuid IS NULL OR id <> $4::uuid)
           AND (title_lower = $2 OR ($3::text IS NOT NULL AND source_url = $3::text))
         ORDER BY kind DESC
         LIMIT 1`,
        [userId, titleLower || '', sourceUrl || null, excludeId]
      );
      return rows.length > 0 ? rows[0].kind : null;
    },

    async createRecipe(recipe) {
      return transaction(async (client) => {
        await client.query(
          `INSERT INTO recipes (id, user_id, title, title_lower, steps, notes, servings, image_key, source_url,
                                created_at, updated_at, version)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12)`,
          [recipe.id, recipe.userId, recipe.title, recipe.titleLower, JSON.stringify(recipe.steps), recipe.notes,
            recipe.servings, recipe.imageKey || null, recipe.sourceUrl, recipe.createdAt, recipe.updatedAt, recipe.version]
        );
        await writeChildren(client, recipe.id, recipe.userId, recipe.ingredients, recipe.tagIds);
        return readRecipe(client, recipe.userId, recipe.id);
      });
    },

    async findRecipe(userId, id) {
      try {
        return await readRecipe(pool, userId, id);
      } catch (error) {
        throw translate(error);
      }
    },

    async listRecipes(userId, { q = '', tag = '', ingredient = '', limit = 20, offset = 0 } = {}) {
      const where = `
         WHERE r.user_id = $1
           AND ($2 = '' OR strpos(r.title_lower, $2) > 0)
           AND ($3 = '' OR EXISTS (SELECT 1 FROM recipe_tags rt JOIN tags t ON t.id = rt.tag_id
                                   WHERE rt.recipe_id = r.id AND (t.id::text = $3 OR t.name_lower = $3)))
           AND ($4 = '' OR EXISTS (SELECT 1 FROM recipe_ingredients i
                                   WHERE i.recipe_id = r.id AND (i.ingredient_id = $4 OR strpos(lower(i.name), $4) > 0)))`;
      const params = [userId, q, tag, ingredient];
      const [page, count] = await Promise.all([
        query(`SELECT ${RECIPE_COLUMNS} FROM recipes r ${where} ORDER BY r.title_lower, r.id LIMIT $5 OFFSET $6`,
          [...params, limit, offset]),
        query(`SELECT count(*)::int AS n FROM recipes r ${where}`, params)
      ]);
      return { total: count.rows[0].n, items: page.rows.map(toRecipe) };
    },

    async updateRecipe(userId, id, expectedVersion, fields) {
      return transaction(async (client) => {
        const { rowCount } = await client.query(
          `UPDATE recipes
           SET title = $4, title_lower = $5, steps = $6::jsonb, notes = $7, servings = $8, image_key = $9,
               source_url = $10, updated_at = $11, version = version + 1
           WHERE user_id = $1 AND id = $2 AND version = $3`,
          [userId, id, expectedVersion, fields.title, fields.titleLower, JSON.stringify(fields.steps), fields.notes,
            fields.servings, fields.imageKey || null, fields.sourceUrl, fields.updatedAt]
        );
        if (rowCount === 0) {
          const exists = await client.query('SELECT 1 FROM recipes WHERE user_id = $1 AND id = $2', [userId, id]);
          if (exists.rowCount === 0) return null;
          throw new VersionConflictError();
        }
        await writeChildren(client, id, userId, fields.ingredients, fields.tagIds);
        return readRecipe(client, userId, id);
      });
    },

    async deleteRecipe(userId, id) {
      const { rows } = await query(
        'DELETE FROM recipes WHERE user_id = $1 AND id = $2 RETURNING id, image_key',
        [userId, id]
      );
      return rows.length > 0 ? { id: rows[0].id, imageKey: rows[0].image_key } : null;
    },

    async close() {
      await pool.end();
    }
  };
}

module.exports = { create };
