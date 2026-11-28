// Admin reads/writes on the dictionary. Only the needed columns, never SELECT *.
// Every value is a $ parameter (no SQL injection). Functions that take "client" run inside a
// transaction (see db.withTransaction).
const db = require('./db');

// The columns every query returns. A fixed text written here (never user input), so putting it into
// the SQL with ${...} is safe; user values still go only through $1, $2...
const COLUMNS = 'id, name, default_unit, category, locked';

function toItem(row) {
  return { id: row.id, name: row.name, defaultUnit: row.default_unit, category: row.category, locked: row.locked };
}

// search: already validated (letters, spaces, ' and - only). The LIKE wildcards % and _ are still
// escaped, so even a future change in validation can't turn the search into "match everything".
async function list({ search, category, limit, offset }) {
  const pattern = search ? `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
  const { rows } = await db.query(
    `SELECT i.id, i.name, i.default_unit, i.category, i.locked,
            COALESCE(array_agg(a.alias ORDER BY a.alias) FILTER (WHERE a.alias IS NOT NULL), '{}') AS aliases,
            count(*) OVER () AS total
       FROM ingredients i
       LEFT JOIN ingredient_aliases a ON a.ingredient_id = i.id
      WHERE ($1::text IS NULL
             OR lower(i.name) LIKE $1 ESCAPE '\\'
             OR EXISTS (SELECT 1 FROM ingredient_aliases s WHERE s.ingredient_id = i.id AND s.alias LIKE $1 ESCAPE '\\'))
        AND ($2::text IS NULL OR i.category = $2)
      GROUP BY i.id
      ORDER BY i.name
      LIMIT $3 OFFSET $4`,
    [pattern, category || null, limit, offset]
  );
  return {
    total: rows.length ? Number(rows[0].total) : 0,
    items: rows.map((row) => ({ ...toItem(row), aliases: row.aliases }))
  };
}

// FOR UPDATE: locks the row until the transaction ends, so two admins editing the same
// ingredient at the same moment can't overwrite each other halfway (race condition).
async function getForUpdate(client, id) {
  const { rows } = await client.query(`SELECT ${COLUMNS} FROM ingredients WHERE id = $1 FOR UPDATE`, [id]);
  return rows[0] ? toItem(rows[0]) : null;
}

async function aliasesOf(client, id) {
  const { rows } = await client.query('SELECT alias FROM ingredient_aliases WHERE ingredient_id = $1 ORDER BY alias', [id]);
  return rows.map((row) => row.alias);
}

async function unitExists(client, code) {
  const { rows } = await client.query('SELECT 1 AS found FROM units WHERE code = $1', [code]);
  return rows.length > 0;
}

async function idExists(client, id) {
  const { rows } = await client.query('SELECT 1 AS found FROM ingredients WHERE id = $1', [id]);
  return rows.length > 0;
}

// Is this text already used as a name or an alias (by any ingredient other than exceptId)?
// One text must mean exactly ONE ingredient, otherwise the normalizer would be ambiguous.
async function textTaken(client, text, exceptId = null) {
  const { rows } = await client.query(
    `SELECT 1 AS found FROM ingredients WHERE lower(name) = $1 AND id IS DISTINCT FROM $2
     UNION ALL
     SELECT 1 FROM ingredient_aliases WHERE alias = $1
     LIMIT 1`,
    [text.toLowerCase(), exceptId]
  );
  return rows.length > 0;
}

async function insert(client, { id, name, defaultUnit, category }) {
  const { rows } = await client.query(
    `INSERT INTO ingredients (id, name, default_unit, category) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
    [id, name, defaultUnit, category]
  );
  return toItem(rows[0]);
}

// Only the 3 columns the database lets the API change (id, locked and dates are not even possible).
async function update(client, id, { name, defaultUnit, category }) {
  const { rows } = await client.query(
    `UPDATE ingredients
        SET name = COALESCE($2, name), default_unit = COALESCE($3, default_unit), category = COALESCE($4, category)
      WHERE id = $1
      RETURNING ${COLUMNS}`,
    [id, name ?? null, defaultUnit ?? null, category ?? null]
  );
  return rows[0] ? toItem(rows[0]) : null;
}

async function remove(client, id) {
  const { rowCount } = await client.query('DELETE FROM ingredients WHERE id = $1', [id]);
  return rowCount > 0;
}

async function addAlias(client, id, alias) {
  await client.query('INSERT INTO ingredient_aliases (ingredient_id, alias) VALUES ($1, $2)', [id, alias]);
}

async function removeAlias(client, id, alias) {
  const { rowCount } = await client.query('DELETE FROM ingredient_aliases WHERE ingredient_id = $1 AND alias = $2', [id, alias]);
  return rowCount > 0;
}

async function audit(client, { adminId, action, ingredientId, detail = null }) {
  await client.query(
    'INSERT INTO dictionary_audit (admin_id, action, ingredient_id, detail) VALUES ($1, $2, $3, $4)',
    [adminId, action, ingredientId, detail ? detail.slice(0, 300) : null]
  );
}

module.exports = {
  list, getForUpdate, aliasesOf, unitExists, idExists, textTaken, insert, update, remove, addAlias, removeAlias, audit
};
