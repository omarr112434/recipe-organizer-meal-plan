// Recipe Library: the business logic (F1-F6). Routes and controllers only pass the user id
// (from the login token) and the request body here; the store only saves what this file allows.
const { randomUUID } = require('node:crypto');
const rules = require('./rules');
const { stripPhotoMetadata } = require('./photoMetadata');
const { AppError, badRequest, notFound, conflict } = require('../../backend/services/errors');
const { isId } = require('../../backend/services/validation');
const logger = require('../../backend/logger');

const NOT_FOUND_MESSAGE = 'Recipe not found.';

// notes: the encryption of private notes (notesCrypto.js); they are stored only encrypted
function createRecipeService({ repo, images, notes }) {
  // Not this user's recipe and not existing look the same: always 404 (never "exists but isn't yours").
  function denied(userId, recipeId, action) {
    logger.warn('recipe denied', { event: 'recipe_denied', user: userId, action });
    return notFound('RECIPE_NOT_FOUND', NOT_FOUND_MESSAGE);
  }

  async function loadOwn(userId, recipeId, action) {
    if (!isId(recipeId)) throw denied(userId, recipeId, action);
    const recipe = await repo.findRecipe(userId, recipeId.toLowerCase());
    if (!recipe) throw denied(userId, recipeId, action);
    return recipe;
  }

  // Rule: a recipe can only use this user's own tags.
  async function checkTags(userId, tagIds) {
    if (tagIds.length === 0) return;
    const found = await repo.findTagsByIds(userId, tagIds);
    if (found.length !== tagIds.length) {
      logger.warn('foreign or unknown tag', { event: 'recipe_tag_denied', user: userId });
      throw badRequest('One of the tags does not exist.');
    }
  }

  // Rule: same title (or same source website) only once per library.
  async function checkDuplicate(userId, fields, excludeId = null) {
    const duplicate = await repo.findDuplicate(userId, fields, excludeId);
    if (duplicate) throw duplicateError(duplicate);
  }

  function duplicateError(kind) {
    return kind === 'source'
      ? conflict('DUPLICATE_RECIPE', 'You already imported a recipe from this website.')
      : conflict('DUPLICATE_RECIPE', 'You already have a recipe with this title.');
  }

  async function withStoreRules(work) {
    try {
      return await work();
    } catch (error) {
      if (error.code === 'ALREADY_EXISTS') throw duplicateError(error.message); // two saves at the same moment
      throw error;
    }
  }

  // The photo the page shows: the user's own upload first (a presigned S3 link), otherwise the checked
  // Spoonacular link the recipe was imported with, otherwise none.
  async function photoUrl(recipe) {
    if (recipe.imageKey) return images.viewUrl(recipe.imageKey);
    return recipe.photoLink || null;
  }

  async function view(recipe) {
    const out = {
      id: recipe.id,
      title: recipe.title,
      steps: recipe.steps,
      notes: await notes.decrypt(recipe.notes, { userId: recipe.userId, recipeId: recipe.id }),
      servings: recipe.servings,
      ingredients: recipe.ingredients,
      tagIds: recipe.tagIds,
      tags: recipe.tags || [],
      sourceUrl: recipe.sourceUrl,
      imageKey: recipe.imageKey || null,
      imageUrl: await photoUrl(recipe),
      createdAt: recipe.createdAt,
      updatedAt: recipe.updatedAt,
      version: recipe.version
    };
    return out; // userId is never sent back
  }

  async function summary(recipe) {
    return {
      id: recipe.id,
      title: recipe.title,
      tags: (recipe.tags || []).map((tag) => tag.name),
      tagIds: recipe.tagIds,
      servings: recipe.servings,
      imageUrl: await photoUrl(recipe)
    };
  }

  // F1. Create
  async function createRecipe(userId, body) {
    const fields = rules.newRecipe(body);
    await checkTags(userId, fields.tagIds);
    await checkDuplicate(userId, fields);

    const now = new Date().toISOString();
    const id = randomUUID();
    const recipe = {
      id,
      userId,
      ...fields,
      notes: await notes.encrypt(fields.notes, { userId, recipeId: id }), // never stored in plain text
      imageKey: null,
      createdAt: now,
      updatedAt: now,
      version: 1
    };
    const saved = await withStoreRules(() => repo.createRecipe(recipe));
    logger.info('recipe created', { event: 'recipe_created', user: userId, recipe: saved.id, imported: Boolean(fields.sourceUrl) });
    return view(saved);
  }

  // F2. Edit (any field, ingredients too), with a version check against lost updates
  async function updateRecipe(userId, recipeId, body) {
    const current = await loadOwn(userId, recipeId, 'update');
    const { version, changes } = rules.recipeChanges(body);

    if (Object.prototype.hasOwnProperty.call(changes, 'imageKey') && changes.imageKey !== null
      && !rules.isImageKeyFor(changes.imageKey, userId, current.id)) {
      logger.warn('image key refused', { event: 'image_rejected', user: userId, reason: 'foreign_key' });
      throw badRequest('imageKey must be the photo name the server gave you for this recipe.');
    }
    if (version !== current.version) {
      throw conflict('VERSION_CONFLICT', 'Changed elsewhere, please reload.');
    }
    const photoPrivacy = changes.imageKey ? await checkUploadedPhoto(userId, changes.imageKey) : undefined;
    if (changes.tagIds) await checkTags(userId, changes.tagIds);
    if (changes.title !== undefined || changes.sourceUrl !== undefined) {
      await checkDuplicate(userId, { title: changes.title, sourceUrl: changes.sourceUrl }, current.id);
    }

    if (changes.notes !== undefined) changes.notes = await notes.encrypt(changes.notes, { userId, recipeId: current.id });

    const next = {
      title: current.title,
      titleLower: current.titleLower,
      steps: current.steps,
      notes: current.notes,
      servings: current.servings,
      ingredients: current.ingredients,
      tagIds: current.tagIds,
      sourceUrl: current.sourceUrl,
      imageKey: current.imageKey,
      photoLink: current.photoLink || null,
      ...changes,
      updatedAt: new Date().toISOString()
    };
    // the user's own photo replaces the imported photo link
    if (changes.imageKey) next.photoLink = null;

    let saved;
    try {
      saved = await withStoreRules(() => repo.updateRecipe(userId, current.id, version, next));
    } catch (error) {
      if (error.code === 'VERSION_CONFLICT') throw conflict('VERSION_CONFLICT', 'Changed elsewhere, please reload.');
      throw error;
    }
    if (!saved) throw denied(userId, recipeId, 'update');

    // the old photo is no longer used (removed, or replaced by one of another type)
    if (current.imageKey && current.imageKey !== saved.imageKey) await removeImage(current.imageKey, userId);
    logger.info('recipe updated', { event: 'recipe_updated', user: userId, recipe: saved.id, fields: Object.keys(changes) });
    const out = await view(saved);
    return photoPrivacy ? { ...out, photoPrivacy } : out;
  }

  // F3. List and search (only this user's recipes), 20 per page
  async function listRecipes(userId, query) {
    const search = rules.listQuery(query);
    const { items, total } = await repo.listRecipes(userId, search);
    return {
      items: await Promise.all(items.map(summary)),
      total,
      page: search.page,
      pageSize: search.limit
    };
  }

  // F4. Open one recipe, optionally scaled to another number of servings (the saved recipe never changes)
  async function getRecipe(userId, recipeId, query = {}) {
    const recipe = await loadOwn(userId, recipeId, 'read');
    const out = await view(recipe);
    if (query.servings === undefined) return { ...out, baseServings: recipe.servings, scaled: false };

    const wanted = /^\d+$/.test(String(query.servings)) ? Number(query.servings) : NaN;
    const servings = rules.servings(wanted, 'servings');
    return {
      ...out,
      servings,
      baseServings: recipe.servings,
      scaled: servings !== recipe.servings,
      ingredients: rules.scaleIngredients(recipe.ingredients, recipe.servings, servings)
    };
  }

  // F5. Delete, and take the recipe out of every meal plan (Omar's service)
  async function deleteRecipe(userId, recipeId, mealPlans) {
    const recipe = await loadOwn(userId, recipeId, 'delete');
    const deleted = await repo.deleteRecipe(userId, recipe.id);
    if (!deleted) throw denied(userId, recipeId, 'delete');

    // The recipe is already deleted (Neon). If the meal plan store (DynamoDB) is down right now, the
    // delete still counts: the planner shows "no longer in your library" and the shopping list skips it.
    let removedFromPlans = 0;
    if (mealPlans && typeof mealPlans.removeRecipeEverywhere === 'function') {
      try {
        removedFromPlans = await mealPlans.removeRecipeEverywhere(userId, recipe.id);
      } catch (error) {
        logger.warn('meal plan clean-up failed', { event: 'mealplan_cleanup_failed', user: userId, recipe: recipe.id, reason: error.name });
        removedFromPlans = null;
      }
    }
    if (recipe.imageKey) await removeImage(recipe.imageKey, userId);

    logger.info('recipe deleted', { event: 'recipe_deleted', user: userId, recipe: recipe.id, removedFromPlans });
    return { deleted: true, removedFromPlans };
  }

  // F6. Photo upload link: the type and size are checked, the file name is made here
  async function createImageUpload(userId, recipeId, body) {
    const recipe = await loadOwn(userId, recipeId, 'image');
    let request;
    try {
      request = rules.imageRequest(body);
    } catch (error) {
      logger.warn('image refused', { event: 'image_rejected', user: userId, status: error.status });
      throw error;
    }
    const imageKey = rules.imageKeyFor(userId, recipe.id, request.extension);
    const uploadUrl = await images.uploadUrl(imageKey, request.contentType, request.size);
    logger.info('image upload link made', { event: 'image_upload_link', user: userId, recipe: recipe.id });
    return {
      uploadUrl,
      method: 'PUT',
      headers: { 'Content-Type': request.contentType },
      imageKey,
      expiresInSeconds: 300,
      next: 'Upload the file with PUT to uploadUrl, then PATCH the recipe with { imageKey, version }.'
    };
  }

  // F6 rule: never trust the browser's label. Read the file's first bytes from S3: the real type must
  // be the one in the file name the server gave out (.jpg/.png/.webp), and the size at most 2 MB.
  // A fake (e.g. a web page renamed .png) is deleted from S3 and refused with 415.
  async function checkUploadedPhoto(userId, key) {
    const head = await images.head(key, rules.PHOTO_HEAD_BYTES);
    if (!head) {
      throw badRequest('Upload the photo first (with the upload link), then save its name.');
    }
    const realType = rules.photoTypeOf(head.bytes);
    let reason = !realType ? 'not_a_photo'
      : realType !== rules.extensionOfKey(key) ? 'type_mismatch'
        : head.size > rules.IMAGE_MAX_BYTES ? 'too_large' : null;
    if (!reason) {
      try {
        return await removeHiddenMetadata(userId, key, realType);
      } catch (error) {
        if (error.name !== 'PhotoFormatError') throw error;
        reason = 'broken_photo'; // looks like a photo at the start, but its inside is not well-formed
      }
    }

    await removeImage(key, userId);
    logger.warn('photo refused after upload', { event: 'image_rejected', user: userId, reason });
    if (reason === 'too_large') throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The photo can be at most 2 MB.');
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'This file is not a real JPEG, PNG or WebP photo, so it was deleted.');
  }

  // Privacy: photos (especially from phones) hide the GPS position where they were taken, plus camera,
  // date and sometimes the owner's name. The server removes all of it from the stored file itself, so it
  // is gone for good, also for anyone who later opens a shared link. Only the rotation value is kept.
  const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  async function removeHiddenMetadata(userId, key, type) {
    const original = await images.read(key);
    if (!original) throw badRequest('Upload the photo first (with the upload link), then save its name.');
    const clean = stripPhotoMetadata(original, type);
    if (clean.changed) {
      await images.put(key, clean.bytes, MIME[type]);
      logger.info('photo metadata removed', {
        event: 'photo_metadata_removed', user: userId, removed: clean.removed, hadLocation: clean.hadLocation
      });
    }
    return { metadataRemoved: clean.removed, locationRemoved: clean.hadLocation };
  }

  async function removeImage(key, userId) {
    try {
      await images.remove(key);
    } catch (error) {
      // the recipe is already saved; a left-over photo is private and harmless, so only log it
      logger.warn('photo not deleted from S3', { event: 'image_delete_failed', user: userId, reason: error.name });
    }
  }

  // ---------- for Omar's planner (integrations/libraryRecipes.js) ----------

  async function getRecipesForUser(userId) {
    const all = [];
    for (let offset = 0; ; offset += 100) {
      const { items } = await repo.listRecipes(userId, { limit: 100, offset });
      all.push(...items.map((recipe) => ({ id: recipe.id, title: recipe.title, tags: (recipe.tags || []).map((tag) => tag.name) })));
      if (items.length < 100) return all;
    }
  }

  async function getRecipeForUser(userId, recipeId) {
    if (!isId(recipeId)) return null;
    const recipe = await repo.findRecipe(userId, recipeId.toLowerCase());
    return recipe ? { id: recipe.id, title: recipe.title, ingredients: recipe.ingredients } : null;
  }

  return {
    createRecipe,
    updateRecipe,
    listRecipes,
    getRecipe,
    deleteRecipe,
    createImageUpload,
    getRecipesForUser,
    getRecipeForUser
  };
}

module.exports = { createRecipeService };
