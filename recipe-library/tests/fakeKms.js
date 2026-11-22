// A pretend KMS for the tests, with the same behaviour as the real one:
//   generateDataKey(context) -> a fresh key + that key locked (AES-GCM) with a master key bound to the context
//   decrypt(locked, context) -> the key, or InvalidCiphertextException if the context or the bytes differ
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { createNotesCrypto } = require('../backend/notesCrypto');

function createFakeKms() {
  const master = randomBytes(32);
  const aad = (context) => Buffer.from(JSON.stringify(Object.entries(context).sort()));
  const calls = { generateDataKey: 0, decrypt: 0 };
  return {
    calls,
    async generateDataKey(context) {
      calls.generateDataKey += 1;
      const plaintext = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(aad(context));
      const locked = Buffer.concat([iv, Buffer.concat([cipher.update(plaintext), cipher.final()]), cipher.getAuthTag()]);
      return { plaintext: Buffer.from(plaintext), locked };
    },
    async decrypt(locked, context) {
      calls.decrypt += 1;
      try {
        const decipher = createDecipheriv('aes-256-gcm', master, locked.subarray(0, 12));
        decipher.setAAD(aad(context));
        decipher.setAuthTag(locked.subarray(locked.length - 16));
        return Buffer.concat([decipher.update(locked.subarray(12, locked.length - 16)), decipher.final()]);
      } catch {
        throw Object.assign(new Error('bad ciphertext'), { name: 'InvalidCiphertextException' });
      }
    }
  };
}

const testNotes = (kms = createFakeKms()) => createNotesCrypto({ kms });

module.exports = { createFakeKms, testNotes };
