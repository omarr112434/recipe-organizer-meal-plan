// The business rules of the normalizer: messy lines -> clean ingredients the shopping list can add up.
const dictionary = require('./dictionary');
const repo = require('../repositories/dictionary.repo');
const { parseLine, nameCandidates, tailCandidates } = require('./parse-line');
const { AppError } = require('../../../auth/backend/errors');
const log = require('../../../src/shared/log');

const MIN_SIMILARITY = 0.3; // below this a "looks like" match is too weak to suggest

// If the database is down we answer 503 "try again", never a raw 500 with error details.
async function loadDictionary() {
  try {
    return await dictionary.get();
  } catch (error) {
    if (error instanceof AppError) throw error;
    log.error({ msg: 'ingredient dictionary load failed', code: error.code });
    throw new AppError(503, 'UNAVAILABLE', 'The ingredient list is not available right now. Please try again.', 5);
  }
}

// The name used for the "looks like" search: without prep words if there were any
// ("chopped onoins" -> "onoins"), otherwise the name as written.
function searchName(result) {
  return result.candidates[1] || result.candidates[0];
}

// lines: already validated (1-50 lines, each 1-200 characters, no < > or hidden characters)
async function normalize(lines, userId) {
  const dict = await loadDictionary();

  const results = lines.map((line) => {
    const parsed = parseLine(line, dict.unitSpellings);
    const candidates = nameCandidates(parsed.nameText);
    let item = null;
    for (const candidate of candidates) {
      item = dictionary.findExact(dict, candidate);
      if (item) return { line, parsed, candidates, item, match: 'exact' };
    }
    // no full name matched: try the END of the name ("wild blueberries" -> blueberries).
    // Only a guess, so the page says "Check this" and the user confirms it.
    for (const candidate of tailCandidates(parsed.nameText)) {
      item = dictionary.findExact(dict, candidate);
      if (item) return { line, parsed, candidates, item, match: 'similar' };
    }
    return { line, parsed, candidates, item: null, match: 'none' };
  });

  // Unknown names get a "looks like" search: ONE query for all of them (duplicates removed).
  const unmatched = results.filter((result) => !result.item && result.candidates.length > 0);
  if (unmatched.length > 0) {
    try {
      const names = [...new Set(unmatched.map(searchName))];
      const guesses = new Map();
      for (const row of await repo.findSimilar(names)) {
        if (Number(row.score) >= MIN_SIMILARITY && dict.byId.has(row.ingredient_id)) {
          guesses.set(row.name, dict.byId.get(row.ingredient_id));
        }
      }
      for (const result of unmatched) {
        const guess = guesses.get(searchName(result));
        if (guess) {
          result.item = guess;
          result.match = 'similar';
        }
      }
    } catch (error) {
      // The guesses are a bonus: if that query fails, the exact matches are still returned.
      log.warn({ msg: 'similar-name search failed', code: error.code });
    }
  }

  // Logs only counts, never the user's text (privacy, and no log injection from user input).
  const matched = results.filter((result) => result.item).length;
  log.info({ type: 'ingredients', event: 'normalize', userId, lines: lines.length, matched });

  return results.map(({ line, parsed, item, match }) => ({
    line,
    quantity: parsed.quantity,
    unit: parsed.unit,
    // a matched name comes from OUR dictionary; an unknown one is the cleaned text
    // (only letters, spaces, ' and -), so no HTML can come back in it
    name: item ? item.name : (parsed.nameText || null),
    ingredientId: item ? item.id : null,
    matched: Boolean(item),
    match // 'exact' | 'similar' (a guess the user should confirm) | 'none'
  }));
}

async function search(text) {
  const dict = await loadDictionary();
  return dictionary.search(dict, text).map(({ id, name, defaultUnit, category }) => ({ id, name, defaultUnit, category }));
}

// The choices the pages offer in their drop-down lists (units from the database)
async function options() {
  const dict = await loadDictionary();
  return { units: [...dict.unitCodes].sort() };
}

module.exports = { normalize, search, options, loadDictionary };
