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

function createShareService({ repo, images, notes }) {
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
      // the database returns the owner and recipe ids to the API only, to open the encrypted notes
      notes: await notes.decrypt(recipe.notes, { userId: recipe.ownerId, recipeId: recipe.recipeId }),
      // own photo: inside the answer (below); imported photo: its public Spoonacular link (reveals no one)
      imageUrl: recipe.imageKey ? await photoForVisitor(recipe.imageKey) : (recipe.photoLink || null),
      updatedAt: recipe.updatedAt,
      expiresAt: recipe.expiresAt
    };
  }

  // The photo travels inside the answer (a data: image), never as an S3 address: the S3 file name is
  // recipes/<owner id>/<recipe id>.ext and would reveal who shared it. Checked again by its real bytes.
  const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  async function photoForVisitor(key) {
    try {
      const bytes = await images.read(key);
      const type = bytes && rules.photoTypeOf(bytes.subarray(0, rules.PHOTO_HEAD_BYTES));
      if (!type || bytes.length > rules.IMAGE_MAX_BYTES) return null;
      return `data:${MIME[type]};base64,${bytes.toString('base64')}`;
    } catch (error) {
      logger.warn('shared photo not loaded', { event: 'shared_photo_failed', reason: error.name });
      return null; // the recipe still shows, without the photo
    }
  }

  return { createShare, listShares, revokeShare, openShared };
}

module.exports = { createShareService, hashOf };
