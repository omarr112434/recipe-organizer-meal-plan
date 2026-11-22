# Recipe Library: security design (Ahmed Shakib)

Every threat below is stopped **twice**: once in the backend (clear error message) and once in the
database or AWS (even if the backend has a bug). Test names refer to `tests/recipes.test.js` in this folder.

## Threats and controls

| # | Threat (what an attacker tries) | Backend control | Database / AWS control | Tests |
|---|---|---|---|---|
| 1 | **SQL injection** (`' OR 1=1 --`, `'; DROP TABLE`) in search, titles, ids | Every query is parameterised (`$1`, `$2`); user text is never part of SQL. Ids must be UUIDs before any query | `recipes_app` cannot DROP, TRUNCATE, ALTER, CREATE (no schema rights, not owner) | S07, S08, S09 |
| 2 | **Reading/changing another user's recipe** by changing the id (IDOR) | User id only from the login token; every query has `WHERE user_id = $1`; not-yours = 404 (same as missing) | **Row-Level Security** (FORCE) on all 4 tables: a transaction only sees rows of `app.user_id`; owner and id can't be changed (trigger) | S02, S03, S04 |
| 3 | **Linking another user's tag** to a recipe | Tags checked against the user's own | Composite FKs `(tag_id, user_id)` → `tags(id, user_id)` | S03 |
| 4 | **Making a query fail** (500 / leaked SQL error): NUL bytes, broken Unicode, huge numbers, bad UUIDs, arrays in the query string | Strict validation of type, length (counted like Postgres), range, characters; unknown fields refused | CHECK constraints on every column; any DB error becomes 400/409/503 with a fixed message, only the error code is logged | S09, S10, S11, S15 |
| 5 | **Mass assignment** (`userId`, `id`, `createdAt`, `__proto__` in the body) | Unknown fields → 400; server sets ids, dates, version | Generated columns can't be written; UPDATE granted on chosen columns only | W06, S11 |
| 6 | **Race conditions** (double submit, two tabs, parallel requests past the limits) | Version check on edit (409 "Changed elsewhere") | UNIQUE constraints; limits counted under a per-user advisory lock in triggers (500 recipes, 30 tags, 10 tags per recipe) | R08, S13 |
| 7 | **Flooding / denial of service** (scripts filling the DB or using up connections) | Per-user rate limit (60 writes, 300 reads per minute → 429 + Retry-After); 20 kB body limit; 20 results per page | Pool of 5 connections; `statement_timeout 5s`, `lock_timeout 2s`, `idle_in_transaction_session_timeout 10s`, `CONNECTION LIMIT 10` on the role; per-user row limits | S14 |
| 8 | **Forged or tampered login tokens** (`alg: none`, wrong secret, expired, odd `sub` like `../../admin`) | `requireAuth` (HS256 only) + plain user-id format check → 401 | User id format CHECK in the tables | S01, S12 |
| 9 | **Stored XSS** (`<script>` in a title) | Saved as plain text, JSON responses with `nosniff`; pages must show text with `textContent` | — | S06 |
| 10 | **Malicious photo uploads** (GIF/HTML/huge file, writing someone else's file) | Type JPEG/PNG/WebP only (415), ≤ 2 MB (413), file name made by the server. **After the upload the server reads the file's first bytes from S3 (its "magic number": JPEG `FF D8 FF`, PNG `89 50 4E 47`, WebP `RIFF…WEBP`)**: a web page renamed `.png`, a JPEG under a `.png` name, or a file over 2 MB is deleted and refused | Presigned link signs type + size; private bucket (public access blocked, encrypted, no ACLs, CORS only for our pages); bucket policy denies other file names; DB CHECK: `image_key` must be `recipes/{user}/{recipe}.ext` | W07, R10, S05, P01–P05 |
| 11 | **Leaked database password** | Not in code or Git (`.env` is git-ignored); on Lambda it's in **Secrets Manager**, the Lambda only knows the secret's name | IAM role may read only this one secret; `recipes_app` is least privilege; TLS required (`sslmode=verify-full`) | — |
| 12 | **Undetected attacks** | Security events logged as JSON (`recipe_denied`, `image_rejected`, `recipe_rate_limited`, `db_refused`, `rls_violation`, `share_not_found`), never tokens, link codes or bodies | CloudWatch metric filters + 7 alarms → SNS | — |
| 13 | **Share links** (guessing a link, keeping a stolen link forever, reading the owner's other data, the code leaking into logs) | Code = 32 random bytes (~10^77 possibilities), shown once; only its SHA-256 hash is stored; 1 h to 7 days, max 5 active, revocable, dies with the recipe; wrong/expired/stopped all give the same 404; per-address rate limit (429); the code is after `#` in the page address and in a POST body, so it is never sent in a URL, a log or a Referer | RLS on `recipe_shares`; the visitor can only call `open_shared_recipe()` (SECURITY DEFINER, fixed search_path, takes only a 64-hex hash, returns only title/ingredients/steps/notes/photo/expiry); DB CHECKs: expiry ≤ 7 days, hash format; trigger: max 5 active; `recipes_app` may only change `revoked_at`; CloudWatch alarm on 20+ wrong links in 5 min | SH01–SH14 |
| 14 | **A leaked database dump or backup** exposes users' private notes | Notes are encrypted before they reach the database (KMS envelope encryption, AES-256-GCM, context = user + recipe); no plain-text fallback when KMS is down (503) | KMS master key never leaves KMS; IAM: only the Lambda, only this key, only `app = recipe-notes`; DB CHECK: notes must be `kms:v1:…` or empty | E01–E09 |
| 15 | **A photo reveals where the user lives** (GPS position in EXIF) or other personal data (camera, owner name) | Server removes EXIF/XMP/IPTC/comments/text chunks from every uploaded photo (JPEG, PNG, WebP) and writes the clean file back; rotation kept | Done on the server after the upload, so a script that skips our page cannot avoid it; shared links get the cleaned photo | M01–M06, P06, P07 |

## Database roles (Neon project `team07-recipe-library`, database `recipes`)

| Role | Used by | Can do |
|---|---|---|
| `neondb_owner` | `npm run db:recipes` only | create tables, functions, policies. On Neon the owner **bypasses RLS** (member of `neon_superuser`), so its password is kept apart: only in `recipe-library/.env`, which only `db/migrate.js` reads. It is NOT in `backend/.env`, because docker compose hands that file to the API and to the auth deploy container |
| `recipes_app` | the API | SELECT/INSERT/DELETE rows, UPDATE only of editable columns; RLS always applies; no BYPASSRLS, no CREATE, no TEMP; the two helper functions are callable only by this role |

Last checked on Neon itself (catalog queries): RLS on and forced on all 4 tables with the `own_rows`
policy; `recipes_app` has only the rights above; nothing granted to `PUBLIC` on tables, functions,
the schema or the database; no test data left.

Checked on a real PostgreSQL 18 by logging in as `recipes_app` and trying each attack: reading with
no user set (0 rows), reading as another user (0 rows), inserting as another user, moving a recipe
to another user, writing a generated column, DROP, TRUNCATE, disabling RLS, CREATE TABLE/TEMP/FUNCTION,
calling the trigger function, a 7-second query. All refused.

## AWS services of this part (on Floci, `infra/floci/deploy/recipes.js`)

1. **S3** `team07-recipe-images`: private photo bucket (public access block, AES256, BucketOwnerEnforced, CORS for our pages only, deny-policy for other file names)
2. **Secrets Manager** `recipe-organizer/recipes-db-url`: Neon connection string
3. **KMS** `alias/team07-recipe-notes`: the key that protects private recipe notes (envelope encryption)
4. **IAM**: extra least-privilege statements on the Lambda role (only `recipes/*` in that bucket, only that secret, only that key and only with the context `app = recipe-notes`)
5. **CloudWatch**: 7 metric filters and 7 alarms on this part's security events, sent to the SNS topic
6. **Lambda + API Gateway**: `ANY /api/recipes`, `/api/recipes/{proxy+}`, `/api/tags`, `/api/tags/{proxy+}`, `/api/shared/{proxy+}`

## Privacy features in detail

**Private notes are encrypted with KMS (encryption at rest that we control).** On every save the
API asks KMS for a fresh 256-bit data key, encrypts the note with AES-256-GCM, and stores only the
KMS-locked copy of the key next to it: `kms:v1:<locked key>:<iv>:<tag>:<ciphertext>`. The master key
never leaves KMS; only the Lambda's role may use it. The encryption context `{app, user, recipe}` binds
each note to its owner and recipe, so a note copied into another row cannot be opened, and any change
to the ciphertext is detected. A database CHECK refuses any note that is not in this format, so plain
text can never be stored by mistake. If KMS is unreachable, saving fails with 503 (no plain-text
fallback). Opened data keys are cached for 5 minutes, so a popular recipe does not call KMS each time.
Tests: E01–E09. Existing notes were encrypted once with `npm run db:encrypt-notes`.

**Hidden photo metadata is removed.** Phone photos carry EXIF data: the GPS position where the photo
was taken, the camera, the date, sometimes the owner's name. After the upload the server reads the
photo from S3, removes EXIF, XMP, IPTC, comments and text chunks (JPEG, PNG and WebP), keeps only the
rotation value, and writes the clean file back. A shared recipe photo can therefore never reveal where
someone lives. The owner is told when a location was removed. Files that are not well-formed inside
are refused (415). Tests: M01–M06, P06, P07.
