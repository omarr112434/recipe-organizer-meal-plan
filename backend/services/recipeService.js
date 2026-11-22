// The two functions Omar's planner calls (integrations/libraryRecipes.js, docs/integration-notes.md).
// The Recipe Library itself lives in recipe-library/ (next to backend/).
const { currentLibrary } = require('../../recipe-library/backend');

// All of this user's recipes -> [{ id, title, tags }]
async function getRecipesForUser(userId) {
  return currentLibrary().recipes.getRecipesForUser(userId);
}

// One recipe ONLY if it belongs to this user -> { id, title, ingredients } or null
async function getRecipeForUser(userId, recipeId) {
  return currentLibrary().recipes.getRecipeForUser(userId, recipeId);
}

module.exports = { getRecipesForUser, getRecipeForUser };
