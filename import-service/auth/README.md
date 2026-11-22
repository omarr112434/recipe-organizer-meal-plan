# Auth (login / sign-up) - Ahmed Bassem

One login for the whole app. Data in Neon Postgres (database `auth`, user `auth_app`),
emails through AWS SES (Floci locally). Access tokens use the format the Meal Plan API checks.

## Endpoints

| Method | Path | Who | Answer |
|---|---|---|---|
| POST | /api/auth/register | anyone | 202 same answer for every email (no enumeration) |
| POST | /api/auth/verify-email | anyone | 200 / 400 INVALID_CODE |
| POST | /api/auth/resend-code | anyone | 202 |
| POST | /api/auth/login | anyone | 200 token (trusted device) or 202 + mfaToken (code emailed) / 401 / 403 / 429 |
| POST | /api/auth/login/verify | after step 1 | 200 token + refresh cookie (+ trusted-device cookie) / 400 / 401 |
| POST | /api/auth/login/resend | after step 1 | 202 |
| POST | /api/auth/refresh | refresh cookie | 200 new token + new cookie (rotation) / 401 |
| POST | /api/auth/logout | anyone | 204 |
| POST | /api/auth/logout-all | logged in | 204 / 401 |
| GET | /api/admin/users?q=&page= | admin | 200 / 401 / 403 |
| PATCH | /api/admin/users/{id}/role | admin | 200 / 400 / 404 / 409 last admin |
| DELETE | /api/admin/users/{id} | admin | 204 / 400 / 404 / 409 last admin |

## Pages (served under /auth/, through the website on localhost:8080)

`/auth/register.html`, `/auth/login.html`, `/auth/admin-users.html`.
Every page includes `/auth/js/auth-refresh.js`, which renews the 15-minute token before it expires.

## First admin

There is no page or API to make yourself admin. The person running the service promotes the
first admin (needs the database password in `.env`):

```bash
cd import-service
npm run make-admin -- someone@example.com
```

## Folders

| Folder | What |
|---|---|
| backend/routes | URL -> controller, rate limits, JSON-only guard |
| backend/controllers | request -> validation -> service -> status, cookies |
| backend/services | the rules (sign-up, login, sessions, admin, passwords, codes, email) |
| backend/repositories | all SQL (parameters only, never SELECT *) |
| backend/middleware | access-token check + admin role check |
| backend/validation | exact shape of every request (unknown fields rejected) |
| frontend | pages, page scripts, CSS |
| db | schema (001_init.sql) + database attack test |
| tests | automated tests (npm test) |

## Known limit

Deleting a user removes their account, sessions and devices. Their meal plans (DynamoDB, Meal Plan
service) stay but can no longer be reached by anyone. A cross-service clean-up is planned.
