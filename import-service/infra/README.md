# Import & Ingredient service + login on Floci (AWS) - Ahmed Bassem

`START.bat` (or `docker compose -f infra/floci/docker-compose.yml --profile app up -d --build`):
1. runs the one-shot container **auth-deploy**, which sets up the AWS parts with `deploy/deploy.sh`
   (run it again any time: every step creates what is missing and updates what exists);
2. then starts **3 copies** of the service (`import-api-1/2/3`) and the **load balancer** (`import-lb`).

```
browser -> nginx (localhost:8080) -> load balancer import-lb (round robin, health checks every 3 s)
             /auth /api/auth /api/admin        |-> copy 1  (import-api-1)   \
             /import /ingredients ...          |-> copy 2  (import-api-2)    } same image, no port on the PC
                                               '-> copy 3  (import-api-3)   /
each copy:  Secrets Manager (read once at start) . Neon Postgres (users, ingredient dictionary)
            DynamoDB (rate limits, drafts: shared by all copies) . SES (email codes)
            SQS recipe-import-queue (import jobs) . CloudWatch Logs /ecs/recipe-import -> filters -> alarms -> SNS
SQS recipe-import-queue -> Lambda import-worker (2 at a time) -> Spoonacular -> draft in DynamoDB
                        '-> after 3 failed tries: recipe-import-dlq -> alarm -> SNS
EventBridge auth-cleanup-daily -> Lambda auth-cleanup -> Neon (removes expired data)
```

On real AWS the copies are the ECS service `recipe-import-service` (3 tasks in 3 Availability Zones) behind
the Application Load Balancer `recipe-import-alb` (HTTPS with an ACM certificate). Those were created by
hand on Floci and are documented in `scale/RESULTS.md`; Floci records them but does not run them, so the
same design runs here as containers.

| AWS service | Name | Why |
|---|---|---|
| ECS (design) / containers (running) | `recipe-import-service` / `import-api-1/2/3` | 3 identical copies; a crashed copy is skipped and replaced |
| Load balancer (ALB design / `import-lb` running) | `recipe-import-alb` / `import-lb` | One address, round robin, health checks, 1 MB body limit |
| IAM | `recipe-ecs-task-role`, `import-worker-role`, `auth-cleanup-role` | One role per program, only its own resources (see `iam/`) |
| Secrets Manager | `recipe-organizer/auth` | Secrets are read at start-up, never in the image, compose file or logs |
| SES | `no-reply@recipe-organizer.test` | Sends the 6-digit codes (Floci keeps them at `/_aws/ses`) |
| DynamoDB | `AuthRateLimits`, `ImportDrafts` (TTL `expiresAt`) | State shared by every copy (rate limits, 1-hour drafts) |
| SQS | `recipe-import-queue`, `recipe-import-dlq` | Imports wait in line; failing jobs end in the dead-letter queue |
| Lambda | `import-worker`, `auth-cleanup` | Queue jobs (2 at a time); daily clean-up |
| SNS | `recipe-security-alerts` | Every alarm emails the admin (+ a test inbox queue as evidence) |
| CloudWatch Logs | `/ecs/recipe-import`, `/aws/lambda/<fn>` (14 days) | Pure JSON lines, no secrets |
| CloudWatch metrics + alarms | namespace `RecipeOrganizer/Auth`, `AWS/SQS` | brute force, token theft, 5xx, admin probing, SSRF, quota, queue |
| EventBridge | `auth-cleanup-daily` (`rate(1 day)`) | Deletes expired codes/tokens/devices and unverified sign-ups |

Removed (the old model): the `auth-api` Lambda and its API Gateway `recipeauth`. The deploy script deletes
them from Floci if they are still there.

## Secrets on a new PC

The deploy needs `import-service/.env` (Neon passwords, `OTP_SECRET`, the Spoonacular key). It is **never**
in Git: get it privately from Ahmed Bassem. Without it the deploy prints a message and skips this service
(the copies stop after 3 tries); the rest of the app still runs. `JWT_SECRET` always comes from
`backend/.env`, so the Meal Plan API and this service share it on every PC.

## Useful commands (Git Bash)

```bash
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 MSYS_NO_PATHCONV=1
awsl() { aws --endpoint-url http://localhost:4566 "$@"; }
docker compose -f ../infra/floci/docker-compose.yml logs -f import-lb       # round robin + health changes
for i in 1 2 3 4 5 6; do curl -s -o /dev/null -D - http://localhost:8080/api/import-service/health | grep -i x-served-by; done
awsl logs filter-log-events --log-group-name /ecs/recipe-import --filter-pattern '{ $.type = "security" }' --query 'events[-5:].message' --output text
awsl cloudwatch describe-alarms --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
awsl iam get-role-policy --role-name recipe-ecs-task-role --policy-name recipe-ecs-task-role-permissions
```

## Lab / TA warnings we follow

- [x] `MSYS_NO_PATHCONV=1` in Git Bash.
- [x] Least privilege: no `*` actions, every resource named; Floci stores IAM but does not enforce it,
      so the policies are written exactly as real AWS needs them.
- [x] The image never contains `.env`, tests or keys (`.dockerignore` + only code folders copied), and the
      copies run as the unprivileged `node` user.
- [x] Secrets only in Secrets Manager; the compose file has only the secret's *name*.
- [x] The copies have no port on the PC: only the load balancer reaches them (like a private subnet).
- [x] Logs never contain passwords, codes or tokens; emails are masked.
- [x] Region `us-east-1`, account `000000000000` on Floci; the same script works on real AWS.
- [x] Cost: pay-per-request DynamoDB, 14-day log retention, small copies (min 2, max 4 on AWS).

## The website on S3 + CloudFront

**Open the website at http://recipe-organizer.localhost:4566** (CloudFront). The pages are in one S3 bucket
(`team07-meal-plan-web`): Omar's at the root, Shakib's in `recipes/` (both from `DEPLOY-FLOCI.bat`), mine in
`auth/`, `import/` and `ingredients/`:
```bash
bash import-service/infra/deploy/deploy-web.sh   # after START.bat and DEPLOY-FLOCI.bat
```
CloudFront distribution (alias `recipe-organizer.localhost`), made by that script:
- `/*` -> the S3 bucket (the pages).
- `/api/auth/*`, `/api/admin/*`, `/api/import*`, `/api/ingredients*` -> nginx -> load balancer -> the 3 copies.
- Pages and API share one address, so the login cookies (stay logged in, trusted device) work and stay
  `SameSite=Strict` (no CSRF), and my API needs no CORS there.
- A response headers policy adds what a bucket can't send: `X-Frame-Options: DENY` (no clickjacking),
  `X-Content-Type-Options: nosniff`, a referrer policy. Each page also carries its CSP as a `<meta>`.
- Floci refuses private CloudFront origins (SSRF protection); `docker-compose.yml` allows exactly one: `web`.
- Omar's pages call his API Gateway, which allows this address (`infra/floci/deploy/deploy.js`, CORS).
- "Log out" also stops trusting the device (safe on shared computers): the next login asks for a code.

The plain S3 address (`http://team07-meal-plan-web.s3-website-us-east-1.localhost:4566`) still works, but it
is another site than the API, so the strict cookies are not sent there: a login lasts 15 minutes.
On real AWS: the same distribution with an ACM certificate (HTTPS) and a Route 53 name.

## Known limits (honest)

- On this PC the website is plain http (no certificate); the AWS design uses HTTPS on the load balancer.
- The load balancer trusts the address nginx writes in `X-Forwarded-For`, so it has no port on the PC:
  only nginx can reach it (k6 tests go through nginx too). On AWS the ALB adds the true client address itself.
- My containers run as the non-root `node` user with a read-only file system, all Linux capabilities
  dropped and `no-new-privileges` (docker-compose.yml).
- Floci records ECS, the ALB and auto scaling but does not run them; the k6 tests (`scale/RESULTS.md`)
  show the same design working with real copies.
