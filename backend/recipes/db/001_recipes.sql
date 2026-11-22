-- Recipe Library schema (Neon Postgres, database "recipes"). Run as neondb_owner, never as recipes_app:
--   npm run db:recipes            (uses RECIPES_ADMIN_DATABASE_URL from backend/.env)
-- or paste it into the Neon SQL Editor with the "recipes" database selected.
--
-- The backend checks every rule first (with clear messages). These constraints are the last line
-- of defence: even with a bug in the backend, bad data cannot be stored.
--
-- Tables:
--   tags                one row per tag; the name is unique per user ("Dinner" = "dinner")
--   recipes             one row per recipe; user_id always comes from the login token
--   recipe_ingredients  the structured ingredients of a recipe (amount + unit + name + id)
--   recipe_tags         the many-to-many link Recipe <-> Tag
--
-- Ownership is built into the keys: recipe_tags points at (tag_id, user_id) and (recipe_id, user_id),
-- so a recipe can never be linked to another user's tag, even if the backend forgot to check.

BEGIN;

CREATE TABLE IF NOT EXISTS tags (
  id          uuid        PRIMARY KEY,
  user_id     text        NOT NULL,
  name        text        NOT NULL,
  name_lower  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tags_user_id_format  CHECK (char_length(user_id) BETWEEN 1 AND 128),
  CONSTRAINT tags_name_length     CHECK (char_length(name) BETWEEN 1 AND 30 AND name = btrim(name)),
  CONSTRAINT tags_name_chars      CHECK (name ~ '^[[:alnum:] ]+$'),
  CONSTRAINT tags_name_lower      CHECK (name_lower = lower(name)),
  CONSTRAINT tags_unique_per_user UNIQUE (user_id, name_lower),
  CONSTRAINT tags_id_user         UNIQUE (id, user_id)
);

CREATE TABLE IF NOT EXISTS recipes (
  id          uuid        PRIMARY KEY,
  user_id     text        NOT NULL,
  title       text        NOT NULL,
  title_lower text        NOT NULL,
  steps       jsonb       NOT NULL,
  notes       text        NOT NULL DEFAULT '',
  servings    smallint    NOT NULL,
  image_key   text,
  source_url  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  version     integer     NOT NULL DEFAULT 1,

  CONSTRAINT recipes_user_id_format CHECK (char_length(user_id) BETWEEN 1 AND 128),
  CONSTRAINT recipes_title_length   CHECK (char_length(title) BETWEEN 3 AND 100),
  CONSTRAINT recipes_title_lower    CHECK (title_lower = lower(title)),
  CONSTRAINT recipes_steps_list     CHECK (jsonb_typeof(steps) = 'array'
                                           AND jsonb_array_length(steps) BETWEEN 1 AND 30),
  CONSTRAINT recipes_notes_length   CHECK (char_length(notes) <= 1000),
  CONSTRAINT recipes_servings       CHECK (servings BETWEEN 1 AND 20),
  CONSTRAINT recipes_source_https   CHECK (source_url IS NULL
                                           OR (source_url LIKE 'https://%' AND char_length(source_url) <= 500)),
  -- the photo can only be at the path the server makes: recipes/{user_id}/{id}.jpg|png|webp
  CONSTRAINT recipes_image_key      CHECK (image_key IS NULL
                                           OR image_key IN ('recipes/' || user_id || '/' || id || '.jpg',
                                                            'recipes/' || user_id || '/' || id || '.png',
                                                            'recipes/' || user_id || '/' || id || '.webp')),
  CONSTRAINT recipes_version        CHECK (version >= 1),
  -- business rule: no two recipes with the same title (or from the same website) in one library
  CONSTRAINT recipes_unique_title   UNIQUE (user_id, title_lower),
  CONSTRAINT recipes_id_user        UNIQUE (id, user_id)
);

-- same source website only once per user (NULLs don't count)
CREATE UNIQUE INDEX IF NOT EXISTS recipes_unique_source ON recipes (user_id, source_url) WHERE source_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS recipes_by_user_title ON recipes (user_id, title_lower);

CREATE TABLE IF NOT EXISTS recipe_ingredients (
  recipe_id     uuid     NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  position      smallint NOT NULL,
  ingredient_id text     NOT NULL,
  name          text     NOT NULL,
  quantity      numeric(10, 2),          -- NULL = "to taste"
  unit          text     NOT NULL DEFAULT '',

  PRIMARY KEY (recipe_id, position),
  CONSTRAINT ingredients_position CHECK (position BETWEEN 0 AND 39),
  CONSTRAINT ingredients_id       CHECK (ingredient_id ~ '^ing-[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(ingredient_id) <= 64),
  CONSTRAINT ingredients_name     CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT ingredients_quantity CHECK (quantity IS NULL OR (quantity > 0 AND quantity <= 10000)),
  CONSTRAINT ingredients_unit     CHECK (unit ~ '^[a-z ]{0,15}$')
);

CREATE INDEX IF NOT EXISTS recipe_ingredients_search ON recipe_ingredients (ingredient_id);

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

COMMIT;
