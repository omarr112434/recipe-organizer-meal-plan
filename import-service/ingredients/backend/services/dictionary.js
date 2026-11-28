// Keeps the whole dictionary (units, ingredients, aliases) in memory for a few minutes.
// It is small (~100 ingredients), so exact lookups need NO database call at all.
// DoS: a flood of normalize/search requests hits memory, not Neon.
const repo = require('../repositories/dictionary.repo');

const TTL_MS = 5 * 60 * 1000; // admin changes (step 2c) clear it at once; other copies refresh within 5 min

let cache = null;
let loadedAt = 0;
let loading = null;

async function load() {
  const [units, ingredients, aliases] = await Promise.all([repo.loadUnits(), repo.loadIngredients(), repo.loadAliases()]);

  // every way to write a unit -> its code ("tablespoons" -> "tbsp"). '' (count) is never typed as a word.
  const unitSpellings = new Map();
  for (const unit of units) {
    if (unit.code) unitSpellings.set(unit.code, unit.code);
    for (const spelling of unit.spellings) unitSpellings.set(spelling, unit.code);
  }

  // Map (not a plain {} object): a name like "__proto__" or "constructor" can't reach
  // JavaScript's built-in object properties (prototype pollution / wrong matches).
  const byId = new Map();
  const byName = new Map();
  for (const row of ingredients) {
    const item = { id: row.id, name: row.name, defaultUnit: row.default_unit, category: row.category };
    byId.set(item.id, item);
    byName.set(item.name.toLowerCase(), item);
  }
  const byAlias = new Map();
  for (const row of aliases) {
    const item = byId.get(row.ingredient_id);
    if (item) byAlias.set(row.alias, item);
  }

  const unitCodes = new Set(units.map((unit) => unit.code)); // the only units a saved recipe may use

  return { unitSpellings, unitCodes, byId, byName, byAlias, aliases };
}

// DoS ("cache stampede"): when the cache runs out, many requests at once share ONE reload
// instead of each sending its own 3 queries to the database.
async function get() {
  if (cache && Date.now() - loadedAt < TTL_MS) return cache;
  if (!loading) {
    loading = load()
      .then((fresh) => {
        cache = fresh;
        loadedAt = Date.now();
        return fresh;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

function clear() {
  cache = null;
  loadedAt = 0;
}

// exact name or alias, nothing guessed
function findExact(dictionary, name) {
  return dictionary.byName.get(name) || dictionary.byAlias.get(name) || null;
}

// For the autocomplete box: names/aliases that contain the text, names that START with it first.
// Done in memory, so the user's text is never put into a LIKE pattern (no wildcard tricks).
function search(dictionary, text, max = 10) {
  const starts = [];
  const contains = [];
  const seen = new Set();
  const consider = (key, item) => {
    if (seen.has(item.id) || !key.includes(text)) return;
    seen.add(item.id);
    (key.startsWith(text) ? starts : contains).push(item);
  };
  for (const [name, item] of dictionary.byName) consider(name, item);
  for (const [alias, item] of dictionary.byAlias) consider(alias, item);
  return [...starts, ...contains].slice(0, max);
}

module.exports = { get, clear, findExact, search };
