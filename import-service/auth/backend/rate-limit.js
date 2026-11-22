// Per-IP rate limits for the auth and admin routes.
// On Lambda every copy of the function has its OWN memory, so a counter in memory would let an
// attacker get 20 tries from each copy. When RATE_LIMIT_TABLE is set, the counters live in one
// DynamoDB table shared by all copies. Each counter deletes itself after its window (TTL).
const { rateLimit } = require('express-rate-limit');
const { DynamoDBClient, UpdateItemCommand, DeleteItemCommand } = require('@aws-sdk/client-dynamodb');
const config = require('../../src/shared/config');
const { securityEvent } = require('./security-log');

class DynamoStore {
  constructor(name) {
    this.name = name;
    this.db = new DynamoDBClient({ region: config.aws.region, endpoint: config.aws.endpoint });
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  // one counter per route + IP + time window, e.g. "login|203.0.113.7|1795250"
  keyFor(key) {
    const window = Math.floor(Date.now() / this.windowMs);
    return { id: `${this.name}|${key}|${window}`, resetTime: new Date((window + 1) * this.windowMs) };
  }

  async increment(key) {
    const { id, resetTime } = this.keyFor(key);
    const result = await this.db.send(new UpdateItemCommand({
      TableName: config.rateLimitTable,
      Key: { id: { S: id } },
      UpdateExpression: 'ADD hits :one SET expiresAt = if_not_exists(expiresAt, :ttl)',
      ExpressionAttributeValues: {
        ':one': { N: '1' },
        ':ttl': { N: String(Math.ceil(resetTime.getTime() / 1000) + 60) }
      },
      ReturnValues: 'UPDATED_NEW'
    }));
    return { totalHits: Number(result.Attributes.hits.N), resetTime };
  }

  async decrement(key) {
    const { id } = this.keyFor(key);
    await this.db.send(new UpdateItemCommand({
      TableName: config.rateLimitTable,
      Key: { id: { S: id } },
      UpdateExpression: 'ADD hits :minus',
      ExpressionAttributeValues: { ':minus': { N: '-1' } }
    }));
  }

  async resetKey(key) {
    await this.db.send(new DeleteItemCommand({ TableName: config.rateLimitTable, Key: { id: { S: this.keyFor(key).id } } }));
  }
}

// limit('login', 20, 15) = at most 20 requests per IP every 15 minutes on this route.
function limit(name, max, minutes) {
  return rateLimit({
    windowMs: minutes * 60 * 1000,
    limit: max,
    // No RateLimit headers: they would tell an attacker exactly how many tries are left.
    // Only a blocked request is told when to come back (Retry-After, below).
    standardHeaders: false,
    legacyHeaders: false,
    store: config.rateLimitTable ? new DynamoStore(name) : undefined, // undefined = in memory (PC)
    passOnStoreError: false, // if the counter table is down, refuse rather than allow unlimited tries
    // req.ip is already the checked client address (see the IP step in src/app.js), so the
    // library's own X-Forwarded-For checks are not needed.
    validate: { xForwardedForHeader: false, trustProxy: false },
    handler: (req, res) => {
      securityEvent('rate_limited', { route: name, ip: req.ip });
      const reset = req.rateLimit && req.rateLimit.resetTime;
      const seconds = reset ? Math.max(1, Math.ceil((new Date(reset).getTime() - Date.now()) / 1000)) : minutes * 60;
      res.set('Retry-After', String(seconds));
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' } });
    }
  });
}

module.exports = { limit };
