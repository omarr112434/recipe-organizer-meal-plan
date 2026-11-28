// Creates the Recipe Library tables on Neon:   npm run db:recipes
// Uses RECIPES_ADMIN_DATABASE_URL (the owner, neondb_owner) from recipe-library/.env, never recipes_app:
// the app user may only read and write rows, not create tables. The owner URL is NOT in backend/.env,
// because docker compose hands that file to the API and to the auth deploy container (least privilege).
const need = require('../backend/packages'); // the API's installed packages (backend/node_modules)
const fs = require('node:fs');
const path = require('node:path');
const { Client } = need('pg');
need('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true }); // recipe-library/.env

async function main() {
  const url = process.env.RECIPES_ADMIN_DATABASE_URL || '';
  if (!url) {
    console.error('Set RECIPES_ADMIN_DATABASE_URL in recipe-library/.env (owner connection string of the "recipes" database).');
    process.exit(1);
  }
  // every NNN_name.sql file in order (001 tables, 002 photo link, ...); each one is safe to run again
  const files = fs.readdirSync(__dirname).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort();
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    for (const file of files) {
      await client.query(fs.readFileSync(path.join(__dirname, file), 'utf8'));
      console.log(`ran ${file}`);
    }
    const { rows } = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('tags','recipes','recipe_ingredients','recipe_tags','recipe_shares') ORDER BY 1"
    );
    console.log(`Recipe Library tables ready: ${rows.map((row) => row.table_name).join(', ')}`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`Migration failed: ${error.message}`); // the connection string is never printed
  process.exit(1);
});
