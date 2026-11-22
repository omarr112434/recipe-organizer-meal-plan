// Private recipe notes are encrypted before they reach the database ("envelope encryption", the
// standard AWS KMS pattern):
//
//   save:  KMS GenerateDataKey -> a fresh 256-bit key + the same key locked by the KMS master key.
//          The note is encrypted with AES-256-GCM using that key; only the LOCKED key is stored with it.
//          Stored: kms:v1:<locked key>:<iv>:<auth tag>:<ciphertext>   (all base64)
//   read:  KMS Decrypt(locked key) -> the key -> AES-256-GCM decrypt (which also detects any change).
//
// The encryption context {app, user, recipe} is part of both the KMS call and the AES "additional data":
// a note copied into another user's or recipe's row can no longer be opened. A stolen database dump holds
// only ciphertext; the master key never leaves KMS, and only the Lambda's IAM role may use it.
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { AppError } = require('../../backend/services/errors');
const logger = require('../../backend/logger');

const PREFIX = 'kms:v1:';
const FORMAT = /^kms:v1:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/;

const unavailable = () => new AppError(503, 'ENCRYPTION_UNAVAILABLE', 'The encryption service is not reachable. Please try again in a moment.');

function isEncrypted(value) {
  return typeof value === 'string' && FORMAT.test(value);
}

// kms: { generateDataKey(context) -> { plaintext: Buffer, locked: Buffer }, decrypt(locked, context) -> Buffer }
function createNotesCrypto({ kms, cacheSize = 500, cacheMs = 5 * 60 * 1000 }) {
  // Opened data keys are kept a few minutes (scalability: a popular recipe does not call KMS on every read).
  const cache = new Map(); // locked key (base64) + context -> { key, until }

  const contextOf = ({ userId, recipeId }) => ({ app: 'recipe-notes', user: String(userId), recipe: String(recipeId) });
  const aadOf = (context) => Buffer.from(`${context.app}|${context.user}|${context.recipe}`, 'utf8');

  async function encrypt(text, ids) {
    if (text === '' || text === null || text === undefined) return '';
    const context = contextOf(ids);
    let dataKey;
    try {
      dataKey = await kms.generateDataKey(context);
    } catch (error) {
      logger.error('notes encryption failed', { event: 'kms_error', action: 'encrypt', reason: error.name });
      throw unavailable(); // never fall back to storing the note in plain text
    }
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', dataKey.plaintext, iv);
      cipher.setAAD(aadOf(context));
      const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return PREFIX + [dataKey.locked, iv, cipher.getAuthTag(), ciphertext].map((part) => Buffer.from(part).toString('base64')).join(':');
    } finally {
      dataKey.plaintext.fill(0); // do not keep the key in memory longer than needed
    }
  }

  async function openKey(lockedB64, context) {
    const cacheKey = `${lockedB64}|${context.user}|${context.recipe}`;
    const hit = cache.get(cacheKey);
    if (hit && hit.until > Date.now()) return hit.key;
    let key;
    try {
      key = await kms.decrypt(Buffer.from(lockedB64, 'base64'), context);
    } catch (error) {
      if (error.name === 'InvalidCiphertextException') return null; // wrong user/recipe: cannot be opened
      logger.error('notes decryption failed', { event: 'kms_error', action: 'decrypt', reason: error.name });
      throw unavailable();
    }
    if (cache.size >= cacheSize) cache.delete(cache.keys().next().value);
    cache.set(cacheKey, { key, until: Date.now() + cacheMs });
    return key;
  }

  async function decrypt(stored, ids) {
    if (stored === '' || stored === null || stored === undefined) return '';
    const match = FORMAT.exec(stored);
    if (!match) {
      // only possible for rows written before encryption existed (db/encrypt-existing-notes.js fixes them)
      logger.warn('plain-text note found', { event: 'notes_not_encrypted', recipe: ids.recipeId });
      return stored;
    }
    const context = contextOf(ids);
    const [, lockedB64, ivB64, tagB64, dataB64] = match;
    const key = await openKey(lockedB64, context);
    try {
      if (!key) throw new Error('key refused');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAAD(aadOf(context));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      // changed ciphertext, or a note moved to another user's/recipe's row
      logger.error('note failed its integrity check', { event: 'notes_tampered', recipe: ids.recipeId });
      return '';
    }
  }

  return { encrypt, decrypt, isEncrypted };
}

// The real KMS (Floci locally, AWS in production). Key id: RECIPE_NOTES_KEY_ID (an alias is fine).
function createKms({ aws, keyId, need }) {
  const { KMSClient, GenerateDataKeyCommand, DecryptCommand } = need('@aws-sdk/client-kms');
  const client = new KMSClient({ region: aws.region, endpoint: aws.endpoint, ...(aws.credentials ? { credentials: aws.credentials } : {}) });
  return {
    async generateDataKey(context) {
      const result = await client.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: context }));
      return { plaintext: Buffer.from(result.Plaintext), locked: Buffer.from(result.CiphertextBlob) };
    },
    async decrypt(locked, context) {
      const result = await client.send(new DecryptCommand({ CiphertextBlob: locked, EncryptionContext: context, KeyId: keyId }));
      return Buffer.from(result.Plaintext);
    }
  };
}

module.exports = { createNotesCrypto, createKms, isEncrypted, PREFIX };
