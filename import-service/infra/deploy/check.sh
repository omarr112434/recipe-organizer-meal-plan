#!/usr/bin/env bash
# Checks every AWS service of the Auth service on Floci and prints PASS / FAIL.
# Run from the project folder in Git Bash (the app must be running: START.bat):
#   bash import-service/infra/deploy/check.sh
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 AWS_PAGER="" MSYS_NO_PATHCONV=1
AWS="aws --endpoint-url http://localhost:4566"
SITE="http://localhost:8080"
GATEWAY="http://recipeauth.execute-api.localhost.floci.io:4566"
pass=0; fail=0
ok()  { echo "PASS  $1"; pass=$((pass+1)); }
bad() { echo "FAIL  $1"; fail=$((fail+1)); }
check() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
status() { curl -s -o /dev/null -w "%{http_code}" "$@"; }

echo "== 1. API Gateway (front door)"
[ "$(status $GATEWAY/api/import-service/health)" = 200 ] && ok "allowed route reaches the code (200)" || bad "allowed route"
[ "$(curl -s -X PUT $GATEWAY/api/admin/users/x)" = '{"message":"Not Found"}' ] && ok "route not on the list is stopped by the gateway (404)" || bad "unknown route blocked"

echo "== 2. Lambda auth-api (the login code)"
check "function is Active" "[ \"\$($AWS lambda get-function --function-name auth-api --query Configuration.State --output text)\" = Active ]"
[ "$(status -X POST $SITE/api/auth/login -H 'Content-Type: application/json' -d '{"email":"check-wrong@gmail.com","password":"Wrong-Pass-123"}')" = 401 ] \
  && ok "wrong login through the website answers 401" || bad "wrong login answers 401"

echo "== 3. IAM (badges)"
P="$($AWS iam get-role-policy --role-name auth-api-role --policy-name auth-api-role-permissions --query PolicyDocument --output json)"
echo "$P" | grep -q '"Action": "\*"\|"Action": \["\*"\]' && bad "no wildcard actions" || ok "no wildcard (*) actions in auth-api-role"
echo "$P" | grep -q 'table/AuthRateLimits' && ok "DynamoDB access limited to AuthRateLimits" || bad "DynamoDB limited"
echo "$P" | grep -q 'secret:recipe-organizer/auth-' && ok "secret access limited to recipe-organizer/auth" || bad "secret limited"

echo "== 4. Secrets Manager (the safe)"
KEYS="$($AWS secretsmanager get-secret-value --secret-id recipe-organizer/auth --query SecretString --output text | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(Object.keys(JSON.parse(s)).join(',')))")"
case "$KEYS" in *JWT_SECRET*AUTH_DATABASE_URL*|*AUTH_DATABASE_URL*JWT_SECRET*) ok "secret holds: $KEYS (names only, values never printed)";; *) bad "secret keys";; esac
$AWS lambda get-function-configuration --function-name auth-api --query Environment.Variables --output json | grep -qiE 'postgres|JWT_SECRET"|OTP_SECRET"' \
  && bad "Lambda settings must not contain secrets" || ok "Lambda settings contain no secret values"

echo "== 5. SES (sends the codes)"
check "sender no-reply@recipe-organizer.test is registered" "$AWS sesv2 get-email-identity --email-identity no-reply@recipe-organizer.test"
MAIL="ses-check-$RANDOM@outlook.com"
curl -s -o /dev/null -X POST $SITE/api/auth/register -H 'Content-Type: application/json' \
  -d "{\"displayName\":\"SES Check\",\"email\":\"$MAIL\",\"password\":\"Ses-Check-Kitchen-7\",\"confirmPassword\":\"Ses-Check-Kitchen-7\"}"
sleep 2
curl -s http://localhost:4566/_aws/ses | grep -q "$MAIL" && ok "sign-up email delivered to SES ($MAIL, unverified: the clean-up removes it within a day)" || bad "sign-up email in SES"

echo "== 6. DynamoDB (counts tries)"
N="$($AWS dynamodb scan --table-name AuthRateLimits --select COUNT --query Count --output text)"
[ "${N:-0}" -gt 0 ] && ok "rate-limit counters stored ($N rows)" || bad "rate-limit counters"
check "rows delete themselves (TTL on expiresAt)" "$AWS dynamodb describe-time-to-live --table-name AuthRateLimits --query 'TimeToLiveDescription.AttributeName' --output text | grep -q expiresAt"

echo "== 7. CloudWatch (diary + alarms)"
sleep 2
LAST="$($AWS logs filter-log-events --log-group-name /aws/lambda/auth-api --query 'events[-1:].message' --output text)"
echo "$LAST" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{JSON.parse(s.trim());})" 2>/dev/null \
  && ok "log lines are pure JSON (filters can read them)" || bad "log lines are JSON"
echo "$LAST" | grep -qiE 'password|Wrong-Pass|code is' && bad "logs must not contain secrets" || ok "no password or code in the logs"
SUM="$($AWS cloudwatch get-metric-statistics --namespace RecipeOrganizer/Auth --metric-name FailedLogins \
  --start-time "$(date -u -d '-60 min' +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u -d '+5 min' +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Sum --query 'sum(Datapoints[].Sum)' --output text)"
case "$SUM" in ""|None|0|0.0) bad "FailedLogins metric counts wrong logins (got $SUM)";; *) ok "FailedLogins metric counts wrong logins ($SUM in the last hour)";; esac
A="$($AWS cloudwatch describe-alarms --query 'length(MetricAlarms[?starts_with(AlarmName,`auth-`)])' --output text)"
[ "$A" = 4 ] && ok "4 alarms exist (brute force, token theft, server errors, forbidden)" || bad "alarms ($A)"

echo "== 8. EventBridge (daily alarm clock)"
check "rule auth-cleanup-daily runs rate(1 day)" "[ \"\$($AWS events describe-rule --name auth-cleanup-daily --query ScheduleExpression --output text)\" = 'rate(1 day)' ]"
check "rule starts the auth-cleanup Lambda" "$AWS events list-targets-by-rule --rule auth-cleanup-daily --query 'Targets[0].Arn' --output text | grep -q function:auth-cleanup"

echo "== 9. Lambda auth-cleanup (the cleaner)"
OUT="$(mktemp)"
$AWS lambda invoke --function-name auth-cleanup --cli-binary-format raw-in-base64-out --payload '{}' "$(cygpath -w "$OUT" 2>/dev/null || echo "$OUT")" >/dev/null 2>&1
grep -q unverifiedUsers "$OUT" && ok "clean-up ran: $(cat "$OUT")" || bad "clean-up run"
rm -f "$OUT"

echo
echo "Result: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
