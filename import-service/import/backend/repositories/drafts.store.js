// Import drafts: the imported recipe the user is still reviewing. Kept for at most 1 hour.
//  - On Floci/AWS: DynamoDB table (IMPORT_DRAFTS_TABLE). Its TTL setting deletes old drafts by
//    itself, and Spoonacular's terms allow keeping their data only for a short time.
//  - On your PC / in tests (no table set): kept in memory.
// The key is (userId, id): a user can only ever reach their OWN drafts (no IDOR), because
// the userId always comes from the signed login token, never from the request.
const { DynamoDBClient, PutItemCommand, GetItemCommand, UpdateItemCommand, DeleteItemCommand } = require('@aws-sdk/client-dynamodb');
const config = require('../../../src/shared/config');
const { AppError } = require('../../../auth/backend/errors');

const nowSeconds = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------------------------- DynamoDB
class DynamoDrafts {
  constructor(table) {
    this.table = table;
    this.db = new DynamoDBClient({ region: config.aws.region, endpoint: config.aws.endpoint });
  }

  key(userId, id) {
    return { userId: { S: userId }, id: { S: id } };
  }

  // status: 'draft' (ready to edit), or 'reading' (waiting in the import queue for the worker)
  async put(userId, draft, status = 'draft') {
    await this.db.send(new PutItemCommand({
      TableName: this.table,
      Item: {
        ...this.key(userId, draft.id),
        status: { S: status },
        expiresAt: { N: String(draft.expiresAt) }, // the TTL attribute
        data: { S: JSON.stringify(draft) }
      }
    }));
  }

  async get(userId, id) {
    const { Item } = await this.db.send(new GetItemCommand({ TableName: this.table, Key: this.key(userId, id), ConsistentRead: true }));
    // TTL deletion can run late, so an expired draft is treated as gone right away
    if (!Item || Number(Item.expiresAt.N) <= nowSeconds()) return null;
    return { ...JSON.parse(Item.data.S), status: Item.status.S };
  }

  // Saves edits, only while the draft still exists, is not being saved, and has not expired.
  async replace(userId, draft) {
    try {
      await this.db.send(new UpdateItemCommand({
        TableName: this.table,
        Key: this.key(userId, draft.id),
        UpdateExpression: 'SET #data = :data',
        ConditionExpression: '#status = :draft AND expiresAt > :now',
        ExpressionAttributeNames: { '#data': 'data', '#status': 'status' },
        ExpressionAttributeValues: { ':data': { S: JSON.stringify(draft) }, ':draft': { S: 'draft' }, ':now': { N: String(nowSeconds()) } }
      }));
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  // The worker fills a queued draft: new content AND status, only if it is still "from"
  // ('reading'). A message delivered twice can't overwrite a draft the user is already editing.
  async fill(userId, draft, from, to) {
    try {
      await this.db.send(new UpdateItemCommand({
        TableName: this.table,
        Key: this.key(userId, draft.id),
        UpdateExpression: 'SET #data = :data, #status = :to',
        ConditionExpression: '#status = :from AND expiresAt > :now',
        ExpressionAttributeNames: { '#data': 'data', '#status': 'status' },
        ExpressionAttributeValues: {
          ':data': { S: JSON.stringify(draft) }, ':to': { S: to }, ':from': { S: from }, ':now': { N: String(nowSeconds()) }
        }
      }));
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  // Changes the status only if it is still "from". Two "confirm" clicks at the same moment:
  // only ONE can move it from 'draft' to 'saving', so the recipe is never saved twice.
  async setStatus(userId, id, from, to) {
    try {
      await this.db.send(new UpdateItemCommand({
        TableName: this.table,
        Key: this.key(userId, id),
        UpdateExpression: 'SET #status = :to',
        ConditionExpression: '#status = :from AND expiresAt > :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':to': { S: to }, ':from': { S: from }, ':now': { N: String(nowSeconds()) } }
      }));
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  async remove(userId, id) {
    await this.db.send(new DeleteItemCommand({ TableName: this.table, Key: this.key(userId, id) }));
  }
}

// ------------------------------------------------------------------------------- memory (PC / tests)
class MemoryDrafts {
  constructor() {
    this.items = new Map(); // "userId|id" -> { draft, status }
  }

  async put(userId, draft, status = 'draft') {
    this.items.set(`${userId}|${draft.id}`, { draft: structuredClone(draft), status });
  }

  async fill(userId, draft, from, to) {
    const item = this.items.get(`${userId}|${draft.id}`);
    if (!item || item.status !== from || item.draft.expiresAt <= nowSeconds()) return false;
    item.draft = structuredClone(draft);
    item.status = to;
    return true;
  }

  async get(userId, id) {
    const item = this.items.get(`${userId}|${id}`);
    if (!item || item.draft.expiresAt <= nowSeconds()) return null;
    return { ...structuredClone(item.draft), status: item.status };
  }

  async replace(userId, draft) {
    const item = this.items.get(`${userId}|${draft.id}`);
    if (!item || item.status !== 'draft' || item.draft.expiresAt <= nowSeconds()) return false;
    item.draft = structuredClone(draft);
    return true;
  }

  async setStatus(userId, id, from, to) {
    const item = this.items.get(`${userId}|${id}`);
    if (!item || item.status !== from || item.draft.expiresAt <= nowSeconds()) return false;
    item.status = to;
    return true;
  }

  async remove(userId, id) {
    this.items.delete(`${userId}|${id}`);
  }
}

let store = null;
function drafts() {
  if (!store) {
    if (config.importDraftsTable) {
      store = new DynamoDrafts(config.importDraftsTable);
    } else if (config.isProduction) {
      // in memory would break on Lambda (every copy has its own memory): refuse instead
      throw new AppError(503, 'IMPORT_UNAVAILABLE', 'Importing is not available right now.');
    } else {
      store = new MemoryDrafts();
    }
  }
  return store;
}

module.exports = { drafts, MemoryDrafts };
