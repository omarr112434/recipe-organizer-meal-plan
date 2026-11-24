// The exact shape of every import request. Anything else is refused with 400.
// strictObject everywhere: unknown fields ("userId", "status", "source", "expiresAt"...) are
// refused, so a user can't change who owns a draft, its expiry or its source credit (mass assignment).
const { z } = require('zod');

// STORED XSS: no < or >, and no control / invisible characters, in any text the user can edit.
const SAFE_TEXT = /^[^<>\p{Cc}\p{Cf}]*$/u;
const text = (min, max, label) => z.string()
  .trim()
  .min(min, `${label} is too short.`)
  .max(max, `${label} is too long (max ${max} characters).`)
  .regex(SAFE_TEXT, `${label} contains characters that are not allowed.`);

const preview = z.strictObject({
  url: z.string().max(500, 'The link is too long (max 500 characters).')
});

// UUID only: no path tricks or injection through the URL
const draftId = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'Draft not found or expired. Please import the recipe again.')
});

const ingredient = z.strictObject({
  line: text(0, 200, 'Original line').optional(),
  name: z.string().trim().min(1, 'Ingredient name is missing.').max(60, 'Ingredient name is too long.')
    .regex(/^[\p{L} '-]+$/u, "Ingredient names can only use letters, spaces, ' and -."),
  // a real, positive, not absurd number, or null for "to taste" (no NaN / Infinity / negative)
  // the Recipe Library keeps 2 decimals, so the smallest amount it can store is 0.01
  quantity: z.number().min(0.01, 'Amounts must be at least 0.01.').max(10000, 'That amount is too large.').nullable(),
  unit: z.string().regex(/^[a-z]{0,10}$/, 'Unknown unit.'),
  ingredientId: z.string().max(64).regex(/^ing-[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Unknown ingredient.').nullable()
});

// Same limits as the Recipe Library (Shakib's plan), so a draft that passes here also saves there.
const update = z.strictObject({
  title: text(3, 100, 'Title').optional(),
  servings: z.number().int('Servings must be a whole number.').min(1, 'Servings must be 1-20.').max(20, 'Servings must be 1-20.').optional(),
  notes: text(0, 1000, 'Notes').optional(),
  // the photo can only be REMOVED (null), never replaced: nobody can sneak in their own image link
  image: z.null().optional(),
  steps: z.array(text(1, 500, 'A step')).min(1, 'Add at least one step.').max(30, 'At most 30 steps.').optional(),
  ingredients: z.array(ingredient).min(1, 'Add at least one ingredient.').max(40, 'At most 40 ingredients.').optional()
}).refine((body) => Object.keys(body).length > 0, { message: 'Send at least one field to change.' });

module.exports = { preview, draftId, update };
