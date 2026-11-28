-- Ingredients database schema (database "ingredients"). Run as neondb_owner, never as ingredients_app.
-- This is the dictionary that turns messy ingredient text ("1 1/2 cups chopped onions") into one clean,
-- shared shape, so the shopping list can add the same ingredient up across recipes.
-- The database is the LAST line of defence: these rules hold even if the backend has a bug.

BEGIN;

-- ---------------------------------------------------------------------------------------------
-- units: the units we understand. Numbers are the SAME as the Meal Plan service
-- (backend/services/ingredientMerge.js), so both sides convert identically.
--   kind 'weight' -> to_base is grams, 'volume' -> millilitres, 'count' -> pieces, 'other' -> no conversion
--   code '' (empty) = a plain count ("2 eggs"), exactly like the Meal Plan service.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE units (
  code      text    PRIMARY KEY,
  kind      text    NOT NULL,
  to_base   numeric,
  spellings text[]  NOT NULL DEFAULT '{}',

  CONSTRAINT units_code_format   CHECK (code ~ '^[a-z]{0,10}$'),
  CONSTRAINT units_kind_allowed  CHECK (kind IN ('weight', 'volume', 'count', 'other')),
  -- weight/volume/count must say how to convert; 'other' (clove, can, pinch...) must not
  CONSTRAINT units_base_matches  CHECK ((kind = 'other') = (to_base IS NULL)),
  CONSTRAINT units_base_positive CHECK (to_base IS NULL OR to_base > 0),
  CONSTRAINT units_spellings_max CHECK (cardinality(spellings) <= 20)
);

-- ---------------------------------------------------------------------------------------------
-- ingredients: one row per real ingredient. The id is a readable slug ("ing-onion") that never
-- changes, because recipes and shopping lists store it.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ingredients (
  id           text        PRIMARY KEY,
  name         text        NOT NULL,
  default_unit text        NOT NULL REFERENCES units (code),
  category     text        NOT NULL DEFAULT 'other',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ingredients_id_format   CHECK (id ~ '^ing-[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(id) <= 64),
  CONSTRAINT ingredients_name_format CHECK (name = btrim(name)
                                            AND char_length(name) BETWEEN 2 AND 60
                                            AND name ~ '^[A-Za-z][A-Za-z '' -]*$'),
  CONSTRAINT ingredients_category    CHECK (category IN
    ('vegetable', 'fruit', 'meat', 'fish', 'dairy', 'egg', 'grain', 'pasta', 'bread', 'legume',
     'nut', 'herb', 'spice', 'oil', 'sauce', 'baking', 'sweetener', 'drink', 'other'))
);
-- "Onion" and "onion" are the same ingredient
CREATE UNIQUE INDEX ingredients_name_unique ON ingredients (lower(name));
-- fast "looks like" search for the normalizer ("onoins" -> Onion), uses pg_trgm
CREATE INDEX ingredients_name_trgm ON ingredients USING gin (lower(name) gin_trgm_ops);

-- ---------------------------------------------------------------------------------------------
-- ingredient_aliases: other ways people write an ingredient ("onions", "red onion" -> Onion).
-- One alias points to exactly ONE ingredient, so the result is never ambiguous.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ingredient_aliases (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ingredient_id text NOT NULL REFERENCES ingredients (id) ON DELETE CASCADE ON UPDATE CASCADE,
  alias         text NOT NULL,

  CONSTRAINT aliases_format CHECK (alias = lower(btrim(alias))
                                   AND char_length(alias) BETWEEN 2 AND 60
                                   AND alias ~ '^[a-z][a-z '' -]*$')
);
CREATE UNIQUE INDEX aliases_alias_unique ON ingredient_aliases (alias);
CREATE INDEX aliases_ingredient ON ingredient_aliases (ingredient_id);
CREATE INDEX aliases_trgm ON ingredient_aliases USING gin (alias gin_trgm_ops);

-- ---------------------------------------------------------------------------------------------
-- import_log: every import attempt (for the "5 imports per hour" limit and as security evidence).
-- Only the website NAME is kept (e.g. "www.allrecipes.com"), never the full link.
-- Append-only for the app: ingredients_app may add rows but never edit or delete them (see below).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE import_log (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    text        NOT NULL,
  url_host   text,
  status     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT import_log_user   CHECK (char_length(user_id) BETWEEN 1 AND 128),
  CONSTRAINT import_log_host   CHECK (url_host IS NULL
                                      OR (char_length(url_host) <= 253 AND url_host ~ '^[a-z0-9.-]+$')),
  CONSTRAINT import_log_status CHECK (status IN ('ok', 'failed', 'blocked', 'limited', 'invalid', 'cached'))
);
CREATE INDEX import_log_user_time ON import_log (user_id, created_at DESC);

-- keep ingredients.updated_at right without trusting the backend
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER ingredients_updated_at BEFORE UPDATE ON ingredients
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------------------------
-- Rights for the API user (default privileges already gave SELECT/INSERT/UPDATE/DELETE)
-- ---------------------------------------------------------------------------------------------
-- units are fixed reference data: the app may only READ them
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON units FROM ingredients_app;
-- the import log is append-only: a compromised API cannot hide what it did
REVOKE UPDATE, DELETE, TRUNCATE ON import_log FROM ingredients_app;
-- no wiping whole tables
REVOKE TRUNCATE ON ingredients, ingredient_aliases FROM ingredients_app;
-- the API never needs to run or change the trigger function
REVOKE ALL ON FUNCTION set_updated_at() FROM PUBLIC;

COMMIT;
