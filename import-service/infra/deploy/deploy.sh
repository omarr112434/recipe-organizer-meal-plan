#!/usr/bin/env bash
# Deploys the Auth service to Floci (or real AWS) with the AWS CLI. Safe to run again: every step
# creates what is missing and updates what exists. It runs inside the "auth-deploy" container
# (see infra/floci/docker-compose.yml), so it works the same on every team member's PC.
#
# What it builds (all least-privilege, all in us-east-1):
#   Secrets Manager  recipe-organizer/auth      the DB URL, JWT_SECRET, OTP_SECRET (never in Lambda settings)
#   SES              sender identity            the address the codes are sent from
#   DynamoDB         AuthRateLimits             shared rate-limit counters (with TTL)
#   DynamoDB         ImportDrafts               1-hour import drafts (with TTL)
#   IAM              auth-api-role, auth-cleanup-role   one role per function, only what it needs
#   CloudWatch Logs  /aws/lambda/auth-api, /aws/lambda/auth-cleanup (14-day retention)
#   Lambda           auth-api (the Express app), auth-cleanup (daily clean-up)
#   API Gateway      recipeauth                 only our routes; everything else is stopped (404)
#   EventBridge      auth-cleanup-daily         runs auth-cleanup once a day
#   CloudWatch       metric filters + alarms    failed logins, token theft, 5xx, forbidden, rate limits
#   SNS              recipe-security-alerts     every alarm is sent here -> admin email (+ a test inbox queue)
#   SQS              recipe-import-queue + recipe-import-dlq   import jobs, read by the import-worker Lambda
set -euo pipefail
export AWS_PAGER=""
cd "$(dirname "$0")/../.."   # import-service/

REGION="${AWS_REGION:-us-east-1}"
API_ID="recipeauth"                  # fixed id, so the website can always find the API
SECRET_NAME="recipe-organizer/auth"
TABLE="AuthRateLimits"
DRAFTS_TABLE="ImportDrafts"
# Where confirmed imports are saved: the Recipe Library API. In Docker mode it is the "api"
# container on the same network (team07_net) as the Lambda containers.
RECIPE_LIBRARY_URL="${RECIPE_LIBRARY_URL:-http://api:3000}"
SES_FROM="${SES_FROM:-no-reply@recipe-organizer.test}"
ALERT_EMAIL="${ALERT_EMAIL:-admin@recipe-organizer.test}"   # who gets the security alarms
TOPIC_NAME="recipe-security-alerts"
QUEUE_NAME="recipe-import-queue"
DLQ_NAME="recipe-import-dlq"
INBOX_NAME="recipe-alerts-inbox"     # test subscriber: keeps every alert so it can be shown (Floci keeps no emails)
RUNTIME="nodejs22.x"

say() { printf '\n== %s\n' "$*"; }
exists() { "$@" >/dev/null 2>&1; }

# ---------------------------------------------------------------------------------- 0. secrets present?
missing=()
for name in JWT_SECRET OTP_SECRET AUTH_DATABASE_URL; do
  [ -n "${!name:-}" ] || missing+=("$name")
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Auth service NOT deployed: missing ${missing[*]}."
  echo "Put import-service/.env on this PC (get it privately from Ahmed Bassem, never through Git)."
  echo "The rest of the app keeps working."
  exit 0
fi

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
say "Account $ACCOUNT, region $REGION"

# -------------------------------------------------------------------------------------------- 1. SES
say "SES sender $SES_FROM"
exists aws sesv2 get-email-identity --email-identity "$SES_FROM" \
  || aws sesv2 create-email-identity --email-identity "$SES_FROM" >/dev/null

# --------------------------------------------------------------------------------------- 2. DynamoDB
say "DynamoDB table $TABLE"
if ! exists aws dynamodb describe-table --table-name "$TABLE"; then
  aws dynamodb create-table --table-name "$TABLE" \
    --attribute-definitions AttributeName=id,AttributeType=S \
    --key-schema AttributeName=id,KeyType=HASH \
    --billing-mode PAY_PER_REQUEST >/dev/null
  aws dynamodb wait table-exists --table-name "$TABLE"
fi
aws dynamodb update-time-to-live --table-name "$TABLE" \
  --time-to-live-specification Enabled=true,AttributeName=expiresAt >/dev/null 2>&1 || true

# Import drafts: key (userId, id), so a user can only ever reach their own drafts (no IDOR).
# TTL deletes a draft after 1 hour (Spoonacular's terms); the code also refuses expired ones.
say "DynamoDB table $DRAFTS_TABLE"
if ! exists aws dynamodb describe-table --table-name "$DRAFTS_TABLE"; then
  aws dynamodb create-table --table-name "$DRAFTS_TABLE" \
    --attribute-definitions AttributeName=userId,AttributeType=S AttributeName=id,AttributeType=S \
    --key-schema AttributeName=userId,KeyType=HASH AttributeName=id,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST >/dev/null
  aws dynamodb wait table-exists --table-name "$DRAFTS_TABLE"
fi
aws dynamodb update-time-to-live --table-name "$DRAFTS_TABLE" \
  --time-to-live-specification Enabled=true,AttributeName=expiresAt >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------- 2b. SNS: security alerts
# Every CloudWatch alarm below publishes here; SNS pushes a copy to every subscriber.
# The JSON documents are built with node (JSON.stringify), so no quote can ever break them.
say "SNS topic $TOPIC_NAME"
TOPIC_ARN="$(aws sns create-topic --name "$TOPIC_NAME" --attributes KmsMasterKeyId=alias/aws/sns --query TopicArn --output text)"
# only OUR CloudWatch alarms may publish (no one can send fake or scary alerts to the admins)
TOPIC_POLICY="$(node -e '
  const [topic, account, region] = process.argv.slice(1);
  console.log(JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: "OnlyOurCloudWatchAlarms", Effect: "Allow",
    Principal: { Service: "cloudwatch.amazonaws.com" }, Action: "sns:Publish", Resource: topic,
    Condition: { ArnLike: { "aws:SourceArn": `arn:aws:cloudwatch:${region}:${account}:alarm:*` } } }] }));
' "$TOPIC_ARN" "$ACCOUNT" "$REGION")"
aws sns set-topic-attributes --topic-arn "$TOPIC_ARN" --attribute-name Policy --attribute-value "$TOPIC_POLICY"
# the admin's email (on real AWS it must be confirmed from the email before anything is delivered)
aws sns subscribe --topic-arn "$TOPIC_ARN" --protocol email --notification-endpoint "$ALERT_EMAIL" >/dev/null
# a test inbox queue that keeps every alert (evidence on Floci); only this topic may write to it
INBOX_URL="$(aws sqs create-queue --queue-name "$INBOX_NAME" --attributes SqsManagedSseEnabled=true --query QueueUrl --output text)"
INBOX_ARN="arn:aws:sqs:$REGION:$ACCOUNT:$INBOX_NAME"
INBOX_ATTRS="$(node -e '
  const [queue, topic] = process.argv.slice(1);
  console.log(JSON.stringify({ Policy: JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: "OnlyOurAlertTopic", Effect: "Allow",
    Principal: { Service: "sns.amazonaws.com" }, Action: "sqs:SendMessage", Resource: queue,
    Condition: { ArnEquals: { "aws:SourceArn": topic } } }] }) }));
' "$INBOX_ARN" "$TOPIC_ARN")"
aws sqs set-queue-attributes --queue-url "$INBOX_URL" --attributes "$INBOX_ATTRS"
if ! aws sns list-subscriptions-by-topic --topic-arn "$TOPIC_ARN" --query 'Subscriptions[].Endpoint' --output text | grep -qF "$INBOX_ARN"; then
  aws sns subscribe --topic-arn "$TOPIC_ARN" --protocol sqs --notification-endpoint "$INBOX_ARN" \
    --attributes RawMessageDelivery=true >/dev/null
fi

# ---------------------------------------------------------------------------- 2c. SQS: import queue
# Imports wait in line here; the import-worker Lambda takes them, at most 2 at a time.
#   visibility 90 s = 6 x the worker's 15 s time limit (AWS's advice), so a job is never handled twice
#   retention 1 hour (a draft only lives 1 hour), long polling 20 s, encrypted at rest
#   3 failed tries -> the dead-letter queue (kept 4 days for the admin; an alarm watches it)
say "SQS queues $QUEUE_NAME + $DLQ_NAME"
DLQ_URL="$(aws sqs create-queue --queue-name "$DLQ_NAME" --attributes SqsManagedSseEnabled=true,MessageRetentionPeriod=345600 --query QueueUrl --output text)"
DLQ_ARN="arn:aws:sqs:$REGION:$ACCOUNT:$DLQ_NAME"
QUEUE_ARN="arn:aws:sqs:$REGION:$ACCOUNT:$QUEUE_NAME"
QUEUE_ATTRS="$(node -e '
  const [dlq, queue, account] = process.argv.slice(1);
  console.log(JSON.stringify({
    SqsManagedSseEnabled: "true", VisibilityTimeout: "90", MessageRetentionPeriod: "3600", ReceiveMessageWaitTimeSeconds: "20",
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlq, maxReceiveCount: "3" }),
    // only the import service (its role) may ADD jobs
    Policy: JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: "OnlyTheImportService", Effect: "Allow",
      Principal: { AWS: `arn:aws:iam::${account}:role/auth-api-role` }, Action: "sqs:SendMessage", Resource: queue }] })
  }));
' "$DLQ_ARN" "$QUEUE_ARN" "$ACCOUNT")"
if QUEUE_URL="$(aws sqs get-queue-url --queue-name "$QUEUE_NAME" --query QueueUrl --output text 2>/dev/null)"; then
  aws sqs set-queue-attributes --queue-url "$QUEUE_URL" --attributes "$QUEUE_ATTRS"
else
  QUEUE_URL="$(aws sqs create-queue --queue-name "$QUEUE_NAME" --attributes "$QUEUE_ATTRS" --query QueueUrl --output text)"
fi

# -------------------------------------------------------------------------------- 3. Secrets Manager
# The JSON is built by node straight from the environment and written to a private temp file:
# the values never appear on screen or in the shell history.
say "Secrets Manager $SECRET_NAME"
umask 077
SECRET_FILE="$(mktemp)"
trap 'rm -f "$SECRET_FILE"' EXIT
node -e '
  const keys = ["JWT_SECRET", "OTP_SECRET", "AUTH_DATABASE_URL", "INGREDIENTS_DATABASE_URL", "RECIPE_API_KEY"];
  const out = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k];
  require("fs").writeFileSync(process.argv[1], JSON.stringify(out));
' "$SECRET_FILE"
if exists aws secretsmanager describe-secret --secret-id "$SECRET_NAME"; then
  aws secretsmanager put-secret-value --secret-id "$SECRET_NAME" --secret-string "file://$SECRET_FILE" >/dev/null
else
  aws secretsmanager create-secret --name "$SECRET_NAME" \
    --description "Auth service: database URL and signing secrets" \
    --secret-string "file://$SECRET_FILE" >/dev/null
fi
rm -f "$SECRET_FILE"

# --------------------------------------------------------------------------------------------- 4. IAM
policy() { sed -e "s#\${REGION}#$REGION#g" -e "s#\${ACCOUNT}#$ACCOUNT#g" -e "s#\${SES_FROM}#$SES_FROM#g" "$1"; }
make_role() { # role-name policy-file
  say "IAM role $1"
  exists aws iam get-role --role-name "$1" \
    || aws iam create-role --role-name "$1" --assume-role-policy-document file://infra/iam/lambda-trust.json >/dev/null
  aws iam put-role-policy --role-name "$1" --policy-name "$1-permissions" --policy-document "$(policy "$2")"
}
make_role auth-api-role infra/iam/auth-api-policy.json
make_role auth-cleanup-role infra/iam/auth-cleanup-policy.json
make_role import-worker-role infra/iam/import-worker-policy.json

# ------------------------------------------------------------------------------- 5. CloudWatch Logs
for fn in auth-api auth-cleanup import-worker; do
  exists aws logs create-log-group --log-group-name "/aws/lambda/$fn" || true
  aws logs put-retention-policy --log-group-name "/aws/lambda/$fn" --retention-in-days 14
done

# ------------------------------------------------------------------------------------------ 6. Lambda
say "Packaging the code (no .env, no tests: they are not in this image)"
rm -f /tmp/auth.zip
zip -qr /tmp/auth.zip src auth/backend auth/frontend ingredients/backend ingredients/frontend \
  import/backend import/frontend node_modules package.json

ENV_VARS="Variables={NODE_ENV=production,SECRET_ID=$SECRET_NAME,RATE_LIMIT_TABLE=$TABLE,IMPORT_DRAFTS_TABLE=$DRAFTS_TABLE,IMPORT_QUEUE_URL=$QUEUE_URL,RECIPE_LIBRARY_URL=$RECIPE_LIBRARY_URL,SES_FROM=$SES_FROM,COOKIE_SECURE=${COOKIE_SECURE:-false},TRUST_PROXY=1,CORS_ORIGINS=${CORS_ORIGINS:-http://localhost:8080}}"

deploy_fn() { # name handler role timeout
  say "Lambda $1"
  if exists aws lambda get-function --function-name "$1"; then
    aws lambda update-function-code --function-name "$1" --zip-file fileb:///tmp/auth.zip >/dev/null
    aws lambda wait function-updated-v2 --function-name "$1"
    aws lambda update-function-configuration --function-name "$1" --handler "$2" --timeout "$4" \
      --memory-size 512 --environment "$ENV_VARS" >/dev/null
  else
    aws lambda create-function --function-name "$1" --runtime "$RUNTIME" --handler "$2" \
      --role "arn:aws:iam::$ACCOUNT:role/$3" --zip-file fileb:///tmp/auth.zip \
      --timeout "$4" --memory-size 512 --environment "$ENV_VARS" >/dev/null
  fi
  aws lambda wait function-active-v2 --function-name "$1"
}
# 25 s: an import waits for Spoonacular (up to 10 s) and the Recipe Library (up to 8 s)
deploy_fn auth-api src/lambda.handler auth-api-role 25
deploy_fn auth-cleanup src/cleanup.handler auth-cleanup-role 60
# 15 s: Spoonacular (up to 10 s) + normalizing; the queue's 90 s visibility is 6 x this
deploy_fn import-worker src/worker.handler import-worker-role 15
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:auth-api"

# The queue calls the worker (event source mapping): one job per call, at most 2 workers at once,
# and the worker reports exactly which job failed (so a job that worked is never repeated).
say "SQS -> import-worker"
if [ "$(aws lambda list-event-source-mappings --function-name import-worker --event-source-arn "$QUEUE_ARN" --query 'length(EventSourceMappings)' --output text)" = "0" ]; then
  aws lambda create-event-source-mapping --function-name import-worker --event-source-arn "$QUEUE_ARN" \
    --batch-size 1 --scaling-config MaximumConcurrency=2 --function-response-types ReportBatchItemFailures >/dev/null
fi

# ------------------------------------------------------------------------------------- 7. API Gateway
say "API Gateway $API_ID"
exists aws apigatewayv2 get-api --api-id "$API_ID" \
  || aws apigatewayv2 create-api --name recipe-auth-api --protocol-type HTTP --tags _custom_id_=$API_ID >/dev/null

INTEGRATION_ID="$(aws apigatewayv2 get-integrations --api-id "$API_ID" --query 'Items[0].IntegrationId' --output text)"
if [ "$INTEGRATION_ID" = "None" ] || [ -z "$INTEGRATION_ID" ]; then
  INTEGRATION_ID="$(aws apigatewayv2 create-integration --api-id "$API_ID" --integration-type AWS_PROXY \
    --payload-format-version 2.0 --integration-uri "$FN_ARN" --query IntegrationId --output text)"
fi

# Only these routes reach the code. Any other method or path is answered 404 by the gateway itself.
ROUTES=(
  "GET /api/import-service/health"
  # login (auth)
  "POST /api/auth/{proxy+}"
  "GET /api/auth/me"
  "GET /api/admin/users"
  "PATCH /api/admin/users/{id}/role"
  "DELETE /api/admin/users/{id}"
  "GET /auth/{proxy+}"
  # ingredient dictionary (any logged-in user) and its admin page (admins only, checked in the code)
  "GET /api/ingredients"
  "GET /api/ingredients/options"
  "POST /api/ingredients/normalize"
  "GET /api/admin/ingredients"
  "POST /api/admin/ingredients"
  "PATCH /api/admin/ingredients/{id}"
  "DELETE /api/admin/ingredients/{id}"
  "POST /api/admin/ingredients/{id}/aliases"
  "DELETE /api/admin/ingredients/{id}/aliases/{alias}"
  "GET /ingredients/{proxy+}"
  # recipe import
  "POST /api/import"
  "GET /api/import/drafts/{id}"
  "PATCH /api/import/drafts/{id}"
  "DELETE /api/import/drafts/{id}"
  "POST /api/import/drafts/{id}/confirm"
  "GET /import/{proxy+}"
)
# one route per line, compared whole (so "GET /api/ingredients" is not mistaken for ".../options")
EXISTING="$(aws apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey' --output text | tr '\t' '\n')"
for route in "${ROUTES[@]}"; do
  if ! printf '%s\n' "$EXISTING" | grep -qxF "$route"; then
    aws apigatewayv2 create-route --api-id "$API_ID" --route-key "$route" --target "integrations/$INTEGRATION_ID" >/dev/null
  fi
done

# throttling at the front door: at most 20 requests/second on average, bursts of 50
if exists aws apigatewayv2 get-stage --api-id "$API_ID" --stage-name '$default'; then
  aws apigatewayv2 update-stage --api-id "$API_ID" --stage-name '$default' \
    --default-route-settings ThrottlingBurstLimit=50,ThrottlingRateLimit=20 >/dev/null
else
  aws apigatewayv2 create-stage --api-id "$API_ID" --stage-name '$default' --auto-deploy \
    --default-route-settings ThrottlingBurstLimit=50,ThrottlingRateLimit=20 >/dev/null
fi

# only THIS API may call the function
aws lambda add-permission --function-name auth-api --statement-id apigw-invoke \
  --action lambda:InvokeFunction --principal apigateway.amazonaws.com \
  --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*" >/dev/null 2>&1 || true

# ------------------------------------------------------------------------------------ 8. EventBridge
say "EventBridge schedule auth-cleanup-daily"
RULE_ARN="$(aws events put-rule --name auth-cleanup-daily --schedule-expression 'rate(1 day)' \
  --description 'Daily clean-up of expired auth data' --query RuleArn --output text)"
aws events put-targets --rule auth-cleanup-daily \
  --targets "Id=auth-cleanup,Arn=arn:aws:lambda:$REGION:$ACCOUNT:function:auth-cleanup" >/dev/null
aws lambda add-permission --function-name auth-cleanup --statement-id events-invoke \
  --action lambda:InvokeFunction --principal events.amazonaws.com --source-arn "$RULE_ARN" >/dev/null 2>&1 || true

# ------------------------------------------------------------------- 9. CloudWatch metric filters + alarms
say "CloudWatch metric filters and alarms"
NS="RecipeOrganizer/Auth"
filter() { # name pattern
  aws logs put-metric-filter --log-group-name /aws/lambda/auth-api --filter-name "$1" \
    --filter-pattern "$2" --metric-transformations "metricName=$1,metricNamespace=$NS,metricValue=1,defaultValue=0"
}
filter FailedLogins  '{ $.type = "security" && $.event = "login" && $.outcome = "bad_credentials" }'
filter LockedLogins  '{ $.type = "security" && $.event = "login" && $.outcome = "locked" }'
filter TokenTheft    '{ $.type = "security" && $.event = "refresh_reuse_detected" }'
filter Forbidden     '{ $.type = "security" && $.event = "forbidden" }'
filter RateLimited   '{ $.type = "security" && $.event = "rate_limited" }'
filter ServerErrors  '{ $.level = "error" && $.msg = "unhandled error" }'
filter BlockedImports '{ $.type = "security" && $.event = "import_blocked" }'
filter LimitedImports '{ $.type = "security" && $.event = "import_limited" }'

# every alarm tells the SNS topic when it fires AND when it is fine again
alarm() { # name metric threshold description
  aws cloudwatch put-metric-alarm --alarm-name "$1" --alarm-description "$4" --namespace "$NS" \
    --metric-name "$2" --statistic Sum --period 300 --evaluation-periods 1 --threshold "$3" \
    --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data notBreaching \
    --alarm-actions "$TOPIC_ARN" --ok-actions "$TOPIC_ARN"
}
alarm auth-brute-force   FailedLogins 10 "10+ wrong passwords in 5 minutes: possible password guessing"
alarm auth-token-theft   TokenTheft   1  "A refresh token was reused: a session was probably stolen"
alarm auth-server-errors ServerErrors 5  "5+ server errors in 5 minutes"
alarm auth-forbidden     Forbidden    20 "20+ forbidden requests in 5 minutes: someone probing admin routes"
alarm import-ssrf-probe  BlockedImports 3 "3+ blocked import links in 5 minutes: someone trying to reach private addresses (SSRF)"
alarm import-quota-abuse LimitedImports 10 "10+ refused imports in 5 minutes: someone trying to use up the Spoonacular quota"

# the import queue: a job failed 3 times (dead-letter queue), or jobs wait more than 5 minutes
aws cloudwatch put-metric-alarm --alarm-name import-dlq-not-empty \
  --alarm-description "An import failed 3 times and is in the dead-letter queue" \
  --namespace AWS/SQS --metric-name ApproximateNumberOfMessagesVisible --dimensions Name=QueueName,Value=$DLQ_NAME \
  --statistic Maximum --period 60 --evaluation-periods 1 --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching --alarm-actions "$TOPIC_ARN" --ok-actions "$TOPIC_ARN"
aws cloudwatch put-metric-alarm --alarm-name import-queue-backlog \
  --alarm-description "Imports are waiting more than 5 minutes: the worker is stuck or too slow" \
  --namespace AWS/SQS --metric-name ApproximateAgeOfOldestMessage --dimensions Name=QueueName,Value=$QUEUE_NAME \
  --statistic Maximum --period 60 --evaluation-periods 5 --threshold 300 --comparison-operator GreaterThanOrEqualToThreshold \
  --treat-missing-data notBreaching --alarm-actions "$TOPIC_ARN" --ok-actions "$TOPIC_ARN"

say "Done. Auth API: http://$API_ID.execute-api.localhost.floci.io:4566  (website: http://localhost:8080/auth/login.html)"
