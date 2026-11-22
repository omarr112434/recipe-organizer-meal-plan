# Recipe Library service (Ahmed Shakib)

Recipes and tags for the Recipe Organizer. Runs inside the same API as the Meal Plan service
(`backend/`), mounted at `/api/recipes` and `/api/tags`. Data is in **Neon (Postgres)**, photos in a
private **S3** bucket.

## Files

| File | What it does |
|---|---|
| `rules.js` | Business rules as small pure functions: limits, ingredient shape, duplicate key, scaling, photo checks |
| `recipeService.js` | F1–F6: create, edit (with version check), list/search, open + scale, delete (+ meal plans), photo links |
| `tagService.js` | F7: tags (unique per user, max 30, delete removes from recipes) |
| `controllers.js`, `routes.js` | HTTP layer, every route behind `requireAuth`, user id only from the token |
| `imageService.js` | Presigned S3 upload (5 min) and view (10 min) links, private bucket |
| `repository/postgres.js` | Neon store, parameterised SQL only, every query filtered by `user_id` |
| `repository/memory.js` | Same behaviour in memory, for the tests |
| `db/neon-setup.sql` | One-time: database `recipes` + least-privilege user `recipes_app` |
| `db/001_recipes.sql` | Tables `tags`, `recipes`, `recipe_ingredients`, `recipe_tags` with CHECK / UNIQUE / FK rules |
| `db/migrate.js` | `npm run db:recipes` creates the tables as the owner |

`backend/services/recipeService.js` exports `getRecipesForUser` / `getRecipeForUser` for the planner.

## Set up Neon (once)

1. Neon console → Databases → New database `recipes` (owner `neondb_owner`).
2. Run `db/neon-setup.sql` in the SQL Editor (type a random password in place of `<...>`).
3. In `backend/.env` (never committed):
   ```
   RECIPE_SOURCE=library
   RECIPES_DATABASE_URL=postgresql://recipes_app:<password>@<neon-host>/recipes?sslmode=require
   RECIPES_ADMIN_DATABASE_URL=postgresql://neondb_owner:<password>@<neon-host>/recipes?sslmode=require
   ```
4. `cd backend && npm run db:recipes` (creates the tables).
5. `npm run dev`: the planner now shows your real recipes.

## Endpoints

| Method | Path | Success | Errors |
|---|---|---|---|
| POST | `/api/recipes` | 201 | 400, 401, 409, 415 |
| GET | `/api/recipes?q=&tag=&ingredient=&page=` | 200 (list; `X-Total-Count`, 20 per page) | 400, 401 |
| GET | `/api/recipes/{id}?servings=6` | 200 (scaled, saved recipe unchanged) | 400, 401, 404 |
| PATCH | `/api/recipes/{id}` (send `version`) | 200 | 400, 401, 404, 409 |
| DELETE | `/api/recipes/{id}` | 200 `{ deleted, removedFromPlans }` | 401, 404 |
| POST | `/api/recipes/{id}/image` `{ contentType, size }` | 201 upload link | 400, 401, 404, 413, 415 |
| GET / POST | `/api/tags` | 200 / 201 | 400, 401, 409 |
| PATCH / DELETE | `/api/tags/{id}` | 200 / 204 | 400, 401, 404, 409 |

## Tests

- `npm test` runs `tests/recipeRules.test.js` and `tests/recipes.test.js` (memory store) with all other tests.
- `TEST_RECIPES_DATABASE_URL=postgresql://... npm test` runs the same API tests on the real Postgres tables
  (random user ids, rows deleted afterwards).
