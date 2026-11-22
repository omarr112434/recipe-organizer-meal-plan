// Tags (F7): unique names per user, at most 30 per user, deleting a tag removes it from recipes.
const { randomUUID } = require('node:crypto');
const rules = require('./rules');
const { badRequest, notFound, conflict } = require('../../backend/services/errors');
const { isId } = require('../../backend/services/validation');
const logger = require('../../backend/logger');

function createTagService({ repo }) {
  const tagNotFound = () => notFound('TAG_NOT_FOUND', 'Tag not found.');
  const duplicate = () => conflict('DUPLICATE_TAG', 'You already have a tag with this name.');

  async function listTags(userId) {
    return repo.listTags(userId);
  }

  async function createTag(userId, body) {
    const { name, nameLower } = rules.tagBody(body);
    if (await repo.countTags(userId) >= rules.LIMITS.tagsPerUser) {
      throw badRequest(`You can have at most ${rules.LIMITS.tagsPerUser} tags. Delete one first.`);
    }
    try {
      const tag = await repo.createTag({ id: randomUUID(), userId, name, nameLower, createdAt: new Date().toISOString() });
      logger.info('tag created', { event: 'tag_created', user: userId, tag: tag.id });
      return tag;
    } catch (error) {
      if (error.code === 'ALREADY_EXISTS') throw duplicate();
      throw error;
    }
  }

  async function renameTag(userId, tagId, body) {
    if (!isId(tagId)) throw tagNotFound();
    const { name } = rules.tagBody(body);
    try {
      const tag = await repo.renameTag(userId, tagId.toLowerCase(), name);
      if (!tag) throw tagNotFound();
      return tag;
    } catch (error) {
      if (error.code === 'ALREADY_EXISTS') throw duplicate();
      throw error;
    }
  }

  async function deleteTag(userId, tagId) {
    if (!isId(tagId)) throw tagNotFound();
    const result = await repo.deleteTag(userId, tagId.toLowerCase());
    if (!result) throw tagNotFound();
    logger.info('tag deleted', { event: 'tag_deleted', user: userId, tag: tagId, recipesUpdated: result.recipesUpdated });
    return result;
  }

  return { listTags, createTag, renameTag, deleteTag };
}

module.exports = { createTagService };
