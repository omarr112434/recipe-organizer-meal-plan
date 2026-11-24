// The import flow (business rules):
//   1. preview  : link -> checks -> Spoonacular -> clean -> normalize ingredients -> DRAFT (1 hour)
//   2. get/edit : the user reviews and fixes the draft (only their own)
//   3. confirm  : the draft is saved into the Recipe Library (Shakib) with the user's token, then deleted
//   4. discard  : the user throws the draft away
// Every attempt is written to the import log (security evidence + the daily/hourly limits).
const crypto = require('crypto');
const urlGuard = require('./url-guard');
const spoonacular = require('./spoonacular');
const recipeLibrary = require('./recipe-library');
const photoCheck = require('./photo-check');
const { cleanRecipe } = require('./clean-recipe');
const { checkBudget } = require('./budget');
const importLog = require('../repositories/import-log.repo');
const { drafts } = require('../repositories/drafts.store');
const ingredients = require('../../../ingredients/backend/services/normalize.service');
const { AppError } = require('../../../auth/backend/errors');
const { securityEvent } = require('../../../auth/backend/security-log');
const log = require('../../../src/shared/log');

const DRAFT_SECONDS = 60 * 60; // Spoonacular's terms: their data may be kept for at most 1 hour
// The Recipe Library's own limits (Shakib's plan): drafts are trimmed to fit, with a warning.
const LIBRARY = { titleMin: 3, titleMax: 100, ingredients: 40, steps: 30, stepLength: 500, servingsMax: 20, notes: 1000 };

const notFound = () => new AppError(404, 'NOT_FOUND', 'Draft not found or expired. Please import the recipe again.');

// What the browser gets back (never the user id or internal status details).
function publicDraft(draft) {
  const { userId, ...rest } = draft;
  return { ...rest, expiresAt: new Date(draft.expiresAt * 1000).toISOString() };
}

// ------------------------------------------------------------------------------- 1. preview
async function preview(userId, link, ip) {
  // the link: shape first, then where it really points (SSRF)
  let shape;
  try {
    shape = urlGuard.checkUrlShape(link);
  } catch (error) {
    // aimed at a private place (IP, port, localhost, file:...): likely SSRF, raise the alarm
    if (error.blocked) securityEvent('import_blocked', { userId, host: null, ip, stage: 'link' });
    await importLog.add({ userId, host: null, status: error.blocked ? 'blocked' : 'invalid' });
    throw error;
  }
  let source;
  try {
    source = await urlGuard.checkRecipeUrl(shape.url);
  } catch (error) {
    securityEvent('import_blocked', { userId, host: shape.host, ip }); // possible SSRF attempt
    await importLog.add({ userId, host: shape.host, status: 'blocked' });
    throw error;
  }

  await checkBudget(userId, source.host); // 5 per user per hour, 45 per day for the app

  let recipe;
  try {
    recipe = cleanRecipe(await spoonacular.extractRecipe(source.url), source);
  } catch (error) {
    await importLog.add({ userId, host: source.host, status: 'failed' });
    throw error;
  }
  if (!recipe) {
    await importLog.add({ userId, host: source.host, status: 'failed' });
    throw new AppError(422, 'UNREADABLE_RECIPE', 'No recipe could be read from that page.');
  }
  await importLog.add({ userId, host: source.host, status: 'ok' });

  const draft = await buildDraft(userId, recipe);
  await drafts().put(userId, draft);
  log.info({ type: 'import', event: 'draft_created', userId, host: source.host });
  return publicDraft(draft);
}

// The Recipe Library stores amounts with 2 decimals: round now so the draft shows what will be saved.
// A tiny amount that rounds to 0 becomes "to taste" (null) instead of being refused at save time.
function libraryAmount(quantity) {
  if (quantity === null || quantity === undefined) return null;
  const rounded = Math.round(quantity * 100) / 100;
  return rounded > 0 ? rounded : null;
}

// Fits the recipe into the Recipe Library's limits and turns ingredient lines into structured ones.
async function buildDraft(userId, recipe) {
  const warnings = [];
  if (recipe.ingredientLines.length > LIBRARY.ingredients) warnings.push(`Only the first ${LIBRARY.ingredients} ingredients were kept.`);
  if (recipe.steps.length > LIBRARY.steps) warnings.push(`Only the first ${LIBRARY.steps} steps were kept.`);
  if (recipe.steps.some((step) => step.length > LIBRARY.stepLength)) warnings.push(`Long steps were shortened to ${LIBRARY.stepLength} characters.`);

  let servings = recipe.servings;
  if (servings !== null && servings > LIBRARY.servingsMax) {
    warnings.push(`The page says ${servings} servings; please choose 1-${LIBRARY.servingsMax}.`);
    servings = null;
  }

  const lines = recipe.ingredientLines.slice(0, LIBRARY.ingredients);
  const normalized = await ingredients.normalize(lines, userId);
  if (normalized.some((item) => !item.matched)) warnings.push('Some ingredients were not recognised: pick a match or remove them.');

  const now = Math.floor(Date.now() / 1000);
  return {
    id: crypto.randomUUID(),
    userId,
    title: recipe.title.slice(0, LIBRARY.titleMax),
    servings,
    readyInMinutes: recipe.readyInMinutes,
    image: recipe.image,
    steps: recipe.steps.slice(0, LIBRARY.steps).map((step) => step.slice(0, LIBRARY.stepLength)),
    notes: `Imported from ${recipe.source.name}`, // credit to the original website (Spoonacular's terms)
    ingredients: normalized.map(({ line, quantity, unit, name, ingredientId, match }) => ({
      line, quantity: libraryAmount(quantity), unit: unit ?? '', name, ingredientId, match
    })),
    source: recipe.source,
    warnings,
    createdAt: new Date(now * 1000).toISOString(),
    expiresAt: now + DRAFT_SECONDS
  };
}

// ------------------------------------------------------------------------------- 2. get / edit
async function getDraft(userId, id) {
  const draft = await drafts().get(userId, id);
  if (!draft) throw notFound(); // missing, expired or someone else's: the same 404 (no IDOR, no hints)
  return draft;
}

async function get(userId, id) {
  const { status, ...draft } = await getDraft(userId, id);
  return publicDraft(draft);
}

// changes: already validated (validation/import.schemas.js)
async function update(userId, id, changes) {
  const { status, ...draft } = await getDraft(userId, id);
  if (status !== 'draft') throw new AppError(409, 'BUSY', 'This draft is being saved right now.');

  if (changes.ingredients) {
    // Ingredient ids and units must exist in OUR dictionary, so the shopping list can add them up.
    // The name of a matched ingredient always comes from the dictionary, not from the request.
    const dict = await ingredients.loadDictionary();
    changes.ingredients = changes.ingredients.map((item, index) => {
      if (!dict.unitCodes.has(item.unit)) throw new AppError(400, 'VALIDATION_ERROR', `Ingredient ${index + 1}: unknown unit.`);
      if (item.ingredientId === null) return { ...item, match: 'none' };
      const known = dict.byId.get(item.ingredientId);
      if (!known) throw new AppError(400, 'VALIDATION_ERROR', `Ingredient ${index + 1}: unknown ingredient.`);
      return { ...item, name: known.name, match: 'exact' };
    });
  }

  const updated = { ...draft, ...changes, warnings: [] };
  if (!(await drafts().replace(userId, updated))) throw notFound();
  return publicDraft(updated);
}

// ------------------------------------------------------------------------------- 3. confirm
// Business rule: only a COMPLETE recipe can be saved (the shopping list needs every ingredient matched).
function missingParts(draft) {
  if (draft.title.length < LIBRARY.titleMin) return 'Give the recipe a title (at least 3 characters).';
  if (!draft.servings) return `Choose how many servings (1-${LIBRARY.servingsMax}).`;
  if (draft.ingredients.length === 0) return 'Add at least one ingredient.';
  const unmatched = draft.ingredients.findIndex((item) => !item.ingredientId);
  if (unmatched !== -1) return `Ingredient ${unmatched + 1} ("${draft.ingredients[unmatched].name || draft.ingredients[unmatched].line}") is not recognised: pick a match or remove it.`;
  if (draft.steps.length === 0) return 'Add at least one step.';
  return null;
}

// The photo link is kept only if the photo itself passes the checks (real picture, small, no hidden
// location / text / links). A refused photo never stops the save: the recipe is saved without it.
async function usablePhoto(userId, link) {
  if (!link) return null;
  try {
    return await photoCheck.checkRecipePhoto(link);
  } catch (error) {
    securityEvent('import_photo_refused', { userId, reason: error.reason || 'error' });
    return null;
  }
}

async function confirm(userId, id, token) {
  const draft = await getDraft(userId, id);
  const problem = missingParts(draft);
  if (problem) throw new AppError(400, 'INCOMPLETE_DRAFT', problem);

  // double click / two tabs: only one confirm can win, the other gets 409
  if (!(await drafts().setStatus(userId, id, 'draft', 'saving'))) {
    throw new AppError(409, 'BUSY', 'This draft is already being saved.');
  }

  let saved;
  try {
    const imageUrl = await usablePhoto(userId, draft.image);
    saved = await recipeLibrary.createRecipe(token, {
      title: draft.title,
      servings: draft.servings,
      steps: draft.steps,
      notes: draft.notes || undefined,
      sourceUrl: draft.source.url,
      // only a checked https://img.spoonacular.com photo link (see photo-check.js); none -> no field
      ...(imageUrl ? { imageUrl } : {}),
      ingredients: draft.ingredients.map(({ ingredientId, name, quantity, unit }) => ({ ingredientId, name, quantity, unit }))
    });
  } catch (error) {
    await drafts().setStatus(userId, id, 'saving', 'draft'); // keep the draft so the user can fix it and retry
    throw error;
  }

  await drafts().remove(userId, id); // saved: the copy of Spoonacular's data is deleted at once
  log.info({ type: 'import', event: 'import_confirmed', userId, host: draft.source.name });
  return { recipeId: saved.id };
}

// ------------------------------------------------------------------------------- 4. discard
async function discard(userId, id) {
  await getDraft(userId, id);
  await drafts().remove(userId, id);
}

module.exports = { preview, get, update, confirm, discard, LIBRARY };
