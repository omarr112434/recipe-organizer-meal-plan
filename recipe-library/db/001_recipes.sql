-- Recipe Library schema (Neon Postgres, database "recipes"). Run as neondb_owner, never as recipes_app:
--   npm run db:recipes            (uses RECIPES_ADMIN_DATABASE_URL from backend/.env)
-- or paste it into the Neon SQL Editor with the "recipes" database selected. Safe to run again.
--
-- Defence in depth: the backend checks every rule first (with clear messages). The database checks
-- them AGAIN, so even a bug or an injected query in the backend cannot store bad data or read
-- another user's rows:
--
--   1. Row-Level Security   every table only shows/accepts rows whose user_id equals the user the
--                           backend set for this transaction (app.user_id). No user set = no rows.
--   2. Ownership in keys    links (recipe_tags, recipe_ingredients) point at (id, user_id), so a recipe
--                           can never be linked to another user's tag.
--   3. CHECK constraints    lengths, ranges, formats, https-only links, server-made photo names.
--   4. Limits in triggers   at most 500 recipes, 30 tags per user and 10 tags per recipe, counted
--                           under a per-user lock, so two requests at the same moment cannot pass it.
--   5. Generated columns    title_lower / name_lower are computed by Postgres itself (lower()),
--                           so the duplicate rules can never disagree with what the app sent.
--
-- Tables:
--   tags                one row per tag; the name is unique per user ("Dinner" = "dinner")
--   recipes             one row per recipe; user_id always comes from the login token
--   recipe_ingredients  the structured ingredients of a recipe (amount + unit + name + id)
--   recipe_tags         the many-to-many link Recipe <-> Tag

BEGIN;

-- ---------------------------------------------------------------------------------------------
-- helper functions (pinned search_path, so nobody can shadow pg_catalog functions)
-- ---------------------------------------------------------------------------------------------

-- the user this transaction acts for; NULL when the backend did not set one (then RLS shows nothing)
CREATE OR REPLACE FUNCTION app_user_id() RETURNS text
  LANGUAGE sql STABLE
  SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('app.user_id', true), '') $$;

-- steps: a JSON list of 1-30 strings, each 1-500 characters, no control characters except newline/tab
CREATE OR REPLACE FUNCTION recipe_steps_valid(steps jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog
  AS $$
    SELECT jsonb_typeof(steps) = 'array'
       AND jsonb_array_length(steps) BETWEEN 1 AND 30
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(steps) AS step
         WHERE jsonb_typeof(step) <> 'string'
            OR char_length(step #>> '{}') NOT BETWEEN 1 AND 500
            OR (step #>> '{}') ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]')
  $$;

-- ---------------------------------------------------------------------------------------------
-- tables
-- ---------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tags (
  id          uuid        PRIMARY KEY,
  user_id     text        NOT NULL,
  name        text        NOT NULL,
  name_lower  text        GENERATED ALWAYS AS (lower(name)) STORED,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tags_user_id_format  CHECK (user_id ~ '^[A-Za-z0-9_.@-]{1,128}$'),
  CONSTRAINT tags_name_length     CHECK (char_length(name) BETWEEN 1 AND 30 AND name = btrim(name)),
  CONSTRAINT tags_name_chars      CHECK (name ~ '^[[:alnum:] ]+$'),
  CONSTRAINT tags_unique_per_user UNIQUE (user_id, name_lower),
  CONSTRAINT tags_id_user         UNIQUE (id, user_id)
);

CREATE TABLE IF NOT EXISTS recipes (
  id          uuid        PRIMARY KEY,
  user_id     text        NOT NULL,
  title       text        NOT NULL,
  title_lower text        GENERATED ALWAYS AS (lower(title)) STORED,
  steps       jsonb       NOT NULL,
  notes       text        NOT NULL DEFAULT '',
  servings    smallint    NOT NULL,
  image_key   text,
  source_url  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  version     integer     NOT NULL DEFAULT 1,

  CONSTRAINT recipes_user_id_format CHECK (user_id ~ '^[A-Za-z0-9_.@-]{1,128}$'),
  CONSTRAINT recipes_title_length   CHECK (char_length(title) BETWEEN 3 AND 100 AND title = btrim(title)),
  CONSTRAINT recipes_title_chars    CHECK (title !~ '[[:cntrl:]]'),
  CONSTRAINT recipes_steps_valid    CHECK (recipe_steps_valid(steps)),
  CONSTRAINT recipes_notes_length   CHECK (char_length(notes) <= 1000),
  CONSTRAINT recipes_notes_chars    CHECK (notes !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'),
  CONSTRAINT recipes_servings       CHECK (servings BETWEEN 1 AND 20),
  CONSTRAINT recipes_source_https   CHECK (source_url IS NULL
                                           OR (source_url ~ '^https://[^\s/@]+' AND char_length(source_url) <= 500)),
  -- the photo can only be at the path the server makes: recipes/{user_id}/{id}.jpg|png|webp
  CONSTRAINT recipes_image_key      CHECK (image_key IS NULL
                                           OR image_key IN ('recipes/' || user_id || '/' || id::text || '.jpg',
                                                            'recipes/' || user_id || '/' || id::text || '.png',
                                                            'recipes/' || user_id || '/' || id::text || '.webp')),
  CONSTRAINT recipes_version        CHECK (version BETWEEN 1 AND 1000000),
  CONSTRAINT recipes_dates          CHECK (updated_at >= created_at),
  -- business rule: no two recipes with the same title (or from the same website) in one library
  CONSTRAINT recipes_unique_title   UNIQUE (user_id, title_lower),
  CONSTRAINT recipes_id_user        UNIQUE (id, user_id)
);

-- same source website only once per user (NULLs don't count)
CREATE UNIQUE INDEX IF NOT EXISTS recipes_unique_source ON recipes (user_id, source_url) WHERE source_url IS NOT NULL;

CREATE TABLE IF NOT EXISTS recipe_ingredients (
  recipe_id     uuid           NOT NULL,
  user_id       text           NOT NULL,
  position      smallint       NOT NULL,
  ingredient_id text           NOT NULL,
  name          text           NOT NULL,
  quantity      numeric(10, 2),          -- NULL = "to taste"
  unit          text           NOT NULL DEFAULT '',

  PRIMARY KEY (recipe_id, position),
  FOREIGN KEY (recipe_id, user_id) REFERENCES recipes (id, user_id) ON DELETE CASCADE,
  CONSTRAINT ingredients_position CHECK (position BETWEEN 0 AND 39),        -- at most 40 per recipe
  CONSTRAINT ingredients_id       CHECK (ingredient_id ~ '^ing-[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(ingredient_id) <= 64),
  CONSTRAINT ingredients_name     CHECK (char_length(name) BETWEEN 1 AND 60 AND name !~ '[[:cntrl:]<>]'),
  CONSTRAINT ingredients_quantity CHECK (quantity IS NULL OR (quantity > 0 AND quantity <= 10000)),
  CONSTRAINT ingredients_unit     CHECK (unit ~ '^[a-z ]{0,15}$')
);

CREATE INDEX IF NOT EXISTS recipe_ingredients_by_user ON recipe_ingredients (user_id, ingredient_id);

CREATE TABLE IF NOT EXISTS recipe_tags (
  recipe_id uuid NOT NULL,
  tag_id    uuid NOT NULL,
  user_id   text NOT NULL,

  PRIMARY KEY (recipe_id, tag_id),
  -- both sides must belong to the same user; deleting a recipe or a tag removes the link
  FOREIGN KEY (recipe_id, user_id) REFERENCES recipes (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id, user_id)    REFERENCES tags (id, user_id)    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS recipe_tags_by_tag ON recipe_tags (tag_id);

-- ---------------------------------------------------------------------------------------------
-- limits, counted under a per-user lock (no race between two requests at the same moment)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION enforce_recipe_limits() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
  DECLARE
    total integer;
  BEGIN
    IF TG_TABLE_NAME = 'tags' THEN
      PERFORM pg_advisory_xact_lock(hashtext('recipes.tags:' || NEW.user_id));
      SELECT count(*) INTO total FROM tags WHERE user_id = NEW.user_id;
      IF total >= 30 THEN
        RAISE EXCEPTION 'tag limit reached' USING ERRCODE = 'check_violation', CONSTRAINT = 'tags_per_user_limit';
      END IF;
    ELSIF TG_TABLE_NAME = 'recipes' THEN
      PERFORM pg_advisory_xact_lock(hashtext('recipes.recipes:' || NEW.user_id));
      SELECT count(*) INTO total FROM recipes WHERE user_id = NEW.user_id;
      IF total >= 500 THEN
        RAISE EXCEPTION 'recipe limit reached' USING ERRCODE = 'check_violation', CONSTRAINT = 'recipes_per_user_limit';
      END IF;
    ELSIF TG_TABLE_NAME = 'recipe_tags' THEN
      SELECT count(*) INTO total FROM recipe_tags WHERE recipe_id = NEW.recipe_id;
      IF total >= 10 THEN
        RAISE EXCEPTION 'tag per recipe limit reached' USING ERRCODE = 'check_violation', CONSTRAINT = 'tags_per_recipe_limit';
      END IF;
    END IF;
    RETURN NEW;
  END
  $$;

DROP TRIGGER IF EXISTS tags_limit ON tags;
CREATE TRIGGER tags_limit BEFORE INSERT ON tags FOR EACH ROW EXECUTE FUNCTION enforce_recipe_limits();
DROP TRIGGER IF EXISTS recipes_limit ON recipes;
CREATE TRIGGER recipes_limit BEFORE INSERT ON recipes FOR EACH ROW EXECUTE FUNCTION enforce_recipe_limits();
DROP TRIGGER IF EXISTS recipe_tags_limit ON recipe_tags;
CREATE TRIGGER recipe_tags_limit BEFORE INSERT ON recipe_tags FOR EACH ROW EXECUTE FUNCTION enforce_recipe_limits();

-- user_id and id can never be changed after a row is made (no moving a recipe to another user)
CREATE OR REPLACE FUNCTION forbid_owner_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
  AS $$
  BEGIN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'owner change refused' USING ERRCODE = 'check_violation', CONSTRAINT = 'owner_is_fixed';
    END IF;
    RETURN NEW;
  END
  $$;

DROP TRIGGER IF EXISTS recipes_owner_fixed ON recipes;
CREATE TRIGGER recipes_owner_fixed BEFORE UPDATE ON recipes FOR EACH ROW EXECUTE FUNCTION forbid_owner_change();
DROP TRIGGER IF EXISTS tags_owner_fixed ON tags;
CREATE TRIGGER tags_owner_fixed BEFORE UPDATE ON tags FOR EACH ROW EXECUTE FUNCTION forbid_owner_change();

-- ---------------------------------------------------------------------------------------------
-- Row-Level Security: a user only ever sees and writes their own rows, even if a query forgets
-- the "WHERE user_id = ..." (FORCE applies it to the table owner too)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE tags               ENABLE ROW LEVEL SECURITY;
ALTER TABLE recipes            ENABLE ROW LEVEL SECURITY;
ALTER TABLE recipe_ingredients ENABLE ROW LEVEL SECURITY;
ALTER TABLE recipe_tags        ENABLE ROW LEVEL SECURITY;
ALTER TABLE tags               FORCE ROW LEVEL SECURITY;
ALTER TABLE recipes            FORCE ROW LEVEL SECURITY;
ALTER TABLE recipe_ingredients FORCE ROW LEVEL SECURITY;
ALTER TABLE recipe_tags        FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS own_rows ON tags;
DROP POLICY IF EXISTS own_rows ON recipes;
DROP POLICY IF EXISTS own_rows ON recipe_ingredients;
DROP POLICY IF EXISTS own_rows ON recipe_tags;
CREATE POLICY own_rows ON tags               USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
CREATE POLICY own_rows ON recipes            USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
CREATE POLICY own_rows ON recipe_ingredients USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());
CREATE POLICY own_rows ON recipe_tags        USING (user_id = app_user_id()) WITH CHECK (user_id = app_user_id());

-- functions are not for calling directly
REVOKE ALL ON FUNCTION enforce_recipe_limits() FROM PUBLIC;
REVOKE ALL ON FUNCTION forbid_owner_change() FROM PUBLIC;
-- the two helpers are only for recipes_app (granted in neon-setup.sql), not for every role
REVOKE ALL ON FUNCTION app_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION recipe_steps_valid(jsonb) FROM PUBLIC;

COMMIT;
