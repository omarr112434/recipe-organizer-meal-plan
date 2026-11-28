-- 002: photo LINK for recipes saved by the Import service (Ahmed Bassem). Safe to run again.
-- Only the link is stored (Spoonacular's terms allow the image URL, not a copy of the picture).
-- The user's own uploaded photo (image_key) always wins over this link.

ALTER TABLE recipes ADD COLUMN IF NOT EXISTS photo_link text;

-- Last line of defence behind the API's check: ONLY Spoonacular's picture address, in its exact
-- "/recipes/<id>-<size>.jpg|png" form (no other site, port, password, query or path tricks).
ALTER TABLE recipes DROP CONSTRAINT IF EXISTS recipes_photo_link;
ALTER TABLE recipes ADD CONSTRAINT recipes_photo_link CHECK (photo_link IS NULL OR (
  char_length(photo_link) <= 200
  AND photo_link ~ '^https://img\.spoonacular\.com/recipes/[0-9]{1,10}-[0-9]{2,4}x[0-9]{2,4}\.(jpg|jpeg|png)$'));

-- recipes_app may only change the columns it needs (column-level grant, like the others in neon-setup.sql)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'recipes_app') THEN
    GRANT UPDATE (photo_link) ON recipes TO recipes_app;
  END IF;
END
$$;

-- Share links: same function as in 001, plus the photo link (a public Spoonacular address that
-- reveals nobody). Still returns ONLY what the shared page shows.
CREATE OR REPLACE FUNCTION open_shared_recipe(p_token_hash text) RETURNS json
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $$
  DECLARE
    v_recipe  uuid;
    v_user    text;
    v_expires timestamptz;
    v_result  json;
  BEGIN
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN NULL;
    END IF;
    UPDATE recipe_shares SET view_count = view_count + 1
     WHERE token_hash = p_token_hash AND revoked_at IS NULL AND expires_at > now()
     RETURNING recipe_id, user_id, expires_at INTO v_recipe, v_user, v_expires;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    SELECT json_build_object(
             'title', r.title, 'servings', r.servings, 'steps', r.steps, 'notes', r.notes,
             'imageKey', r.image_key, 'photoLink', r.photo_link, 'updatedAt', r.updated_at, 'expiresAt', v_expires,
             -- for the API only (to open the encrypted notes); never sent on to the visitor
             'ownerId', r.user_id, 'recipeId', r.id,
             'ingredients', COALESCE((SELECT json_agg(json_build_object(
                                        'name', i.name, 'quantity', i.quantity, 'unit', i.unit) ORDER BY i.position)
                                      FROM recipe_ingredients i
                                      WHERE i.recipe_id = r.id AND i.user_id = r.user_id), '[]'::json))
      INTO v_result
      FROM recipes r
     WHERE r.id = v_recipe AND r.user_id = v_user;
    RETURN v_result;
  END
  $$;
