-- One-time Neon setup for the Recipe Library (same pattern as import-service/db/neon-setup.sql).
--
--   neondb_owner  (made by Neon)   creates the tables (001_recipes.sql). Never used by the API.
--   recipes_app   (made below)     the API's user: read/write rows in "recipes" only (least privilege).
--
-- recipes_app cannot connect to "auth" or "ingredients", so a bug or SQL injection in the recipe code
-- cannot reach password hashes or the ingredient dictionary.
--
-- Create recipes_app with SQL as shown, NOT in the Neon console (console roles join neon_superuser).
-- The password never goes in this file: type a random one in place of <...> in the SQL Editor only
--   node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
-- and put the connection string in backend/.env as RECIPES_DATABASE_URL (never commit it).

-- STEP A (Neon console): Databases > New database: "recipes", owner neondb_owner

-- STEP B: SQL Editor, database "neondb", as neondb_owner
CREATE ROLE recipes_app WITH LOGIN PASSWORD '<recipes_app password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 10;
ALTER ROLE recipes_app SET statement_timeout = '5s';
ALTER ROLE recipes_app SET idle_in_transaction_session_timeout = '10s';

REVOKE ALL ON DATABASE recipes FROM PUBLIC;
GRANT CONNECT ON DATABASE recipes TO recipes_app;

-- STEP C: switch the SQL Editor to database "recipes" (still neondb_owner)
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO recipes_app;

-- rows only: no TRUNCATE, DROP, ALTER, REFERENCES or TRIGGER
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO recipes_app;

-- STEP D: create the tables: run 001_recipes.sql here (or `npm run db:recipes`).
-- If the tables were created before STEP C, grant on them once:
GRANT SELECT, INSERT, UPDATE, DELETE ON tags, recipes, recipe_ingredients, recipe_tags TO recipes_app;
