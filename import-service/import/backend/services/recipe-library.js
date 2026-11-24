// Saves a confirmed import into the Recipe Library (Ahmed Shakib's POST /api/recipes).
// We pass on the USER'S OWN login token: the Recipe Library sees the real user and saves the
// recipe in THEIR library. Our service gets no special "super" access to another service, and
// can't be used to save into someone else's account (ownership comes from the signed token).
const config = require('../../../src/shared/config');
const log = require('../../../src/shared/log');
const { AppError } = require('../../../auth/backend/errors');

const TIMEOUT_MS = 8000;
const MAX_ANSWER_CHARS = 100000;

// Their error message is shown to the user only if it is short plain text (no HTML from another service).
function theirMessage(data) {
  const message = data && data.error && (typeof data.error === 'string' ? data.error : data.error.message);
  return typeof message === 'string' && message.length <= 200 && !/[<>]/.test(message) ? message : null;
}

// token: the user's access token (already checked by requireAuth). fetchImpl: swapped in tests.
async function createRecipe(token, recipe, fetchImpl = fetch) {
  let response;
  try {
    // SSRF: the address is a fixed setting (RECIPE_LIBRARY_URL), never anything from the request
    response = await fetchImpl(`${config.recipeLibraryUrl}/api/recipes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(recipe),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error'
    });
  } catch (error) {
    log.warn({ type: 'import', event: 'library_unreachable', reason: error.name });
    throw new AppError(502, 'SAVE_FAILED', 'The recipe library could not be reached. Your draft is kept, please try again.');
  }

  const text = (await response.text().catch(() => '')).slice(0, MAX_ANSWER_CHARS);
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON: handled by the status below
  }

  if (response.status === 200 || response.status === 201) {
    const saved = (data && data.recipe) || data || {};
    return { id: typeof saved.id === 'string' && saved.id.length <= 100 ? saved.id : null };
  }

  log.warn({ type: 'import', event: 'library_refused', status: response.status });
  if (response.status === 401) throw new AppError(401, 'UNAUTHORIZED', 'Log in first (missing, invalid or expired token).');
  if (response.status === 409) throw new AppError(409, 'CONFLICT', theirMessage(data) || 'You already have this recipe.');
  if (response.status === 400) throw new AppError(400, 'VALIDATION_ERROR', theirMessage(data) || 'The recipe library did not accept this recipe.');
  if (response.status === 404 || response.status === 405) {
    throw new AppError(503, 'SAVE_UNAVAILABLE', 'Saving imported recipes is not available yet.');
  }
  throw new AppError(502, 'SAVE_FAILED', 'The recipe library did not answer properly. Your draft is kept, please try again.');
}

module.exports = { createRecipe };
