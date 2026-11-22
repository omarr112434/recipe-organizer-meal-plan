# Auth service on Floci (AWS) - Ahmed Bassem

`START.bat` (or `docker compose -f infra/floci/docker-compose.yml --profile app up -d --build`) runs the
one-shot container **auth-deploy**, which runs `deploy/deploy.sh` against Floci. Run it again any time:
every step creates what is missing and updates what exists.

```
browser -> nginx (localhost:8080) -> API Gateway "recipeauth" -> Lambda "auth-api" -> Neon Postgres (auth DB)
                                                                      |-> Secrets Manager  (DB URL, JWT/OTP secrets)
                                                                      |-> SES              (email codes)
                                                                      |-> DynamoDB         (rate-limit counters)
                                                                      '-> CloudWatch Logs  -> metric filters -> alarms
EventBridge "auth-cleanup-daily" -> Lambda "auth-cleanup" -> Neon (removes expired data)
```

| AWS service | Name | Why |
|---|---|---|
| Lambda | `auth-api`, `auth-cleanup` | Runs the same Express app (serverless-http); clean-up job |
| API Gateway (HTTP) | `recipeauth` (fixed id) | Only 6 routes reach the code; throttling 20 req/s, burst 50 |
| IAM | `auth-api-role`, `auth-cleanup-role` | One role per function, only its own resources (see `iam/`) |
| Secrets Manager | `recipe-organizer/auth` | Secrets are read at start-up, never stored in Lambda settings |
| SES | `no-reply@recipe-organizer.test` | Sends the 6-digit codes (Floci keeps them at `/_aws/ses`) |
| DynamoDB | `AuthRateLimits` (TTL `expiresAt`) | Rate limits shared by every Lambda copy |
| CloudWatch Logs | `/aws/lambda/auth-api`, `/aws/lambda/auth-cleanup` (14 days) | Pure JSON lines, no secrets |
| CloudWatch metrics + alarms | namespace `RecipeOrganizer/Auth` | brute force, token theft, 5xx, admin probing |
| EventBridge | `auth-cleanup-daily` (`rate(1 day)`) | Deletes expired codes/tokens/devices and unverified sign-ups |

## Secrets on a new PC

The deploy needs `import-service/.env` (Neon passwords, `OTP_SECRET`). It is **never** in Git: get it
privately from Ahmed Bassem. Without it the deploy prints a message, skips the auth service and exits
normally; the rest of the app still runs. `JWT_SECRET` always comes from `backend/.env`, so the Meal Plan
API and the auth service share it on every PC.

## Useful commands (Git Bash)

```bash
export AWS_PROFILE=floci MSYS_NO_PATHCONV=1
aws logs tail /aws/lambda/auth-api --since 15m --format short          # security events
aws cloudwatch describe-alarms --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
aws dynamodb scan --table-name AuthRateLimits --query 'Items[].[id.S,hits.N]' --output table
aws lambda invoke --function-name auth-cleanup out.json && cat out.json  # run the clean-up now
aws iam get-role-policy --role-name auth-api-role --policy-name auth-api-role-permissions
```

## Lab / TA warnings we follow

- [x] `MSYS_NO_PATHCONV=1` in Git Bash, `'$default'` stage in single quotes.
- [x] API address `http://<id>.execute-api.localhost.floci.io:4566`, not the Docker-only invoke URL.
- [x] `lambda add-permission` so only our API (and the EventBridge rule) can invoke the functions.
- [x] Least privilege: no `*` actions, every resource named; Floci stores IAM but does not enforce it,
      so the policies are written exactly as real AWS needs them.
- [x] The Lambda zip never contains `.env`, tests or keys (built from a clean image).
- [x] No secrets in Lambda environment variables (only the secret's *name*).
- [x] Logs never contain passwords, codes or tokens; emails are masked.
- [x] Region `us-east-1`, account `000000000000` on Floci; same script works on real AWS.
- [x] Cost: pay-per-request DynamoDB, 14-day log retention, small Lambda memory.

## Known limits (honest)

- Floci's API Gateway does not add the caller's IP to `X-Forwarded-For`; nginx sets it. Someone calling
  the gateway port directly could pick their own IP for rate limiting. Floci only listens on 127.0.0.1,
  and on real AWS the gateway adds the true IP itself, so this only affects the local copy.
- Floci accepts the throttling settings but may not enforce them; the DynamoDB per-IP limits always apply.
