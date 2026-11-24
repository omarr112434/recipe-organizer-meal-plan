// Recipe Library store on Neon (Postgres).
//
// Security rules in this file:
//   - every query is parameterised ($1, $2...): user text is never part of the SQL (no SQL injection)
//   - every call runs in its own transaction that first sets app.user_id (from the login token);
//     the Row-Level Security policies in db/001_recipes.sql then hide every other user's rows,
//     and every query ALSO filters on user_id (two independent locks)
//   - database errors never reach the client: they become 400/409/503 with a fixed message,
//     and only the error code (never the SQL, the values or the connection string) is logged
const need = require('../packages'); // the API's installed packages (backend/node_modules)
const { Pool } = need('pg');
const { AlreadyExistsError, VersionConflictError } = require('../../../backend/storage/errors');
const { AppError, badRequest } = require('../../../backend/services/errors');
const logger = require('../../../backend/logger');

const RECIPE_COLUMNS = `
  r.id, r.user_id, r.title, r.title_lower, r.steps, r.notes, r.servings, r.image_key, r.source_url,
  r.photo_link, r.created_at, r.updated_at, r.version,
  COALESCE((SELECT json_agg(json_build_object(
              'ingredientId', i.ingredient_id, 'name', i.name, 'quantity', i.quantity, 'unit', i.unit)
            ORDER BY i.position)
            FROM recipe_ingredients i WHERE i.recipe_id = r.id AND i.user_id = r.user_id), '[]'::json) AS ingredients,
  COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name) ORDER BY t.name_lower)
            FROM recipe_tags rt JOIN tags t ON t.id = rt.tag_id AND t.user_id = rt.user_id
            WHERE rt.recipe_id = r.id AND rt.user_id = r.user_id), '[]'::json) AS tags`;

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
    photoLink: row.photo_link,
    sourceUrl: row.source_url,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    version: row.version
  };
}

const toTag = (row) => ({ id: row.id, name: row.name, createdAt: new Date(row.created_at).toISOString() });

const LIMIT_MESSAGES = {
  tags_per_user_limit: 'You can have at most 30 tags. Delete one first.',
  recipes_per_user_limit: 'Your library is full (500 recipes). Delete a recipe first.',
  tags_per_recipe_limit: 'A recipe can have at most 10 tags.',
  shares_per_recipe_limit: 'A recipe can have at most 5 active share links. Stop one first.'
};

const unavailable = () => new AppError(503, 'SERVICE_UNAVAILABLE', 'The recipe database is busy or unreachable. Please try again in a moment.');

// Postgres / network errors -> safe API errors. Nothing from the database is sent to the client.
function translate(error) {
  if (error instanceof AppError || error.code === 'ALREADY_EXISTS' || error.code === 'VERSION_CONFLICT') return error;

  const code = typeof error.code === 'string' ? error.code : '';
  if (code === '23505') return new AlreadyExistsError(/source/.test(error.constraint || '') ? 'source' : 'title');
  if (code === '23503') return badRequest('One of the tags does not exist.');
  if (code === '23514' && LIMIT_MESSAGES[error.constraint]) return badRequest(LIMIT_MESSAGES[error.constraint]);

  // client-side errors (no SQLSTATE) carry no data, only things like "Query read timeout": log them
  logger.warn('recipes db refused a query', {
    event: 'db_refused', code: code || error.name, constraint: error.constraint,
    reason: code ? undefined : String(error.message).slice(0, 80)
  });
  if (code === '42501') {
    // Row-Level Security or a missing grant stopped a query: a backend bug, never shown to the client
    logger.error('recipes db permission refused', { event: 'rls_violation', code });
    return error;
  }
  if (code.startsWith('22') || code.startsWith('23')) {
    // data exception / broken rule: the request was bad, not the server
    return badRequest('The recipe could not be saved because a value is not allowed.');
  }
  if (code === '40001' || code === '40P01' || code === '55P03') return unavailable(); // serialization, deadlock, lock timeout
  if (code === '57014' || code.startsWith('08') || code.startsWith('53') || code === '57P01' || code === '57P03') return unavailable();
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(code)) return unavailable();
  if (/timeout|terminated|Connection/i.test(error.message || '')) return unavailable();
  return error; // a real bug: the error handler answers a generic 500 and logs it
}

function create({ databaseUrl, pool: givenPool } = {}) {
  if (!givenPool && !databaseUrl) {
    throw new Error('RECIPES_DATABASE_URL is not set. Put the Neon connection string for recipes_app in backend/.env.');
  }
  const pool = givenPool || new Pool({
    connectionString: databaseUrl,
    max: 5, //                        a flood of requests waits for a connection instead of exhausting Neon
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000, // Neon may need a few seconds to wake up; after that: 503, not a hang
    statement_timeout: 5000, //       also set on the role; a slow query is stopped
    query_timeout: 8000,
    application_name: 'recipe-library',
    keepAlive: true //                 notices a dead network connection instead of waiting on it
  });
  pool.on('error', (error) => logger.error('recipes db pool error', { event: 'db_error', code: error.code }));

  // Runs `work` in one transaction as this user (RLS). Rolled back on any error.
  // A dropped or stuck connection (network blip, Neon waking up): no SQLSTATE from the server.
  const isConnectionProblem = (error) => (!error.code || /^(08|57P0)/.test(error.code)
    || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', '25P03'].includes(error.code))
    && !(error instanceof AppError) && error.code !== 'ALREADY_EXISTS' && error.code !== 'VERSION_CONFLICT';

  async function runOnce(userId, work, state) {
    let client;
    try {
      client = await pool.connect();
    } catch (error) {
      throw error;
    }
    let broken = null;
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      const result = await work(client);
      state.committing = true; // from here on the server may have saved it: never retry
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { broken = error; });
      if (isConnectionProblem(error)) broken = error;
      throw error;
    } finally {
      // a connection that failed mid-transaction is thrown away, never handed to the next request
      client.release(broken || undefined);
    }
  }

  // Runs `work` in one transaction as this user (RLS). Rolled back on any error. If the connection
  // drops BEFORE the commit (nothing was saved), it is tried once more on a fresh connection.
  async function asUser(userId, work) {
    const state = { committing: false };
    try {
      return await runOnce(userId, work, state);
    } catch (error) {
      if (!state.committing && isConnectionProblem(error)) {
        logger.warn('recipes db connection dropped, retrying once', { event: 'db_retry', reason: String(error.message).slice(0, 80) });
        try {
          return await runOnce(userId, work, { committing: false });
        } catch (second) {
          throw translate(second);
        }
      }
      throw translate(error);
    }
  }

  async function writeChildren(client, recipeId, userId, ingredients, tagIds) {
    await client.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1 AND user_id = $2', [recipeId, userId]);
    await client.query('DELETE FROM recipe_tags WHERE recipe_id = $1 AND user_id = $2', [recipeId, userId]);

    if (ingredients.length > 0) {
      // one row per ingredient, all values as arrays: still a single parameterised statement
      await client.query(
        `INSERT INTO recipe_ingredients (recipe_id, user_id, position, ingredient_id, name, quantity, unit)
         SELECT $1, $2, item.position, item.ingredient_id, item.name, item.quantity, item.unit
         FROM unnest($3::smallint[], $4::text[], $5::text[], $6::numeric[], $7::text[])
              AS item(position, ingredient_id, name, quantity, unit)`,
        [recipeId, userId,
          ingredients.map((_, index) => index),
          ingredients.map((item) => item.ingredientId),
          ingredients.map((item) => item.name),
          ingredients.map((item) => item.quantity),
          ingredients.map((item) => item.unit)]
      );
    }
    if (tagIds.length > 0) {
      // the foreign key on (tag_id, user_id) and RLS both refuse another user's tag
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
    listTags(userId) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query('SELECT id, name, created_at FROM tags WHERE user_id = $1 ORDER BY name_lower, id', [userId]);
        return rows.map(toTag);
      });
    },

    countTags(userId) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query('SELECT count(*)::int AS n FROM tags WHERE user_id = $1', [userId]);
        return rows[0].n;
      });
    },

    findTagsByIds(userId, ids) {
      if (ids.length === 0) return Promise.resolve([]);
      return asUser(userId, async (db) => {
        const { rows } = await db.query('SELECT id, name FROM tags WHERE user_id = $1 AND id = ANY($2::uuid[])', [userId, ids]);
        return rows.map(({ id, name }) => ({ id, name }));
      });
    },

    createTag(tag) {
      return asUser(tag.userId, async (db) => {
        const { rows } = await db.query(
          'INSERT INTO tags (id, user_id, name, created_at) VALUES ($1, $2, $3, $4) RETURNING id, name, created_at',
          [tag.id, tag.userId, tag.name, tag.createdAt]
        );
        return toTag(rows[0]);
      });
    },

    renameTag(userId, id, name) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query(
          'UPDATE tags SET name = $3 WHERE user_id = $1 AND id = $2 RETURNING id, name, created_at',
          [userId, id, name]
        );
        return rows.length > 0 ? toTag(rows[0]) : null;
      });
    },

    deleteTag(userId, id) {
      return asUser(userId, async (db) => {
        const links = await db.query('SELECT count(*)::int AS n FROM recipe_tags WHERE user_id = $1 AND tag_id = $2', [userId, id]);
        // ON DELETE CASCADE removes the tag from every recipe that had it
        const { rowCount } = await db.query('DELETE FROM tags WHERE user_id = $1 AND id = $2', [userId, id]);
        return rowCount === 0 ? null : { recipesUpdated: links.rows[0].n };
      });
    },

    // ---------- recipes ----------
    findDuplicate(userId, { title, sourceUrl }, excludeId = null) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query(
          `SELECT CASE WHEN title_lower = lower($2::text) THEN 'title' ELSE 'source' END AS kind
           FROM recipes
           WHERE user_id = $1 AND ($4::uuid IS NULL OR id <> $4::uuid)
             AND (title_lower = lower($2::text) OR ($3::text IS NOT NULL AND source_url = $3::text))
           ORDER BY kind DESC
           LIMIT 1`,
          [userId, title || '', sourceUrl || null, excludeId]
        );
        return rows.length > 0 ? rows[0].kind : null;
      });
    },

    createRecipe(recipe) {
      return asUser(recipe.userId, async (db) => {
        await db.query(
          `INSERT INTO recipes (id, user_id, title, steps, notes, servings, image_key, source_url,
                                photo_link, created_at, updated_at, version)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [recipe.id, recipe.userId, recipe.title, JSON.stringify(recipe.steps), recipe.notes,
            recipe.servings, recipe.imageKey || null, recipe.sourceUrl, recipe.photoLink || null,
            recipe.createdAt, recipe.updatedAt, recipe.version]
        );
        await writeChildren(db, recipe.id, recipe.userId, recipe.ingredients, recipe.tagIds);
        return readRecipe(db, recipe.userId, recipe.id);
      });
    },

    findRecipe(userId, id) {
      return asUser(userId, (db) => readRecipe(db, userId, id));
    },

    listRecipes(userId, { q = '', tag = '', ingredient = '', limit = 20, offset = 0 } = {}) {
      return asUser(userId, async (db) => {
        const where = `
           WHERE r.user_id = $1
             AND ($2 = '' OR strpos(r.title_lower, lower($2)) > 0)
             AND ($3 = '' OR EXISTS (SELECT 1 FROM recipe_tags rt JOIN tags t ON t.id = rt.tag_id AND t.user_id = rt.user_id
                                     WHERE rt.recipe_id = r.id AND rt.user_id = r.user_id
                                       AND (t.id::text = $3 OR t.name_lower = lower($3))))
             AND ($4 = '' OR EXISTS (SELECT 1 FROM recipe_ingredients i
                                     WHERE i.recipe_id = r.id AND i.user_id = r.user_id
                                       AND (i.ingredient_id = $4 OR strpos(lower(i.name), lower($4)) > 0)))`;
        const params = [userId, q, tag, ingredient];
        const page = await db.query(
          `SELECT ${RECIPE_COLUMNS} FROM recipes r ${where} ORDER BY r.title_lower, r.id LIMIT $5 OFFSET $6`,
          [...params, limit, offset]
        );
        const count = await db.query(`SELECT count(*)::int AS n FROM recipes r ${where}`, params);
        return { total: count.rows[0].n, items: page.rows.map(toRecipe) };
      });
    },

    updateRecipe(userId, id, expectedVersion, fields) {
      return asUser(userId, async (db) => {
        const { rowCount } = await db.query(
          `UPDATE recipes
           SET title = $4, steps = $5::jsonb, notes = $6, servings = $7, image_key = $8,
               source_url = $9, updated_at = greatest($10::timestamptz, created_at), version = version + 1,
               photo_link = $11
           WHERE user_id = $1 AND id = $2 AND version = $3`,
          [userId, id, expectedVersion, fields.title, JSON.stringify(fields.steps), fields.notes,
            fields.servings, fields.imageKey || null, fields.sourceUrl, fields.updatedAt, fields.photoLink || null]
        );
        if (rowCount === 0) {
          const exists = await db.query('SELECT 1 FROM recipes WHERE user_id = $1 AND id = $2', [userId, id]);
          if (exists.rowCount === 0) return null;
          throw new VersionConflictError();
        }
        await writeChildren(db, id, userId, fields.ingredients, fields.tagIds);
        return readRecipe(db, userId, id);
      });
    },

    deleteRecipe(userId, id) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query('DELETE FROM recipes WHERE user_id = $1 AND id = $2 RETURNING id, image_key', [userId, id]);
        return rows.length > 0 ? { id: rows[0].id, imageKey: rows[0].image_key } : null;
      });
    },

    // ---------- share links ----------
    // The dates come from the database clock (now()), so they always pass its 7-day CHECK.
    createShare({ id, userId, recipeId, tokenHash, hours }) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query(
          `INSERT INTO recipe_shares (id, recipe_id, user_id, token_hash, created_at, expires_at)
           VALUES ($1, $2, $3, $4, now(), now() + make_interval(hours => $5))
           RETURNING id, created_at, expires_at`,
          [id, recipeId, userId, tokenHash, hours]
        );
        return { id: rows[0].id, createdAt: new Date(rows[0].created_at).toISOString(), expiresAt: new Date(rows[0].expires_at).toISOString() };
      });
    },

    // Active links only (not revoked, not expired). Never returns the hash.
    listShares(userId, recipeId) {
      return asUser(userId, async (db) => {
        const { rows } = await db.query(
          `SELECT id, created_at, expires_at, view_count FROM recipe_shares
           WHERE user_id = $1 AND recipe_id = $2 AND revoked_at IS NULL AND expires_at > now()
           ORDER BY created_at, id`,
          [userId, recipeId]
        );
        return rows.map((row) => ({
          id: row.id,
          createdAt: new Date(row.created_at).toISOString(),
          expiresAt: new Date(row.expires_at).toISOString(),
          viewCount: row.view_count
        }));
      });
    },

    revokeShare(userId, recipeId, shareId) {
      return asUser(userId, async (db) => {
        const { rowCount } = await db.query(
          `UPDATE recipe_shares SET revoked_at = now()
           WHERE user_id = $1 AND recipe_id = $2 AND id = $3 AND revoked_at IS NULL AND expires_at > now()`,
          [userId, recipeId, shareId]
        );
        return rowCount > 0;
      });
    },

    // No login here: no user is set, so Row-Level Security shows nothing, and the recipe can ONLY
    // be reached through the narrow open_shared_recipe() function (see db/001_recipes.sql).
    openShare(tokenHash) {
      return asUser('', async (db) => {
        const { rows } = await db.query('SELECT open_shared_recipe($1) AS recipe', [tokenHash]);
        const recipe = rows[0].recipe;
        if (!recipe) return null;
        return {
          ...recipe,
          ingredients: recipe.ingredients.map((item) => ({ ...item, quantity: item.quantity === null ? null : Number(item.quantity) })),
          expiresAt: new Date(recipe.expiresAt).toISOString(),
          updatedAt: new Date(recipe.updatedAt).toISOString()
        };
      });
    },

    async close() {
      await pool.end();
    }
  };
}

module.exports = { create, translate };
