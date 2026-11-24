// Reads the ingredient dictionary. Only the columns that are needed, never SELECT *.
const db = require('./db');

// Hard caps so a huge (or tampered) table can't fill the server's memory.
const MAX_ROWS = 5000;

async function loadUnits() {
  const { rows } = await db.query('SELECT code, kind, spellings FROM units ORDER BY code LIMIT $1', [MAX_ROWS]);
  return rows;
}

async function loadIngredients() {
  const { rows } = await db.query(
    'SELECT id, name, default_unit, category FROM ingredients ORDER BY name LIMIT $1',
    [MAX_ROWS]
  );
  return rows;
}

async function loadAliases() {
  const { rows } = await db.query('SELECT alias, ingredient_id FROM ingredient_aliases ORDER BY alias LIMIT $1', [MAX_ROWS * 4]);
  return rows;
}

// "Looks like" search for names that didn't match exactly (typos like "tomatoe", "garlik").
// ONE query for all the unknown names of a request (not one query per line), so 50 lines can't
// turn into 50 database round trips (DoS). The names go in as ONE array parameter ($1),
// so there is no SQL injection. % and similarity() come from pg_trgm and use the trigram indexes.
async function findSimilar(names) {
  if (names.length === 0) return [];
  const { rows } = await db.query(
    `SELECT q.name, best.ingredient_id, best.score
       FROM unnest($1::text[]) AS q(name)
       CROSS JOIN LATERAL (
         SELECT c.ingredient_id, c.score
           FROM (
             SELECT i.id AS ingredient_id, similarity(lower(i.name), q.name) AS score
               FROM ingredients i
              WHERE lower(i.name) % q.name
             UNION ALL
             SELECT a.ingredient_id, similarity(a.alias, q.name) AS score
               FROM ingredient_aliases a
              WHERE a.alias % q.name
           ) c
          ORDER BY c.score DESC, c.ingredient_id
          LIMIT 1
       ) best`,
    [names]
  );
  return rows;
}

module.exports = { loadUnits, loadIngredients, loadAliases, findSimilar };
