-- One-time Neon setup for the Recipe Library (same pattern as import-service/db/neon-setup.sql).
-- Neon project: team07-recipe-library, database: recipes.
--
--   neondb_owner  (made by Neon)   creates the tables (001_recipes.sql). Never used by the API.
--   recipes_app   (made below)     the API's user: read/write ROWS in "recipes" only (least privilege).
--
-- What recipes_app can NOT do, even after a bug or an SQL injection in the backend:
--   - create, change or drop tables, functions or roles  (no CREATE on the schema, not the owner)
--   - switch off Row-Level Security                       (not the owner, no BYPASSRLS)
--   - read another user's rows                            (RLS policies in 001_recipes.sql)
--   - make temporary tables, or connect to other databases
--   - run a slow query for long or hold locks             (statement_timeout, lock_timeout)
--   - open many connections                               (CONNECTION LIMIT 10)
--
-- Create recipes_app with SQL as shown, NOT in the Neon console (console roles join neon_superuser).
-- The password never goes in this file: type a random one in place of <...> only in the SQL Editor
--   node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
-- and put the connection string in backend/.env as RECIPES_DATABASE_URL (never commit it).

-- STEP A, database "recipes", as neondb_owner: the app user
CREATE ROLE recipes_app WITH LOGIN PASSWORD '<recipes_app password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10;
ALTER ROLE recipes_app SET statement_timeout = '5s';
ALTER ROLE recipes_app SET lock_timeout = '2s';
ALTER ROLE recipes_app SET idle_in_transaction_session_timeout = '10s';

-- STEP B: only recipes_app may connect, and it cannot make temporary tables
REVOKE ALL ON DATABASE recipes FROM PUBLIC;
GRANT CONNECT ON DATABASE recipes TO recipes_app;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO recipes_app;

-- STEP C: create the tables (run 001_recipes.sql, or `npm run db:recipes`), then: rows only
GRANT SELECT, INSERT, UPDATE, DELETE ON tags, recipes, recipe_ingredients, recipe_tags TO recipes_app;
-- the id columns and owners can't be changed (also refused by a trigger); generated columns can't be written
REVOKE UPDATE ON recipes, tags FROM recipes_app;
GRANT UPDATE (title, steps, notes, servings, image_key, source_url, updated_at, version) ON recipes TO recipes_app;
GRANT UPDATE (name) ON tags TO recipes_app;
REVOKE UPDATE ON recipe_ingredients, recipe_tags FROM recipes_app;   -- these are replaced, never edited
GRANT EXECUTE ON FUNCTION app_user_id(), recipe_steps_valid(jsonb) TO recipes_app;
-- share links: make, list and delete links; the only change allowed is "revoke"; opening a link
-- (no login) goes only through open_shared_recipe(), never by reading the table
GRANT SELECT, INSERT, DELETE ON recipe_shares TO recipes_app;
GRANT UPDATE (revoked_at) ON recipe_shares TO recipes_app;
GRANT EXECUTE ON FUNCTION open_shared_recipe(text) TO recipes_app;
