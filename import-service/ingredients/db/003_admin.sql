-- Step 2c: rules for the admin dictionary. Run as neondb_owner after 002_seed.sql.
-- The database enforces these even if the backend has a bug or is taken over.

BEGIN;

-- ---------------------------------------------------------------------------------------------
-- locked = used by other services (the Meal Plan sample recipes). A locked ingredient can be
-- renamed, but never deleted, because recipes and shopping lists elsewhere point to its id.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE ingredients ADD COLUMN locked boolean NOT NULL DEFAULT false;

UPDATE ingredients SET locked = true WHERE id IN (
  'ing-baking-powder', 'ing-brown-lentils', 'ing-butter', 'ing-carrot', 'ing-cheddar', 'ing-chicken-breast',
  'ing-cucumber', 'ing-cumin', 'ing-egg', 'ing-fava-beans', 'ing-feta', 'ing-flour', 'ing-garlic',
  'ing-green-pepper', 'ing-lemon', 'ing-macaroni', 'ing-milk', 'ing-minced-beef', 'ing-oil', 'ing-olive-oil',
  'ing-olives', 'ing-onion', 'ing-penne', 'ing-pita', 'ing-red-lentils', 'ing-rice', 'ing-salt', 'ing-sugar',
  'ing-tomato', 'ing-tomato-sauce', 'ing-vinegar', 'ing-yogurt');

CREATE FUNCTION block_locked_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.locked THEN
    RAISE EXCEPTION 'locked ingredient' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER ingredients_block_locked_delete BEFORE DELETE ON ingredients
  FOR EACH ROW EXECUTE FUNCTION block_locked_delete();
REVOKE ALL ON FUNCTION block_locked_delete() FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Column-level rights: the API may only change name, default_unit and category.
-- It can NOT change the id (other services store it), "locked" (unlock-then-delete),
-- or the timestamps (fake history).
-- ---------------------------------------------------------------------------------------------
REVOKE UPDATE ON ingredients FROM ingredients_app;
GRANT UPDATE (name, default_unit, category) ON ingredients TO ingredients_app;
-- aliases are only added or removed, never edited in place
REVOKE UPDATE ON ingredient_aliases FROM ingredients_app;

-- ---------------------------------------------------------------------------------------------
-- dictionary_audit: who changed the dictionary, what and when (repudiation: an admin can't deny it).
-- Append-only for the API, like import_log.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE dictionary_audit (
  id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id      text        NOT NULL,
  action        text        NOT NULL,
  ingredient_id text        NOT NULL,
  detail        text,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT audit_admin  CHECK (char_length(admin_id) BETWEEN 1 AND 128),
  CONSTRAINT audit_action CHECK (action IN ('create', 'update', 'delete', 'alias_add', 'alias_remove')),
  CONSTRAINT audit_ingredient CHECK (char_length(ingredient_id) BETWEEN 1 AND 64),
  CONSTRAINT audit_detail CHECK (detail IS NULL OR char_length(detail) <= 300)
);
CREATE INDEX dictionary_audit_time ON dictionary_audit (created_at DESC);
REVOKE UPDATE, DELETE, TRUNCATE ON dictionary_audit FROM ingredients_app;

COMMIT;
