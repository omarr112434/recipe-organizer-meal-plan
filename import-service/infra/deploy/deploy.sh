#!/usr/bin/env bash
# Sets up the AWS parts of the Import & Ingredient service (+ login) on Floci (or real AWS) with the
# AWS CLI. Safe to run again: every step creates what is missing and updates what exists. It runs
# inside the "auth-deploy" container (see infra/floci/docker-compose.yml), so it works the same on
# every team member's PC. The service ITSELF runs as 3 copies behind a load balancer
# (import-api-1/2/3 + import-lb in docker compose = ECS + ALB on real AWS, see infra/scale).
#
# What it builds (all least-privilege, all in us-east-1):
#   Secrets Manager  recipe-organizer/auth      database links, JWT / OTP secrets, Spoonacular key
#   SES              sender identity            the address the email codes are sent from
#   DynamoDB         AuthRateLimits             rate-limit counters shared by all copies (with TTL)
#   DynamoDB         ImportDrafts               1-hour import drafts (with TTL)
#   SQS              recipe-import-queue + recipe-import-dlq   import jobs, read by the import-worker Lambda
#   SNS              recipe-security-alerts     every alarm is sent here -> admin email (+ a test inbox queue)
#   IAM              recipe-ecs-task-role (the copies), auth-cleanup-role, import-worker-role
#   CloudWatch Logs  /ecs/recipe-import (the copies), /aws/lambda/<fn> (14-day retention)
#   Lambda           import-worker (queue jobs), auth-cleanup (daily clean-up)
#   EventBridge      auth-cleanup-daily         runs auth-cleanup once a day
#   CloudWatch       metric filters + alarms    failed logins, token theft, 5xx, forbidden, SSRF, quota, queue
# Removed (the old model): the auth-api Lambda and its API Gateway "recipeauth".
set -euo pipefail
export AWS_PAGER=""
cd "$(dirname "$0")/../.."   # import-service/

REGION="${AWS_REGION:-us-east-1}"
OLD_API_ID="recipeauth"              # the old API Gateway (removed below if it is still there)
TASK_ROLE="recipe-ecs-task-role"     # the role the copies (ECS tasks) run with
APP_LOG_GROUP="/ecs/recipe-import"   # the copies send their log lines here (see src/shared/log.js)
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
      Principal: { AWS: `arn:aws:iam::${account}:role/recipe-ecs-task-role` }, Action: "sqs:SendMessage", Resource: queue }] })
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
make_role() { # role-name policy-file [trust-file]: who may wear the role, and what it may do
  say "IAM role $1"
  exists aws iam get-role --role-name "$1" \
    || aws iam create-role --role-name "$1" --assume-role-policy-document "file://${3:-infra/iam/lambda-trust.json}" >/dev/null
  aws iam put-role-policy --role-name "$1" --policy-name "$1-permissions" --policy-document "$(policy "$2")"
}
# the copies of the service (ECS tasks): only ECS may wear this role (ecs-task-trust.json)
make_role "$TASK_ROLE" infra/iam/import-api-task-policy.json infra/iam/ecs-task-trust.json
make_role auth-cleanup-role infra/iam/auth-cleanup-policy.json
make_role import-worker-role infra/iam/import-worker-policy.json

# ------------------------------------------------------------------------------- 5. CloudWatch Logs
for group in "$APP_LOG_GROUP" /aws/lambda/auth-cleanup /aws/lambda/import-worker; do
  exists aws logs create-log-group --log-group-name "$group" || true
  aws logs put-retention-policy --log-group-name "$group" --retention-in-days 14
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
deploy_fn auth-cleanup src/cleanup.handler auth-cleanup-role 60
# 15 s: Spoonacular (up to 10 s) + normalizing; the queue's 90 s visibility is 6 x this
deploy_fn import-worker src/worker.handler import-worker-role 15

# The queue calls the worker (event source mapping): one job per call, at most 2 workers at once,
# and the worker reports exactly which job failed (so a job that worked is never repeated).
say "SQS -> import-worker"
if [ "$(aws lambda list-event-source-mappings --function-name import-worker --event-source-arn "$QUEUE_ARN" --query 'length(EventSourceMappings)' --output text)" = "0" ]; then
  aws lambda create-event-source-mapping --function-name import-worker --event-source-arn "$QUEUE_ARN" \
    --batch-size 1 --scaling-config MaximumConcurrency=2 --function-response-types ReportBatchItemFailures >/dev/null
fi

# ------------------------------------------------------------------------ 7. remove the old model
# The service used to run as ONE Lambda (auth-api) behind API Gateway "recipeauth". It now runs as
# 3 copies behind a load balancer, so the old pieces are deleted if they are still there
# (nothing is left that could be called by mistake, and no unused permissions stay around).
say "Removing the old API Gateway + auth-api Lambda (if present)"
exists aws apigatewayv2 get-api --api-id "$OLD_API_ID" && aws apigatewayv2 delete-api --api-id "$OLD_API_ID"
exists aws lambda get-function --function-name auth-api && aws lambda delete-function --function-name auth-api
if exists aws iam get-role --role-name auth-api-role; then
  for p in $(aws iam list-role-policies --role-name auth-api-role --query 'PolicyNames' --output text); do
    aws iam delete-role-policy --role-name auth-api-role --policy-name "$p"
  done
  aws iam delete-role --role-name auth-api-role
fi
exists aws logs describe-log-streams --log-group-name /aws/lambda/auth-api --limit 1   && aws logs delete-log-group --log-group-name /aws/lambda/auth-api || true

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
  aws logs put-metric-filter --log-group-name "$APP_LOG_GROUP" --filter-name "$1" \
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

say "Done. Website: http://localhost:8080/auth/login.html  (the service runs as import-api-1/2/3 behind import-lb)"
