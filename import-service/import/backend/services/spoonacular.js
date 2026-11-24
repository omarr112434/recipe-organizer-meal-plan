// Talks to the Spoonacular "Extract Recipe from Website" API: we send a recipe link, it sends back
// the recipe (title, ingredients, steps...). https://spoonacular.com/food-api/docs#Extract-Recipe-from-Website
const config = require('../../../src/shared/config');
const log = require('../../../src/shared/log');
const { AppError } = require('../../../auth/backend/errors');

const ENDPOINT = 'https://api.spoonacular.com/recipes/extract';
const TIMEOUT_MS = 10000;          // DoS: a slow answer is dropped after 10 s
const MAX_ANSWER_BYTES = 1000000;  // DoS: answers bigger than 1 MB are refused

// Reads the answer, but stops as soon as it is bigger than the limit (memory exhaustion).
async function readLimited(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new Error('answer too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Their error codes -> safe answers for OUR users. Details only go to our logs.
function providerError(status) {
  if (status === 402) return new AppError(503, 'IMPORT_UNAVAILABLE', 'Importing is not available today. Please try again tomorrow.');
  if (status === 401 || status === 403) return new AppError(503, 'IMPORT_UNAVAILABLE', 'Importing is not available right now.');
  if (status === 429) return new AppError(503, 'IMPORT_BUSY', 'Too many imports right now. Please try again in a minute.', 60);
  if (status >= 400 && status < 500) return new AppError(422, 'UNREADABLE_RECIPE', 'No recipe could be read from that page.');
  return new AppError(502, 'IMPORT_FAILED', 'The recipe service did not answer properly. Please try again.');
}

// url: already checked by url-guard.js. fetchImpl can be swapped for a fake one in tests.
async function extractRecipe(url, fetchImpl = fetch) {
  if (!config.recipeApiKey) {
    throw new AppError(503, 'IMPORT_UNAVAILABLE', 'Importing is not available right now.');
  }

  const query = new URLSearchParams({ url, analyze: 'false', forceExtraction: 'false' }); // encodes the link safely
  let response;
  try {
    response = await fetchImpl(`${ENDPOINT}?${query}`, {
      // SECRET: the key goes in a header, never in the URL, so it can't end up in any log
      headers: { 'x-api-key': config.recipeApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error' // never follow a redirect to somewhere else
    });
  } catch (error) {
    const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
    log.warn({ type: 'import', event: 'provider_unreachable', reason: timedOut ? 'timeout' : 'network' });
    throw timedOut
      ? new AppError(504, 'IMPORT_TIMEOUT', 'The recipe service took too long. Please try again.')
      : new AppError(502, 'IMPORT_FAILED', 'The recipe service could not be reached. Please try again.');
  }

  if (!response.ok) {
    log.warn({ type: 'import', event: 'provider_error', status: response.status });
    await response.body?.cancel().catch(() => {});
    throw providerError(response.status);
  }

  let data;
  try {
    data = JSON.parse(await readLimited(response));
  } catch {
    log.warn({ type: 'import', event: 'provider_bad_answer' });
    throw new AppError(502, 'IMPORT_FAILED', 'The recipe service did not answer properly. Please try again.');
  }
  return data;
}

module.exports = { extractRecipe, ENDPOINT, MAX_ANSWER_BYTES };
