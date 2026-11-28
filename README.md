# Recipe Organizer + Meal Plan (Team 07)

Cloud Computing and Cloud Security (26CSCN29H), group project.

| Service | Owner | Status |
|---|---|---|
| **Recipe Library** | **Ahmed Shakib** | **done** (`recipe-library/`) |
| **Import and Ingredient** | **Ahmed Bassem** | **done** (`import-service/`) |
| **Authentication / identity** (shared) | **Ahmed Bassem** | **done** (`import-service/`) |
| **Meal Plan and Shopping List** | **Omar Hany** | **done** (`backend/`, `frontend/`) |

## What you need to run it (settings and secrets)

Only **Docker Desktop**. No API key or password is needed to run and test the Meal Plan and Shopping
List service: `START.bat` and `DEPLOY-FLOCI.bat` make `backend/.env` from `backend/.env.example` with a
new random `JWT_SECRET`, and make test login tokens for you.

Every setting is listed, with placeholders, in an example file. The real values are never in Git:

| File (git-ignored) | Made from | Needed for | Private values in it |
|---|---|---|---|
| `backend/.env` | `backend/.env.example` | The API: meal plans, shopping lists, pantry and the Recipe Library | `JWT_SECRET` (made for you). `RECIPES_DATABASE_URL`, the Recipe Library's Neon database, is optional: without it recipes are kept in memory, and the planner on the Floci deployment uses the built-in sample recipes |
| `import-service/.env` | `import-service/.env.example` | Login, sign-up, recipe import and the ingredient dictionary | `OTP_SECRET`, `AUTH_DATABASE_URL`, `INGREDIENTS_DATABASE_URL`, `RECIPE_API_KEY` (Spoonacular). Without this file, login, import and the dictionary are skipped, and the test tokens are used |
| `recipe-library/.env` | `recipe-library/.env.example` | Only `npm run db:recipes`, which creates the Recipe Library's tables | `RECIPES_ADMIN_DATABASE_URL` (the database owner) |

The private values are shared inside the team, never through Git. Settings that the deploy sets by
itself on the Lambda (such as `JWT_SECRET_ID`, the secret's name) are listed at the end of
`backend/.env.example`.

## Login, Import & Ingredients (`import-service/`, Ahmed Bassem)

Real accounts replace the test tokens: sign-up with an emailed code, login with an emailed code
(MFA, "trust this device for 2 days"), 15-minute access tokens renewed by a refresh cookie, an
admin page for users, the ingredient dictionary and normalizer, and recipe import from a link.
Pages: `http://localhost:8080/auth/login.html`, or through CloudFront
`http://recipe-organizer.localhost:4566/auth/login.html`.

- **`START.bat` runs it automatically.** The service runs as 3 copies (`import-api-1/2/3`) behind a
  load balancer (`import-lb`), the ECS + ALB design. The one-shot container `auth-deploy` sets up its
  AWS parts on Floci: Secrets Manager, SES, DynamoDB, SQS with a dead-letter queue, SNS alerts, IAM,
  CloudWatch logs and alarms, the `import-worker` Lambda and an EventBridge daily clean-up.
  The website forwards `/auth/`, `/api/auth/`, `/api/admin/`, `/import/` and `/api/ingredients` to the
  load balancer, so one login works on every page.
- **Every setting is in `import-service/.env.example`**: the required secrets at the top, then the
  optional ones with their defaults.
- **It needs `import-service/.env`** (database passwords and secrets). It is **never in Git**: get it
  privately from Ahmed Bassem. Without it the login part is skipped and everything else still runs.
- The access token has exactly the format `backend/middleware/auth.js` checks, signed with the same
  `JWT_SECRET` from `backend/.env`, so the Meal Plan API accepts it with no code change.
- Codes sent by email are visible at http://localhost:4566/_aws/ses (Floci keeps them).
- Details, endpoints and tests: `import-service/auth/README.md`; deployment: `import-service/infra/README.md`.
- The login, import and ingredient pages are also in the S3 website bucket, served by CloudFront
  at `http://recipe-organizer.localhost:4566`. After `START.bat`, run it once in Git Bash from this
  folder: `bash import-service/infra/deploy/deploy-web.sh`.

## Recipe Library (`recipe-library/`, Ahmed Shakib)

Save recipes with structured ingredients, search them (title, tag, ingredient), scale them to more or
fewer people, add photos, tag them, and share one recipe read-only with a link that expires. The
planner and the shopping list use these recipes. Pages: `http://localhost:8080/recipes/recipes.html`
("Recipes" in every menu). It runs inside the same API as the Meal Plan service (`/api/recipes`,
`/api/tags`, `/api/shared`).

- **Data in Neon Postgres** with Row-Level Security; **photos in a private S3 bucket**; private notes
  **encrypted with AWS KMS**; hidden GPS data removed from photos. Security design: `recipe-library/SECURITY.md`.
- **`START.bat` and `DEPLOY-FLOCI.bat` set it up automatically** (photo bucket, KMS key, and on Floci also
  Secrets Manager, IAM, API Gateway routes and 7 CloudWatch alarms). `SHOW-ON-FLOCI.bat` lists them.
- **The Neon password is never in Git.** Put the `RECIPES_DATABASE_URL` line (get it privately from
  Ahmed Shakib) in `backend/.env`. Without it everything still works, but recipes are kept in memory
  and are lost when the API restarts.
- Details, endpoints and tests: `recipe-library/README.md`; Floci step by step: `recipe-library/FLOCI-GUIDE.md`.

The Meal Plan and Shopping List service lets a user:

- create a plan for a week and drag recipes into day/meal slots (or click a recipe, then a slot)
- move, copy and remove planned recipes
- generate one shopping list for the week, with the same ingredients added up
  (2 + 1 onions = 3 onions, 1 l + 300 ml milk = 1.3 l)
- edit list items, tick them off, add your own items and remove items
- keep a **pantry** of what is already at home: the list takes it off, so nothing is bought twice
- update the list after the plan changes: ticks, edits, added and removed items are kept

It runs on **Floci** (a free local copy of AWS) with **DynamoDB** for the data and **CloudWatch Logs**
for the logs, same setup as the labs. Without my teammates' private settings it still runs on its own,
with sample recipes and test login tokens (see `docs/integration-notes.md`).

## The doctor's lab setup on Floci (Windows): double-click DEPLOY-FLOCI.bat

1. Open **Docker Desktop** and wait for **Engine running**.
2. Double-click **`DEPLOY-FLOCI.bat`**. It starts Floci and deploys this service like the doctor's lab:

   | AWS service (on Floci) | What it does here |
   |---|---|
   | **S3** | Hosts the website (bucket `team07-meal-plan-web`) and the Lambda package |
   | **API Gateway** | HTTP API `meal-plan-http-api` with this service's 8 routes |
   | **Lambda** | `meal-plan-service`: the same Express app (`backend/lambda.js`) |
   | **DynamoDB** | Tables `MealPlans`, `ShoppingLists`, `Pantries` |
   | **IAM** | Role `meal-plan-service-role`: only its own tables, logs and secret |
   | **Secrets Manager** | `recipe-organizer/jwt-secret` (the Lambda reads it at start; it is not in its settings) |
   | **CloudWatch** | Log group `/recipe-organizer/api` (14 days), metric filters and 3 alarms |
   | **SNS** | Topic `meal-plan-alerts` that the alarms send to |

3. The planner opens from S3 with a test login token already copied: click the box, **Ctrl+V**,
   **Use this token**. The addresses are in `infra/floci/deploy/out/deployment.json`.
4. Look at everything in the **Floci console**: http://localhost:4566/_floci/ui
5. Double-click **`SHOW-ON-FLOCI.bat`** to print what is deployed, read live from Floci: the API Gateway
   routes, the Lambda settings, the IAM policy, tables, buckets, log groups, metric filters and alarms.
   The Floci console lists REST APIs only, so this is where the HTTP API's routes and the policy text show.

Running it again updates everything in place and keeps the data.

## Docker mode (Windows): double-click START.bat

1. Open **Docker Desktop** and wait for **Engine running**.
2. Double-click **`START.bat`** in this folder. The first time it makes `backend\.env` with a random
   secret, Docker downloads Floci and builds the app (a few minutes), then the planner opens in your
   browser with your test login token already copied: click the box, press **Ctrl+V**, then
   **Use this token**.
3. Double-click **`STOP.bat`** when you're done (data is kept). **`GET-TOKEN.bat`** copies a new
   token if the old one expired (they last 8 hours).
4. **`TEST-ON-FLOCI.bat`** runs the 58 API tests against DynamoDB on Floci (inside Docker, no Node
   needed) and writes the results to `docs/test-plan.md`.

Floci itself is never installed by hand: Docker downloads it the first time `START.bat` runs.
Keep Docker's storage on D: (Docker Desktop → Settings → Resources → Advanced → Disk image location).

## Run it on Floci (Git Bash, same commands as the lab guide)

You need Docker Desktop and Git Bash (installed in the lab guide). Every command runs in Git Bash
**inside this project folder** (the one with `backend`, `frontend` and `infra`).

### One time only

1. Make the settings file and put a real secret in it:

   ```bash
   cp backend/.env.example backend/.env
   ```

   Open `backend/.env` and replace the `JWT_SECRET=` value with a long random string. Easiest way
   (if Node is installed):

   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

   The API refuses to start with the example secret. `.env` is in `.gitignore` and never goes to GitHub.

2. If you haven't done Part 4 of the lab guide yet, set up the `floci` AWS CLI profile:

   ```bash
   aws configure set aws_access_key_id test --profile floci
   aws configure set aws_secret_access_key test --profile floci
   aws configure set region us-east-1 --profile floci
   aws configure set endpoint_url http://localhost:4566 --profile floci
   echo 'export AWS_PROFILE=floci AWS_PAGER="" MSYS_NO_PATHCONV=1' >> ~/.bashrc
   source ~/.bashrc
   ```

### Every time

1. Start Docker Desktop and wait for **Engine running**.
2. If the Lab 7 project is running, stop it first (it uses the same ports 4566, 3000 and 8080).
3. Start Floci, the API and the website:

   ```bash
   docker compose -f infra/floci/docker-compose.yml --profile app up -d --build
   ```

4. Get a test login token (until the login page is merged):

   ```bash
   docker compose -f infra/floci/docker-compose.yml exec api node scripts/dev-token.js
   ```

5. Open **http://localhost:8080**, go to the meal planner and paste the token.

Stop everything (your data is kept):

```bash
docker compose -f infra/floci/docker-compose.yml --profile app down
```

Never add `-v` to that command unless you want to delete all tables and logs.

### Useful commands

| What | Command |
|---|---|
| Floci console (looks like the AWS console) | open http://localhost:4566/_floci/ui |
| Is the API up? | `curl http://localhost:3000/api/health` |
| What is stored in DynamoDB | `bash infra/scripts/show-data.sh` |
| API logs from CloudWatch | `bash infra/scripts/tail-logs.sh` (add `--follow` or `--denied`) |
| Turn on the alarms (once, after the app started) | `bash infra/scripts/setup-monitoring.sh` |
| Create the tables by hand | `bash infra/scripts/create-tables.sh` (the API also does it at startup) |
| API container logs | `docker compose -f infra/floci/docker-compose.yml logs api` |

## Tests

```bash
cd backend
npm install
npm test               # 91 tests, no Floci needed
npm run test:floci     # the 58 API tests against DynamoDB on Floci, and rewrites docs/test-plan.md
```

`test:floci` makes its own `test-...` tables and deletes them at the end, so it doesn't touch the
real data. The results table is in `docs/test-plan.md`. The same requests can be sent by hand with
`backend/requests.http` (VS Code REST Client) or the Postman collection in `evidence/`.

## Quick run without Docker

For working on the code. Data is kept in memory and lost when the API stops.

```bash
cd backend && npm install && cp .env.example .env && npm run dev     # http://localhost:3000
cd frontend && npm install && npm start                               # http://localhost:8080
cd backend && npm run dev-token                                       # test token
```

(Set a real `JWT_SECRET` in `.env` first; the example one is only accepted outside production.)

## Folders

| Folder | What is in it |
|---|---|
| `backend/` | Express API: `routes/` → `controllers/` → `services/` → `storage/` (memory or DynamoDB) |
| `backend/integrations/` | Where recipes come from: sample recipes now, the Recipe Library later |
| `backend/tests/` | Automated tests (normal, invalid and security cases) |
| `frontend/` | `planner.html`, `shopping-list.html`, plain JS in `js/`, served by nginx |
| `infra/floci/` | Docker Compose file: Floci + API + website |
| `infra/scripts/` | AWS CLI scripts for tables, data, logs and alarms |
| `docs/` | API contract, test plan with results, notes for the other services |
| `evidence/` | Postman collection |

## Security in this service

| Control | Where |
|---|---|
| Every route needs a valid token (HS256 only, must have an expiry and a known role) | `middleware/auth.js` |
| User id always comes from the token. Every DynamoDB read uses it as the partition key, so other users' plans and lists can't be reached (404, same as an id that doesn't exist) | `services/*`, `storage/dynamoStore.js` |
| Only your own recipes can go in your plan | `services/mealPlanService.js` |
| All input checked on the server (dates, day, meal, ids, amounts, plain-text names), server-owned fields ignored, 20 kB body limit | `services/validation.js`, `app.js` |
| Pages only use `textContent`; nginx sends a strict Content-Security-Policy and other security headers | `frontend/js/*`, `frontend/nginx.conf` |
| CORS only allows the frontend's address | `app.js`, `CORS_ORIGINS` |
| No secrets in the code: `JWT_SECRET` only in `.env`; the API refuses to start with a weak or example secret | `config.js` |
| Two saves at the same time can't overwrite each other (version check on every write) | `storage/*` |
| Logs as JSON in CloudWatch, no tokens or bodies logged; alarms for failed logins and 500 errors | `logger.js`, `infra/scripts/setup-monitoring.sh` |
| Floci, its console, the API and the website only listen on 127.0.0.1, not the Wi-Fi network | `infra/floci/docker-compose.yml` |
| Containers: API runs as a non-root user, production install without dev packages | `backend/Dockerfile` |

## If something goes wrong

| What you see | What to do |
|---|---|
| `api` keeps restarting, logs say `JWT_SECRET` | Put a real secret in `backend/.env` (step 1 above), then run the start command again |
| `env file ... backend/.env not found` | You skipped `cp backend/.env.example backend/.env` |
| `port is already allocated` | The lab project (or `npm run dev`) is using the port. Stop it first |
| Page says "Cannot reach the API" | `docker compose -f infra/floci/docker-compose.yml ps` and check `api` is running |
| Page asks for a token again | Tokens last 8 hours. Make a new one (step 4) |
| `show-data.sh` says the account is not 000000000000 | `source ~/.bashrc` so the `floci` profile is used |
