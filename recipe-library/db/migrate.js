// Creates the Recipe Library tables on Neon:   npm run db:recipes
// Uses RECIPES_ADMIN_DATABASE_URL (the owner, neondb_owner) from backend/.env, never recipes_app:
// the app user may only read and write rows, not create tables.
const need = require('../backend/packages'); // the API's installed packages (backend/node_modules)
const fs = require('node:fs');
const path = require('node:path');
const { Client } = need('pg');
const recipesConfig = require('../backend/config');

async function main() {
  const url = recipesConfig.adminDatabaseUrl;
  if (!url) {
    console.error('Set RECIPES_ADMIN_DATABASE_URL in backend/.env (owner connection string of the "recipes" database).');
    process.exit(1);
  }
  const sql = fs.readFileSync(path.join(__dirname, '001_recipes.sql'), 'utf8');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    await client.query(sql);
    const { rows } = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('tags','recipes','recipe_ingredients','recipe_tags') ORDER BY 1"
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
