// One-time upgrade: encrypt notes that were saved before notes encryption existed, then make the
// database check "notes are encrypted or empty" apply to EVERY row.
//   cd backend && npm run db:encrypt-notes
// Uses the owner (recipe-library/.env) and the KMS key (RECIPE_NOTES_KEY_ID, Floci/AWS from backend/.env).
// Safe to run again: rows that are already encrypted are skipped. Note texts are never printed.
const need = require('../backend/packages');
const path = require('node:path');
const { Client } = need('pg');
need('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const recipesConfig = require('../backend/config');
const { createNotesCrypto, createKms, isEncrypted } = require('../backend/notesCrypto');

async function main() {
  const url = process.env.RECIPES_ADMIN_DATABASE_URL;
  if (!url) {
    console.error('Set RECIPES_ADMIN_DATABASE_URL in recipe-library/.env first.');
    process.exit(1);
  }
  const notes = createNotesCrypto({ kms: createKms({ aws: recipesConfig.aws, keyId: recipesConfig.notesKeyId, need }) });
  const db = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await db.connect();
  try {
    const { rows } = await db.query("SELECT id, user_id, notes FROM recipes WHERE notes <> '' AND notes NOT LIKE 'kms:v1:%'");
    let done = 0;
    for (const row of rows) {
      const sealed = await notes.encrypt(row.notes, { userId: row.user_id, recipeId: row.id });
      if (!isEncrypted(sealed)) throw new Error('encryption did not produce the expected format');
      await db.query('UPDATE recipes SET notes = $1 WHERE id = $2 AND notes = $3', [sealed, row.id, row.notes]);
      done += 1;
    }
    await db.query('ALTER TABLE recipes VALIDATE CONSTRAINT recipes_notes_encrypted');
    const left = await db.query("SELECT count(*)::int AS n FROM recipes WHERE notes <> '' AND notes NOT LIKE 'kms:v1:%'");
    console.log(`Encrypted ${done} old note(s). Plain-text notes left: ${left.rows[0].n}. Rule "notes are encrypted or empty" now checks every row.`);
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  console.error(`Failed: ${error.name}: ${error.message}`);
  process.exit(1);
});
