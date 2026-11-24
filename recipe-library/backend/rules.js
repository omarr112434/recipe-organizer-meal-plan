// Recipe Library business rules as small pure functions (easy to unit test).
// Every check runs on the server: the browser's checks are only for convenience.
const { AppError, badRequest } = require('../../backend/services/errors');
const validation = require('../../backend/services/validation');

const LIMITS = {
  titleMin: 3,
  titleMax: 100,
  stepsMin: 1,
  stepsMax: 30,
  stepMax: 500,
  notesMax: 1000,
  servingsMin: 1,
  servingsMax: 20,
  ingredientsMin: 1,
  ingredientsMax: 40,
  tagsPerRecipe: 10,
  tagsPerUser: 30,
  tagNameMax: 30,
  sourceUrlMax: 500,
  searchMax: 50,
  pageSize: 20,
  pageMax: 1000
};

const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const IMAGE_MAX_BYTES = 2 * 1024 * 1024;

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/; // newline and tab are fine in long text
const ONE_LINE_CONTROL = /[\u0000-\u001f\u007f]/;
const INGREDIENT_ID = /^ing-[a-z0-9]+(-[a-z0-9]+)*$/;
const TAG_NAME = /^[\p{L}\p{N} ]+$/u;

const CREATE_FIELDS = ['title', 'steps', 'notes', 'servings', 'ingredients', 'tagIds', 'sourceUrl', 'imageUrl'];
const UPDATE_FIELDS = [...CREATE_FIELDS, 'imageKey', 'version'];
const INGREDIENT_FIELDS = ['ingredientId', 'name', 'quantity', 'unit'];

// Text that is not valid Unicode (a lone half of an emoji) would be changed by the database: refuse it.
const BROKEN_UNICODE = { test: (text) => !text.isWellFormed() }; // String.isWellFormed: no lone surrogates

function hasBrokenUnicode(value, depth = 0) {
  if (depth > 5) return true; // recipes are never nested deeper than this
  if (typeof value === 'string') return BROKEN_UNICODE.test(value);
  if (Array.isArray(value)) return value.some((item) => hasBrokenUnicode(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => BROKEN_UNICODE.test(key) || hasBrokenUnicode(item, depth + 1));
  }
  return false;
}

const has = (body, key) => Object.prototype.hasOwnProperty.call(body, key);

// Unknown fields are refused, so nobody can set userId, id, createdAt... themselves.
function onlyFields(body, allowed, what = 'request') {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw badRequest(`Unknown field(s) in ${what}: ${extra.join(', ')}. The server sets ids and dates itself.`);
  }
}

// Length in characters as Postgres counts them (an emoji is 1, not 2), so the database CHECKs agree.
const chars = (text) => [...text].length;

function oneLine(value) {
  return value.trim().replace(/\s+/g, ' ');
}

// Titles are stored exactly as typed (even "<script>"): the pages show them with textContent,
// so they are always plain text. Only invisible control characters are refused.
function title(value) {
  if (typeof value !== 'string') throw badRequest('title is required and must be text.');
  const clean = oneLine(value);
  if (chars(clean) < LIMITS.titleMin || chars(clean) > LIMITS.titleMax) {
    throw badRequest(`title must be between ${LIMITS.titleMin} and ${LIMITS.titleMax} characters.`);
  }
  if (ONE_LINE_CONTROL.test(clean)) throw badRequest('title contains characters that are not allowed.');
  return clean;
}

function steps(value) {
  if (!Array.isArray(value)) throw badRequest('steps must be a list of text.');
  if (value.length < LIMITS.stepsMin || value.length > LIMITS.stepsMax) {
    throw badRequest(`A recipe needs ${LIMITS.stepsMin} to ${LIMITS.stepsMax} steps.`);
  }
  return value.map((step, index) => {
    if (typeof step !== 'string') throw badRequest(`step ${index + 1} must be text.`);
    const clean = step.trim();
    if (chars(clean) === 0 || chars(clean) > LIMITS.stepMax) {
      throw badRequest(`step ${index + 1} must be between 1 and ${LIMITS.stepMax} characters.`);
    }
    if (CONTROL_CHARS.test(clean)) throw badRequest(`step ${index + 1} contains characters that are not allowed.`);
    return clean;
  });
}

function notes(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw badRequest('notes must be text.');
  const clean = value.trim();
  if (chars(clean) > LIMITS.notesMax) throw badRequest(`notes can be at most ${LIMITS.notesMax} characters.`);
  if (CONTROL_CHARS.test(clean)) throw badRequest('notes contain characters that are not allowed.');
  return clean;
}

function servings(value, field = 'servings') {
  if (!Number.isInteger(value) || value < LIMITS.servingsMin || value > LIMITS.servingsMax) {
    throw badRequest(`${field} must be a whole number from ${LIMITS.servingsMin} to ${LIMITS.servingsMax}.`);
  }
  return value;
}

// Very small English singular, so "Onions" and "onion" get the same id.
function singular(word) {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ches|shes|sses|xes|oes)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

// Used when the user typed the ingredient by hand (no id from the ingredient dictionary yet).
function ingredientIdFromName(name) {
  const words = name.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return null;
  words[words.length - 1] = singular(words[words.length - 1]);
  return `ing-${words.join('-')}`.slice(0, 64);
}

function ingredient(value, index) {
  const where = `ingredient ${index + 1}`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${where} must look like { "ingredientId", "name", "quantity", "unit" }.`);
  }
  onlyFields(value, INGREDIENT_FIELDS, where);

  let name;
  try {
    name = validation.itemName(value.name);
  } catch (error) {
    throw badRequest(`${where}: ${error.message}`);
  }

  let ingredientId;
  if (has(value, 'ingredientId') && value.ingredientId !== null && value.ingredientId !== '') {
    if (typeof value.ingredientId !== 'string' || value.ingredientId.length > 64 || !INGREDIENT_ID.test(value.ingredientId)) {
      throw badRequest(`${where}: ingredientId must look like "ing-onion".`);
    }
    ingredientId = value.ingredientId;
  } else {
    ingredientId = ingredientIdFromName(name);
    if (!ingredientId) throw badRequest(`${where}: name must contain letters or numbers.`);
  }

  if (!has(value, 'quantity')) throw badRequest(`${where}: quantity is required (a number, or null for "to taste").`);
  let quantity;
  let unit;
  try {
    quantity = validation.quantity(value.quantity);
    unit = validation.unit(has(value, 'unit') ? value.unit : '');
  } catch (error) {
    throw badRequest(`${where}: ${error.message}`);
  }
  if (unit === 'pieces') unit = 'piece';

  return { ingredientId, name, quantity, unit };
}

function ingredients(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest('A recipe needs at least one ingredient (amount, unit and name).');
  }
  if (value.length > LIMITS.ingredientsMax) {
    throw badRequest(`A recipe can have at most ${LIMITS.ingredientsMax} ingredients.`);
  }
  return value.map(ingredient);
}

function tagIds(value) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest('tagIds must be a list of tag ids.');
  if (value.length > LIMITS.tagsPerRecipe) throw badRequest(`A recipe can have at most ${LIMITS.tagsPerRecipe} tags.`);
  const unique = [...new Set(value)];
  unique.forEach((id) => {
    if (!validation.isId(id)) throw badRequest('One of the tags does not exist.');
  });
  return unique.map((id) => id.toLowerCase());
}

function sourceUrl(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > LIMITS.sourceUrlMax) {
    throw badRequest(`sourceUrl must be a link of at most ${LIMITS.sourceUrlMax} characters.`);
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw badRequest('sourceUrl is not a valid link.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw badRequest('sourceUrl must be an https:// link.');
  }
  url.hash = '';
  return url.toString();
}

// Photo LINK from the Import service (Ahmed Bassem): only Spoonacular's own picture address, in its
// exact "/recipes/<id>-<size>.jpg|png" form, so the browser can only ever load a picture from there
// (no other site, port, password, query, path tricks or tracking pixel). The Import service has
// already downloaded it once and checked it is a real, clean picture (no GPS/text/links inside);
// this server never downloads anything itself (no new SSRF risk). The database checks it again.
const PHOTO_LINK = /^https:\/\/img\.spoonacular\.com\/recipes\/[0-9]{1,10}-[0-9]{2,4}x[0-9]{2,4}\.(jpg|jpeg|png)$/;

function photoLink(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 200 || !PHOTO_LINK.test(value)) {
    throw badRequest('imageUrl must be a Spoonacular photo link (https://img.spoonacular.com/recipes/...).');
  }
  return value;
}

function version(value) {
  if (!Number.isInteger(value) || value < 1) {
    throw badRequest('version is required: send the version you loaded, so two edits cannot overwrite each other.');
  }
  return value;
}

function requireObject(body) {
  validation.requireObject(body);
  if (hasBrokenUnicode(body)) throw badRequest('The request contains text that is not valid Unicode, or is nested too deeply.');
}

// POST /api/recipes body -> clean recipe fields (F1)
function newRecipe(body) {
  requireObject(body);
  onlyFields(body, CREATE_FIELDS);
  const cleanTitle = title(body.title);
  return {
    title: cleanTitle,
    titleLower: cleanTitle.toLowerCase(),
    steps: steps(body.steps),
    notes: notes(body.notes),
    servings: servings(body.servings),
    ingredients: ingredients(body.ingredients),
    tagIds: tagIds(body.tagIds),
    sourceUrl: sourceUrl(body.sourceUrl),
    photoLink: photoLink(body.imageUrl)
  };
}

// PATCH /api/recipes/{id} body -> { version, changes } (F2). Any field can change, ingredients too.
function recipeChanges(body) {
  requireObject(body);
  onlyFields(body, UPDATE_FIELDS);
  const changes = {};
  if (has(body, 'title')) {
    changes.title = title(body.title);
    changes.titleLower = changes.title.toLowerCase();
  }
  if (has(body, 'steps')) changes.steps = steps(body.steps);
  if (has(body, 'notes')) changes.notes = notes(body.notes);
  if (has(body, 'servings')) changes.servings = servings(body.servings);
  if (has(body, 'ingredients')) changes.ingredients = ingredients(body.ingredients);
  if (has(body, 'tagIds')) changes.tagIds = tagIds(body.tagIds);
  if (has(body, 'sourceUrl')) changes.sourceUrl = sourceUrl(body.sourceUrl);
  if (has(body, 'imageUrl')) changes.photoLink = photoLink(body.imageUrl); // null removes the photo link
  if (has(body, 'imageKey')) {
    if (body.imageKey !== null && typeof body.imageKey !== 'string') throw badRequest('imageKey must be text or null.');
    changes.imageKey = body.imageKey; // checked against the expected key in the service
  }
  if (Object.keys(changes).length === 0) throw badRequest('Send at least one field to change.');
  return { version: version(body.version), changes };
}

// ---------- tags ----------

function tagName(value) {
  if (typeof value !== 'string') throw badRequest('name is required and must be text.');
  const clean = oneLine(value);
  if (chars(clean) < 1 || chars(clean) > LIMITS.tagNameMax) {
    throw badRequest(`Tag name must be between 1 and ${LIMITS.tagNameMax} characters.`);
  }
  if (!TAG_NAME.test(clean)) throw badRequest('Tag name can only contain letters, numbers and spaces.');
  return clean;
}

function tagBody(body) {
  requireObject(body);
  onlyFields(body, ['name']);
  const name = tagName(body.name);
  return { name, nameLower: name.toLowerCase() };
}

// ---------- search (F3) ----------

function searchText(value, field) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw badRequest(`${field} must be text.`);
  if (ONE_LINE_CONTROL.test(value) || BROKEN_UNICODE.test(value)) throw badRequest(`${field} contains characters that are not allowed.`);
  const clean = oneLine(value);
  if (chars(clean) > LIMITS.searchMax) throw badRequest(`${field} can be at most ${LIMITS.searchMax} characters.`);
  return clean.toLowerCase();
}

function listQuery(query) {
  let page = 1;
  if (query.page !== undefined) {
    page = Number(query.page);
    if (!/^\d+$/.test(String(query.page)) || page < 1 || page > LIMITS.pageMax) {
      throw badRequest(`page must be a whole number from 1 to ${LIMITS.pageMax}.`);
    }
  }
  return {
    q: searchText(query.q, 'q'),
    tag: searchText(query.tag, 'tag'),
    ingredient: searchText(query.ingredient, 'ingredient'),
    page,
    limit: LIMITS.pageSize,
    offset: (page - 1) * LIMITS.pageSize
  };
}

// ---------- scaling (F4) ----------

const METRIC_SMALL = new Set(['g', 'ml']);
const PRECISE = new Set(['kg', 'l', 'lb', 'oz']);

// Rounds a scaled amount so it still reads like a recipe:
//   g / ml       -> whole numbers (nearest 5 above 100)
//   kg l lb oz   -> 2 decimals
//   cups, spoons, pieces, cloves... -> nearest quarter (never below 1/4)
function roundAmount(amount, unit) {
  if (METRIC_SMALL.has(unit)) {
    if (amount >= 100) return Math.round(amount / 5) * 5;
    return Math.max(1, Math.round(amount));
  }
  if (PRECISE.has(unit)) return Math.max(0.01, Math.round(amount * 100) / 100);
  return Math.max(0.25, Math.round(amount * 4) / 4);
}

function scaleIngredients(list, fromServings, toServings) {
  const factor = toServings / fromServings;
  return list.map((item) => ({
    ...item,
    quantity: item.quantity === null ? null : roundAmount(item.quantity * factor, item.unit)
  }));
}

// ---------- photos (F6) ----------

function imageRequest(body) {
  requireObject(body);
  onlyFields(body, ['contentType', 'size']);
  const contentType = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase() : '';
  if (!IMAGE_TYPES[contentType]) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Only JPEG, PNG or WebP photos are allowed.');
  }
  if (!Number.isInteger(body.size) || body.size < 1) throw badRequest('size must be the photo size in bytes.');
  if (body.size > IMAGE_MAX_BYTES) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The photo can be at most 2 MB.');
  }
  return { contentType, size: body.size, extension: IMAGE_TYPES[contentType] };
}

// The file name is made by the server: recipes/{userId}/{recipeId}.{ext}
function imageKeyFor(userId, recipeId, extension) {
  return `recipes/${userId}/${recipeId}.${extension}`;
}

// ---------- share links ----------

const SHARE_MAX_HOURS = 7 * 24; // same limit as the database CHECK
const SHARES_PER_RECIPE = 5; //    active links per recipe (also a database trigger)
const SHARE_CODE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes in base64url

// POST /api/recipes/{id}/shares body: { hours } from 1 to 168 (7 days)
function shareRequest(body) {
  requireObject(body);
  onlyFields(body, ['hours']);
  if (!Number.isInteger(body.hours) || body.hours < 1 || body.hours > SHARE_MAX_HOURS) {
    throw badRequest(`hours must be a whole number from 1 to ${SHARE_MAX_HOURS} (7 days).`);
  }
  return { hours: body.hours };
}

// POST /api/shared/open body: { code }. Anything that is not exactly a code we could have made -> null.
function shareCode(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).length !== 1 || typeof body.code !== 'string') return null;
  return SHARE_CODE.test(body.code) ? body.code : null;
}

// The real type of a file, from its first bytes ("magic number"), whatever the browser claimed:
//   JPEG  FF D8 FF            PNG  89 50 4E 47 0D 0A 1A 0A            WebP  "RIFF" ???? "WEBP"
// Returns 'jpg', 'png', 'webp' or null (not a photo we accept).
const PHOTO_HEAD_BYTES = 12;
function photoTypeOf(bytes) {
  if (!bytes || bytes.length < PHOTO_HEAD_BYTES) return null;
  const starts = (hex, at = 0) => bytes.subarray(at, at + hex.length / 2).toString('hex') === hex;
  if (starts('ffd8ff')) return 'jpg';
  if (starts('89504e470d0a1a0a')) return 'png';
  if (starts('52494646') && starts('57454250', 8)) return 'webp'; // "RIFF" .... "WEBP"
  return null;
}

function extensionOfKey(key) {
  return key.slice(key.lastIndexOf('.') + 1);
}

function isImageKeyFor(key, userId, recipeId) {
  return Object.values(IMAGE_TYPES).some((extension) => key === imageKeyFor(userId, recipeId, extension));
}

module.exports = {
  LIMITS,
  IMAGE_MAX_BYTES,
  newRecipe,
  recipeChanges,
  tagBody,
  listQuery,
  servings,
  ingredientIdFromName,
  roundAmount,
  scaleIngredients,
  imageRequest,
  imageKeyFor,
  isImageKeyFor,
  PHOTO_HEAD_BYTES,
  photoTypeOf,
  SHARE_MAX_HOURS,
  SHARES_PER_RECIPE,
  shareRequest,
  shareCode,
  extensionOfKey
};
