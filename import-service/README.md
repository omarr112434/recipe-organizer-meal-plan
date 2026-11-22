# Auth + Import and Ingredient service (Ahmed Bassem)

Own folder, own package, own tests: nothing here changes `backend/` (Meal Plan, Omar Hany).
Both parts check the same access tokens (same `JWT_SECRET`), so one login works everywhere.

## Setup (once)

```bash
cd import-service
npm install
cp .env.example .env        # then put real values in .env (never committed)
npm run hooks:install       # blocks any commit that contains a secret (needs Docker running)
```

Neon databases and users: follow `db/neon-setup.sql` (two databases, two least-privilege users).

## Every day

| Command | What it does |
|---|---|
| `npm run dev` | API on http://localhost:3001 (restarts on save) |
| `npm test` | Automated tests |
| `npm run audit` | Fails on high/critical vulnerable dependencies |
| `npm run scan:secrets` | Scans every commit of the repo for leaked secrets (gitleaks, Docker) |
| `npm run check` | audit + tests (run before every pull request) |

## Secrets rules

- Real values only in `import-service/.env` (git-ignored) locally, and AWS Secrets Manager when deployed.
- `.env.example` holds placeholders only.
- The API refuses to start with a short `JWT_SECRET` or a database URL without `sslmode=require`.
