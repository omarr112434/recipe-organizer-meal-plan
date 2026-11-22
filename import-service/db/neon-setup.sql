-- One-time Neon setup: two databases, each reached by its own least-privilege app user.
--
-- Who does what:
--   neondb_owner     (made by Neon)  creates the tables (migrations). Never used by the API.
--   auth_app         (made below)    the auth API's user: read/write rows in "auth" only.
--   ingredients_app  (made below)    the import API's user: read/write rows in "ingredients" only.
--
-- Why two databases and two users?
--   A bug or SQL injection in the import code runs as ingredients_app, which cannot even connect
--   to "auth", so password hashes and refresh tokens are out of its reach.
--
-- IMPORTANT (Neon): create auth_app and ingredients_app with SQL as shown, NOT in the console.
-- Roles made in the Neon console join neon_superuser (can create roles/databases, bypass RLS).
-- Roles made with CREATE ROLE get no such powers, which is what least privilege needs.
--
-- Passwords never go in this file. Type a long random one in place of <...> in the SQL Editor
-- only (e.g. node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"),
-- then put it in import-service/.env (and later in AWS Secrets Manager).

-- ============================================================================================
-- STEP A (Neon console): Databases > New database: "auth" and "ingredients", owner neondb_owner
-- ============================================================================================

-- ============================================================================================
-- STEP B: SQL Editor, database "neondb", as neondb_owner: create the two app users
-- ============================================================================================
CREATE ROLE auth_app        WITH LOGIN PASSWORD '<auth_app password>'        NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 10;
CREATE ROLE ingredients_app WITH LOGIN PASSWORD '<ingredients_app password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 10;

-- a runaway or injected query is stopped, not left running
ALTER ROLE auth_app        SET statement_timeout = '5s';
ALTER ROLE auth_app        SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE ingredients_app SET statement_timeout = '5s';
ALTER ROLE ingredients_app SET idle_in_transaction_session_timeout = '10s';

-- nobody connects to a database unless allowed below
REVOKE ALL ON DATABASE auth        FROM PUBLIC;
REVOKE ALL ON DATABASE ingredients FROM PUBLIC;
REVOKE ALL ON DATABASE neondb      FROM PUBLIC;   -- the default database: app users don't need it
GRANT CONNECT ON DATABASE auth        TO auth_app;
GRANT CONNECT ON DATABASE ingredients TO ingredients_app;

-- ============================================================================================
-- STEP C: switch the SQL Editor to database "auth" (still neondb_owner)
-- ============================================================================================
REVOKE ALL ON SCHEMA public FROM PUBLIC;          -- nobody may create objects in public
GRANT USAGE ON SCHEMA public TO auth_app;         -- the app may use tables, never create/alter/drop

-- every table neondb_owner creates later: rows only (no TRUNCATE, DROP, ALTER, REFERENCES, TRIGGER)
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO auth_app;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO auth_app;

-- ============================================================================================
-- STEP D: switch the SQL Editor to database "ingredients" (still neondb_owner)
-- ============================================================================================
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ingredients_app;

ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ingredients_app;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ingredients_app;

-- fuzzy ingredient matching ("onions" -> "Onion") for the normalizer (step 2)
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ============================================================================================
-- STEP E: check. Expected: each app user can connect ONLY to its own database,
-- is not a superuser / neon_superuser, and cannot create tables (run in each database).
-- ============================================================================================
SELECT r.rolname,
       has_database_privilege(r.rolname, 'auth', 'CONNECT')        AS can_connect_auth,
       has_database_privilege(r.rolname, 'ingredients', 'CONNECT') AS can_connect_ingredients,
       has_database_privilege(r.rolname, 'neondb', 'CONNECT')      AS can_connect_neondb,
       r.rolsuper, r.rolcreatedb, r.rolcreaterole,
       pg_has_role(r.rolname, 'neon_superuser', 'MEMBER')          AS is_neon_superuser,
       has_schema_privilege(r.rolname, 'public', 'CREATE')         AS can_create_tables_here
FROM pg_roles r
WHERE r.rolname IN ('auth_app', 'ingredients_app');
-- Verified on 2026-11-21: auth_app -> auth only, ingredients_app -> ingredients only,
-- no superuser rights, no CREATE on public, 5s statement timeout, connection limit 10.
