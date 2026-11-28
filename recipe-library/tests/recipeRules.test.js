// Unit tests for the Recipe Library business rules (recipe-library/backend/rules.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../backend/rules');

const good = () => ({
  title: '  Lentil   soup ',
  steps: ['Boil the lentils.', 'Blend.'],
  servings: 2,
  ingredients: [
    { ingredientId: 'ing-lentil', name: 'Red lentils', quantity: 200, unit: 'g' },
    { name: 'Onions', quantity: 1, unit: '' },
    { name: 'Salt', quantity: null, unit: '' }
  ]
});

const status = (fn) => {
  try {
    fn();
  } catch (error) {
    return error.status;
  }
  return 'no error';
};

test('newRecipe cleans the title and keeps a lower-case copy', () => {
  const recipe = rules.newRecipe(good());
  assert.equal(recipe.title, 'Lentil soup');
  assert.equal(recipe.titleLower, 'lentil soup');
  assert.deepEqual(recipe.tagIds, []);
  assert.equal(recipe.notes, '');
  assert.equal(recipe.sourceUrl, null);
});

test('hand-typed ingredients get a dictionary-style id, "onions" and "onion" are the same', () => {
  const recipe = rules.newRecipe(good());
  assert.equal(recipe.ingredients[1].ingredientId, 'ing-onion');
  assert.equal(rules.ingredientIdFromName('onion'), 'ing-onion');
  assert.equal(rules.ingredientIdFromName('Cherry Tomatoes'), 'ing-cherry-tomato');
  assert.equal(rules.ingredientIdFromName('Berries'), 'ing-berry');
  assert.equal(recipe.ingredients[2].quantity, null, '"to taste" stays null');
});

test('limits: title, steps, servings, ingredients, tags', () => {
  assert.equal(status(() => rules.newRecipe({ ...good(), title: 'ab' })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), title: 'x'.repeat(101) })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), steps: [] })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), steps: Array(31).fill('stir') })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), servings: 0 })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), servings: 21 })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), servings: 2.5 })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), ingredients: [] })), 400);
  const many = Array.from({ length: 41 }, (_, i) => ({ name: `thing ${i}`, quantity: 1, unit: 'g' }));
  assert.equal(status(() => rules.newRecipe({ ...good(), ingredients: many })), 400);
  const tags = Array.from({ length: 11 }, () => crypto.randomUUID());
  assert.equal(status(() => rules.newRecipe({ ...good(), tagIds: tags })), 400);
});

test('bad ingredient shapes are refused', () => {
  const bad = [
    'onion',
    { name: 'Onion' }, // no quantity
    { name: 'Onion', quantity: -1, unit: '' },
    { name: 'Onion', quantity: 1, unit: 'g', colour: 'red' },
    { name: '', quantity: 1, unit: '' },
    { ingredientId: 'onion', name: 'Onion', quantity: 1, unit: '' },
    { name: 'Onion', quantity: '2', unit: '' }
  ];
  for (const item of bad) {
    assert.equal(status(() => rules.newRecipe({ ...good(), ingredients: [item] })), 400, JSON.stringify(item));
  }
});

test('extra fields like userId, id or createdAt are refused', () => {
  for (const field of ['userId', 'id', 'createdAt', 'version']) {
    assert.equal(status(() => rules.newRecipe({ ...good(), [field]: 'x' })), 400, field);
  }
});

test('sourceUrl must be https', () => {
  assert.equal(rules.newRecipe({ ...good(), sourceUrl: 'https://example.com/soup#top' }).sourceUrl, 'https://example.com/soup');
  assert.equal(status(() => rules.newRecipe({ ...good(), sourceUrl: 'http://example.com/soup' })), 400);
  assert.equal(status(() => rules.newRecipe({ ...good(), sourceUrl: 'javascript:alert(1)' })), 400);
});

test('recipeChanges needs a version and at least one field', () => {
  assert.equal(status(() => rules.recipeChanges({ title: 'New title' })), 400);
  assert.equal(status(() => rules.recipeChanges({ version: 1 })), 400);
  const { version, changes } = rules.recipeChanges({ version: 3, ingredients: [{ name: 'Rice', quantity: 1, unit: 'cup' }] });
  assert.equal(version, 3);
  assert.equal(changes.ingredients[0].ingredientId, 'ing-rice');
});

test('scaling: 200 g for 2 -> 600 g for 6, "to taste" stays, spoons to quarters', () => {
  const scaled = rules.scaleIngredients([
    { ingredientId: 'ing-rice', name: 'Rice', quantity: 200, unit: 'g' },
    { ingredientId: 'ing-salt', name: 'Salt', quantity: null, unit: '' },
    { ingredientId: 'ing-oil', name: 'Oil', quantity: 1, unit: 'tbsp' },
    { ingredientId: 'ing-egg', name: 'Egg', quantity: 1, unit: '' }
  ], 2, 6);
  assert.deepEqual(scaled.map((item) => item.quantity), [600, null, 3, 3]);

  assert.equal(rules.roundAmount(333.3, 'g'), 335);
  assert.equal(rules.roundAmount(12.4, 'g'), 12);
  assert.equal(rules.roundAmount(0.33, 'cup'), 0.25);
  assert.equal(rules.roundAmount(0.05, 'tsp'), 0.25, 'never rounds to nothing');
  assert.equal(rules.roundAmount(1.333, 'kg'), 1.33);
});

test('tag names: letters, numbers and spaces, 1 to 30 characters', () => {
  assert.deepEqual(rules.tagBody({ name: ' Quick  dinner ' }), { name: 'Quick dinner', nameLower: 'quick dinner' });
  assert.deepEqual(rules.tagBody({ name: 'حلويات' }).name, 'حلويات');
  assert.equal(status(() => rules.tagBody({ name: '' })), 400);
  assert.equal(status(() => rules.tagBody({ name: 'x'.repeat(31) })), 400);
  assert.equal(status(() => rules.tagBody({ name: '<b>' })), 400);
  assert.equal(status(() => rules.tagBody({ name: 'ok', userId: 'x' })), 400);
});

test('photos: only JPEG, PNG or WebP (415), at most 2 MB (413)', () => {
  assert.equal(rules.imageRequest({ contentType: 'image/png', size: 1000 }).extension, 'png');
  assert.equal(status(() => rules.imageRequest({ contentType: 'image/gif', size: 1000 })), 415);
  assert.equal(status(() => rules.imageRequest({ contentType: 'image/jpeg', size: 3 * 1024 * 1024 })), 413);
  assert.equal(status(() => rules.imageRequest({ contentType: 'image/jpeg', size: 0 })), 400);
  assert.equal(rules.imageKeyFor('u1', 'r1', 'jpg'), 'recipes/u1/r1.jpg');
  assert.equal(rules.isImageKeyFor('recipes/u1/r1.webp', 'u1', 'r1'), true);
  assert.equal(rules.isImageKeyFor('recipes/u2/r1.jpg', 'u1', 'r1'), false);
});

test('list query: page must be 1..1000, search text up to 50 characters', () => {
  assert.deepEqual(rules.listQuery({ q: ' Soup ', page: '2' }), { q: 'soup', tag: '', ingredient: '', page: 2, limit: 20, offset: 20 });
  assert.equal(status(() => rules.listQuery({ page: '0' })), 400);
  assert.equal(status(() => rules.listQuery({ page: 'abc' })), 400);
  assert.equal(status(() => rules.listQuery({ q: 'x'.repeat(51) })), 400);
  assert.equal(status(() => rules.listQuery({ q: ['a', 'b'] })), 400);
});

test('photo type comes from the file bytes (magic number), not the label', () => {
  const pad = (hex) => Buffer.concat([Buffer.from(hex, 'hex'), Buffer.alloc(16)]);
  assert.equal(rules.photoTypeOf(pad('ffd8ffe0')), 'jpg');
  assert.equal(rules.photoTypeOf(pad('89504e470d0a1a0a')), 'png');
  assert.equal(rules.photoTypeOf(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])), 'webp');
  assert.equal(rules.photoTypeOf(Buffer.from('<html><body>hello</body></html>')), null);
  assert.equal(rules.photoTypeOf(pad('474946383961')), null, 'GIF is not accepted');
  assert.equal(rules.photoTypeOf(Buffer.from('RIFF')), null, 'too short');
  assert.equal(rules.extensionOfKey('recipes/u/r.webp'), 'webp');
});

test('imported photo link (imageUrl): only the exact Spoonacular picture address; null removes it', () => {
  const link = 'https://img.spoonacular.com/recipes/716429-556x370.jpg';
  assert.equal(rules.newRecipe({ ...good(), imageUrl: link }).photoLink, link);
  assert.equal(rules.newRecipe(good()).photoLink, null);
  for (const bad of [
    'http://img.spoonacular.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com.evil.com/recipes/1-556x370.jpg',
    'https://evil.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com:8443/recipes/1-556x370.jpg',
    'https://user@img.spoonacular.com/recipes/1-556x370.jpg', 'https://img.spoonacular.com/recipes/1-556x370.jpg?x=1',
    'https://img.spoonacular.com/recipes/../../admin.jpg', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 42, {}]) {
    assert.throws(() => rules.newRecipe({ ...good(), imageUrl: bad }), { status: 400 }, String(bad));
  }
  assert.equal(rules.recipeChanges({ version: 1, imageUrl: null }).changes.photoLink, null);
});
