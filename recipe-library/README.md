# Recipe Library - Ahmed Shakib

Recipes and tags for the Recipe Organizer: save recipes with structured ingredients, search them,
scale them to more or fewer people, add photos, and feed them to the meal planner and shopping list.
Data in **Neon Postgres** (project `team07-recipe-library`, database `recipes`, user `recipes_app`),
photos in a **private S3 bucket** (Floci locally). Security design and threat list: [SECURITY.md](SECURITY.md).

The folder sits next to `backend/`. The code runs inside the same API as the Meal Plan service (team
decision), mounted at `/api/recipes` and `/api/tags`, and uses that API's installed packages
(`backend/package.json`, loaded through `backend/packages.js`), so there is one install and one image. Login comes from Ahmed Bassem's auth service: same token format, same `JWT_SECRET`.

## Folders

| Folder | What |
|---|---|
| backend | the API: `routes.js` → `controllers.js` → `recipeService.js` / `tagService.js` (rules in `rules.js`) → `repository/` (all SQL) |
| backend/repository | `postgres.js` (Neon: parameters only, Row-Level Security per transaction), `memory.js` (tests) |
| backend | also `guards.js` (user id check, rate limit), `imageService.js` (S3 links), `secrets.js` (Lambda) |
| frontend | pages `recipes.html`, `recipe-form.html`, `recipe.html` + `js/`, `css/` (served at `/recipes/`) |
| db | `neon-setup.sql` (database user + rights), `001_recipes.sql` (tables, RLS, checks, triggers), `migrate.js` |
| tests | automated tests (`npm test` in backend) |
| scripts | `share-jwt-secret.js` (`npm run jwt:share`) |

Outside this folder (small "Integration" commits): `backend/app.js` mounts it, `backend/Dockerfile` (built from the project folder) copies it,
`backend/services/recipeService.js` gives the planner its two functions, `frontend/nginx.conf` forwards
`/recipes/`, the menu links, and `infra/floci/deploy/recipes.js` (+ hooks in `deploy.js`) deploys it; the Lambda zip has `backend/` and `recipe-library/` side by side.

## Endpoints

| Method | Path | Answer |
|---|---|---|
| POST | /api/recipes | 201 / 400 / 401 / 409 duplicate / 415 |
| GET | /api/recipes?q=&tag=&ingredient=&page= | 200 list (20 per page, `X-Total-Count`) / 400 / 401 |
| GET | /api/recipes/{id}?servings=6 | 200 (scaled; the saved recipe does not change) / 400 / 401 / 404 |
| PATCH | /api/recipes/{id} (with `version`) | 200 / 400 / 401 / 404 / 409 changed elsewhere |
| DELETE | /api/recipes/{id} | 200 `{ deleted, removedFromPlans }` / 401 / 404 |
| POST | /api/recipes/{id}/image `{ contentType, size }` | 201 upload link / 400 / 401 / 404 / 413 / 415 |
| GET / POST | /api/tags | 200 / 201 / 400 / 401 / 409 |
| PATCH / DELETE | /api/tags/{id} | 200 / 204 / 400 / 401 / 404 / 409 |
| POST | /api/recipes/{id}/shares `{ hours }` (1 to 168) | 201 `{ id, code, expiresAt }` (code shown once) / 400 / 401 / 404 |
| GET | /api/recipes/{id}/shares | 200 active links `{ id, createdAt, expiresAt, viewCount }` / 401 / 404 |
| DELETE | /api/recipes/{id}/shares/{shareId} | 204 (the link stops at once) / 401 / 404 |
| POST | /api/shared/open `{ code }` (**no login**) | 200 read-only recipe / 404 / 415 / 429 |

Saving a photo name (`PATCH` with `imageKey`) also checks the uploaded file's real bytes: not a real
JPEG/PNG/WebP, or a type that differs from the name → 415 and the file is deleted; over 2 MB → 413.
Then hidden metadata (GPS position, camera, owner name) is removed from the stored file; the answer says
so in `photoPrivacy: { metadataRemoved, locationRemoved }`.

Private `notes` are encrypted with AWS KMS before they are stored (the API sends and receives normal
text; Neon only holds `kms:v1:...`). If KMS is unreachable, saving a note answers 503.

Every route can also answer 429 (too many requests) and 503 (database busy or unreachable).

## Pages (through the website on localhost:8080)

`/recipes/recipes.html` (list, search, tag filter, tags), `/recipes/recipe-form.html` (create / edit,
`?id=` to edit), `/recipes/recipe.html?id=` (one recipe, servings, delete, share links), `/recipes/shared.html#<code>` (what a friend sees, no login). "Recipes" is in every menu.

## Login (compatible with the auth service)

The auth service signs access tokens exactly as this API checks them (HS256, `sub` = user id,
`role`, `exp`), with the same `JWT_SECRET`:

- **START.bat / docker compose:** automatic. The auth service gets `import-service/.env` and then
  `backend/.env`; the last one wins, so both use the secret in `backend/.env`.
- **Running the auth service by hand** (`npm run dev` in import-service): run `npm run jwt:share`
  in `backend` once, which copies the secret into `import-service/.env` (never printed).
- Proven by `tests/auth-compat.test.js`, which signs with Bassem's own `signAccessToken()`.

## After cloning (what you need)

1. `START.bat` (or `DEPLOY-FLOCI.bat`) as usual. They create `backend/.env` from `backend/.env.example`
   (which has `RECIPE_SOURCE=library`), and the API makes the private photo bucket and the KMS notes key
   on Floci by itself. Nothing else to do: the Recipe Library works.
2. **For the real database:** replace the `RECIPES_DATABASE_URL=...<password>...` line in `backend/.env`
   with the real one (get it privately from Ahmed Shakib, never through Git). Without it the recipes
   are kept in memory and lost when the API restarts (the log says so).
3. Tests: `cd backend && npm ci && npm test` (no database or Floci needed).

## Neon (already set up)

Project `team07-recipe-library`, database `recipes`, users `neondb_owner` (tables) and `recipes_app` (the API).
`backend/.env` (never committed) has `RECIPE_SOURCE=library` and `RECIPES_DATABASE_URL` (user
`recipes_app`, `sslmode=verify-full`). The owner's `RECIPES_ADMIN_DATABASE_URL` is only in
`recipe-library/.env` (never committed, see `.env.example` here): the running API never gets it.
Schema changes: `npm run db:recipes` (safe to run again); notes saved before encryption existed:
`npm run db:encrypt-notes` (already done).

**Keep Floci's data:** the KMS key that encrypts the notes lives in Floci's saved data. Stop with
`STOP.bat` as usual, but never delete the data (`docker compose ... down -v`): the notes in Neon could
not be opened any more.

## For Bassem's import service

When an import is confirmed, save it with the user's own login token:

```
POST /api/recipes          Authorization: Bearer <the user's access token>
{ "title": "Koshari", "servings": 4, "steps": ["..."], "notes": "",
  "sourceUrl": "https://example.com/koshari",
  "ingredients": [{ "ingredientId": "ing-onion", "name": "Onion", "quantity": 2, "unit": "" }] }
```

Only these fields are accepted (anything else is 400). `sourceUrl` must be https; the same website
twice gives 409. Same rules as a recipe typed in by hand.
After changing `db/001_recipes.sql`: `cd backend && npm run db:recipes` (safe to run again).

## Floci

`DEPLOY-FLOCI.bat` deploys this part with the API: the Neon URL goes into **Secrets Manager**, the
private photo bucket is made in **S3**, the Lambda role gets least-privilege **IAM** rights for both,
6 **CloudWatch** alarms watch the security events, the routes are added to **API Gateway**, and the
pages are uploaded to the website bucket under `recipes/`.

## Tests

- `cd backend && npm test`: rules, API (normal, wrong input, security, attacks) and login compatibility.
- `TEST_RECIPES_DATABASE_URL=postgresql://recipes_app:... npm test`: the same API tests on the real tables.
