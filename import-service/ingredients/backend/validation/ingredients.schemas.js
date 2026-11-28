// The exact shape of every request. Anything else is refused with 400 before any work is done.
const { z } = require('zod');

// One ingredient line, e.g. "2 cups chopped onions".
// STORED/REFLECTED XSS: < and > are refused, so no HTML tag (<script>, <img onerror=...>) can get in.
//   These lines are shown on the review page and saved into recipes later, so this blocks the
//   attack at the door. (The pages also show text with textContent, never innerHTML.)
// HIDDEN CHARACTERS: control characters (\p{Cc}) and invisible format characters (\p{Cf}: zero-width
//   spaces, right-to-left override) are refused. They can hide text or make a line look like
//   something else ("Trojan Source"-style spoofing), and can break logs.
const line = z.string()
  .trim()
  .min(1, 'An ingredient line is empty.')
  .max(200, 'An ingredient line can be at most 200 characters.')
  .regex(/^[^<>\p{Cc}\p{Cf}]+$/u, 'An ingredient line contains characters that are not allowed.');

// DoS: at most 50 lines per request (express.json also caps the body at 20 kb).
// strictObject: any extra field is refused (mass assignment / unexpected input).
// z.array(line): each item must be a STRING, so objects like {"$gt": ""} (NoSQL-style injection)
// or nested arrays are refused (type confusion).
const normalize = z.strictObject({
  lines: z.array(line).min(1, 'Send at least one line.').max(50, 'At most 50 lines per request.')
});

// ?search=oni  (letters in any language, spaces, ' and - only)
// HTTP PARAMETER POLLUTION: ?search=a&search=b arrives as an ARRAY, which is not a string -> 400.
const search = z.strictObject({
  search: z.string()
    .trim()
    .min(2, 'Type at least 2 letters.')
    .max(40, 'Search text is too long.')
    .regex(/^[\p{L} '-]+$/u, "Search can only use letters, spaces, ' and -.")
    .transform((text) => text.toLowerCase())
});

// ------------------------------------------------------------------------------- admin dictionary
const CATEGORIES = ['vegetable', 'fruit', 'meat', 'fish', 'dairy', 'egg', 'grain', 'pasta', 'bread', 'legume',
  'nut', 'herb', 'spice', 'oil', 'sauce', 'baking', 'sweetener', 'drink', 'other'];

// XSS: names are plain English letters with single spaces, ' or - between words. No < > " & or
// digits, so a saved name can never become HTML or script on any page that shows it.
// (The pattern has no nested repeats, so it can't be used for ReDoS.)
const ingredientName = z.string()
  .trim()
  .min(2, 'Name must be at least 2 letters.')
  .max(60, 'Name must be at most 60 characters.')
  .regex(/^[A-Za-z]+(?:[ '-][A-Za-z]+)*$/, "Name can only use English letters, single spaces, ' and -.")
  .transform((name) => name[0].toUpperCase() + name.slice(1));

const alias = z.string()
  .trim()
  .toLowerCase()
  .min(2, 'Other name must be at least 2 letters.')
  .max(60, 'Other name must be at most 60 characters.')
  .regex(/^[a-z]+(?:[ '-][a-z]+)*$/, "Other names can only use letters, single spaces, ' and -.");

const unitCode = z.string().regex(/^[a-z]{0,10}$/, 'Unknown unit.'); // '' = counted pieces
const category = z.enum(CATEGORIES, 'Unknown category.');

// MASS ASSIGNMENT: strictObject refuses any field not listed here, so a request can't set
// "id", "locked", "createdAt"... (the database also refuses those columns for the API user).
const createIngredient = z.strictObject({
  name: ingredientName,
  defaultUnit: unitCode,
  category: category.default('other'),
  aliases: z.array(alias).max(20, 'At most 20 other names.').default([])
}).refine((body) => new Set(body.aliases).size === body.aliases.length, { message: 'Other names repeat.', path: ['aliases'] });

const updateIngredient = z.strictObject({
  name: ingredientName.optional(),
  defaultUnit: unitCode.optional(),
  category: category.optional()
}).refine((body) => Object.keys(body).length > 0, { message: 'Send at least one field to change.' });

// PATH TRAVERSAL / injection in the URL: the id must look exactly like "ing-something".
const idParam = z.strictObject({
  id: z.string().max(64).regex(/^ing-[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Ingredient not found.')
});
const aliasParam = z.strictObject({ id: idParam.shape.id, alias });

const addAlias = z.strictObject({ alias });

const adminList = z.strictObject({
  search: z.string().trim().min(1).max(40).regex(/^[A-Za-z '-]+$/, "Search can only use letters, spaces, ' and -.")
    .transform((text) => text.toLowerCase()).optional(),
  category: category.optional(),
  // DoS / data scraping: fixed page size of 25, page number capped
  page: z.coerce.number().int().min(1).max(1000).default(1)
});

module.exports = { normalize, search, createIngredient, updateIngredient, idParam, aliasParam, addAlias, adminList, CATEGORIES };
