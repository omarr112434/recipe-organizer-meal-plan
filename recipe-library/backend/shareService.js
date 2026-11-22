// Share links: "anyone with this link may READ this one recipe until it expires".
//
// Security rules:
//   - the link code is 32 random bytes (about 10^77 possibilities): impossible to guess
//   - only a SHA-256 hash of it is stored; the code is shown to the owner ONCE
//   - links expire (1 hour to 7 days), can be stopped any time, die with the recipe, max 5 active
//   - opening a link gives only what the page shows: no owner id, no recipe id, no tags
//   - a wrong, expired or stopped link always gives the same 404 (nothing to learn by guessing)
//   - the code travels in the page address after "#" and in a POST body, so it is never in a
//     server log or a Referer header
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const rules = require('./rules');
const { badRequest, notFound } = require('../../backend/services/errors');
const { isId } = require('../../backend/services/validation');
const logger = require('../../backend/logger');

const hashOf = (code) => createHash('sha256').update(code, 'utf8').digest('hex');

function createShareService({ repo, images }) {
  const recipeNotFound = () => notFound('RECIPE_NOT_FOUND', 'Recipe not found.');
  const linkNotFound = () => notFound('SHARE_NOT_FOUND', 'This link does not work: it is wrong, expired or was stopped.');

  async function ownRecipe(userId, recipeId) {
    if (!isId(recipeId)) throw recipeNotFound();
    const recipe = await repo.findRecipe(userId, recipeId.toLowerCase());
    if (!recipe) {
      logger.warn('recipe denied', { event: 'recipe_denied', user: userId, action: 'share' });
      throw recipeNotFound();
    }
    return recipe;
  }

  async function createShare(userId, recipeId, body) {
    const recipe = await ownRecipe(userId, recipeId);
    const { hours } = rules.shareRequest(body);
    const active = await repo.listShares(userId, recipe.id);
    if (active.length >= rules.SHARES_PER_RECIPE) {
      throw badRequest(`A recipe can have at most ${rules.SHARES_PER_RECIPE} active share links. Stop one first.`);
    }
    const code = randomBytes(32).toString('base64url');
    const share = await repo.createShare({ id: randomUUID(), userId, recipeId: recipe.id, tokenHash: hashOf(code), hours });
    logger.info('share link made', { event: 'share_created', user: userId, recipe: recipe.id, share: share.id, hours });
    return { ...share, code, note: 'Keep this code: it is shown only once.' };
  }

  async function listShares(userId, recipeId) {
    const recipe = await ownRecipe(userId, recipeId);
    return repo.listShares(userId, recipe.id);
  }

  async function revokeShare(userId, recipeId, shareId) {
    const recipe = await ownRecipe(userId, recipeId);
    if (!isId(shareId) || !(await repo.revokeShare(userId, recipe.id, shareId.toLowerCase()))) {
      throw notFound('SHARE_NOT_FOUND', 'Share link not found.');
    }
    logger.info('share link stopped', { event: 'share_revoked', user: userId, recipe: recipe.id, share: shareId });
  }

  // No login: anyone with the code. Answers only with the fields the shared page shows.
  async function openShared(body) {
    const code = rules.shareCode(body);
    const recipe = code ? await repo.openShare(hashOf(code)) : null;
    if (!recipe) {
      logger.warn('share link refused', { event: 'share_not_found' }); // the code itself is never logged
      throw linkNotFound();
    }
    return {
      title: recipe.title,
      servings: recipe.servings,
      ingredients: recipe.ingredients,
      steps: recipe.steps,
      notes: recipe.notes,
      imageUrl: recipe.imageKey ? await images.viewUrl(recipe.imageKey) : null,
      updatedAt: recipe.updatedAt,
      expiresAt: recipe.expiresAt
    };
  }

  return { createShare, listShares, revokeShare, openShared };
}

module.exports = { createShareService, hashOf };
