# SNS and SQS: build them by hand

Import & Ingredient service (Ahmed Bassem). Every command below was tested on Floci.

> **Status (2026-11-24):** both parts are **built automatically** by `infra/deploy/deploy.sh` on every `START.bat`, and the code from Section 2.2 is done (`src/worker.js`, `import/backend/services/import-queue.js`, the import page's waiting step) and tested. This guide explains each piece and shows how to build it **by hand** (for learning or the discussion). The tests in Sections 1.2 and 2.3 work against the deployed setup as they are.
>
> **Verified live:**
> - Alarm drill → alert in the inbox.
> - A real SSRF attack → `import-ssrf-probe` alarm → alert in the inbox.
> - Import → 202 → the worker filled the draft in about 10 s.
> - A bad job → 3 tries → dead-letter queue after about 290 s → `import-dlq-not-empty` alarm → alert in the inbox.

**Before every session**, open **Git Bash** in the project folder and run:
```bash
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 MSYS_NO_PATHCONV=1
awsl() { aws --endpoint-url http://localhost:4566 "$@"; }
ACCOUNT=000000000000
```
- Line 1: Floci's dummy keys (not a secret) and the region. The last setting stops Git Bash from turning `/api/...` into a Windows path.
- Line 2: `awsl` = "aws, but talk to Floci".
- Line 3: Floci's fake AWS account number, used in ARNs (the unique IDs of AWS resources).

---

# Part 1: SNS, security alerts by email

**What:** a **topic** is a loudspeaker. Something **publishes** one message to it, and SNS **pushes** a copy to every **subscriber** (email, SMS, an SQS queue, a Lambda). It stores nothing: whoever isn't subscribed misses it.

**Why in this project:** you already have 6 CloudWatch alarms (failed logins, token theft, admin probing, server errors, SSRF attempts, quota abuse), but **none of them tells anyone**. Today they only change colour in the console. With SNS, an admin gets an email the moment one fires.

**How it works:**
```
attack -> the app writes a log line -> a metric filter counts it -> the alarm crosses its limit
       -> the alarm PUBLISHES to the topic -> SNS emails every subscriber
```
The app code doesn't change at all: **CloudWatch** publishes, not your code.

## Section 1.1: Build it

**Step 1: Create the topic, encrypted at rest**
```bash
TOPIC=$(awsl sns create-topic --name recipe-security-alerts --attributes KmsMasterKeyId=alias/aws/sns --query TopicArn --output text)
echo "TOPIC=$TOPIC"
```
`KmsMasterKeyId=alias/aws/sns` means messages waiting inside SNS are **encrypted with KMS**.

**Step 2: Only CloudWatch alarms may publish (topic policy)**
```bash
awsl sns set-topic-attributes --topic-arn $TOPIC --attribute-name Policy --attribute-value "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"OnlyOurCloudWatchAlarms\",\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"cloudwatch.amazonaws.com\"},\"Action\":\"sns:Publish\",\"Resource\":\"$TOPIC\",\"Condition\":{\"ArnLike\":{\"aws:SourceArn\":\"arn:aws:cloudwatch:us-east-1:$ACCOUNT:alarm:*\"}}}]}"
```
- **`Principal`** = **who** may publish: only the CloudWatch service.
- **`Condition aws:SourceArn`** = and only for **alarms in our own account**.
- Why it matters: nobody can send fake "all clear" or scary messages to your admins through this topic (no spoofed alerts).

**Step 3: Subscribe the admin's email**
```bash
awsl sns subscribe --topic-arn $TOPIC --protocol email --notification-endpoint admin@recipe-organizer.test --query SubscriptionArn --output text
```
- On real AWS this prints `pending confirmation` and the admin receives an email with a **Confirm** link. **Nothing is delivered until it's clicked.** This stops anyone subscribing a stranger's inbox (spam) or a mailbox they control (spying).
- Floci confirms it straight away and prints a subscription ARN.

**Step 4: A test inbox, so you can SEE the alerts (Floci doesn't keep the emails)**
```bash
INBOX=$(awsl sqs create-queue --queue-name recipe-alerts-inbox --attributes SqsManagedSseEnabled=true --query QueueUrl --output text)
INBOX_ARN=$(awsl sqs get-queue-attributes --queue-url $INBOX --attribute-names QueueArn --query Attributes.QueueArn --output text)
awsl sqs set-queue-attributes --queue-url $INBOX --attributes "{\"Policy\":\"{\\\"Version\\\":\\\"2012-10-17\\\",\\\"Statement\\\":[{\\\"Effect\\\":\\\"Allow\\\",\\\"Principal\\\":{\\\"Service\\\":\\\"sns.amazonaws.com\\\"},\\\"Action\\\":\\\"sqs:SendMessage\\\",\\\"Resource\\\":\\\"$INBOX_ARN\\\",\\\"Condition\\\":{\\\"ArnEquals\\\":{\\\"aws:SourceArn\\\":\\\"$TOPIC\\\"}}}]}\"}"
awsl sns subscribe --topic-arn $TOPIC --protocol sqs --notification-endpoint $INBOX_ARN --attributes RawMessageDelivery=true --query SubscriptionArn --output text
```
- A second subscriber: a small queue that **keeps** every alert, so you can read them and take screenshots.
- Its **queue policy** says only **this topic** may put messages in it.
- On real AWS you could skip this and just read the email.

**Step 5: Connect your 6 alarms to the topic**
An alarm is updated by sending its **whole definition again** plus `--alarm-actions` (who to tell when it fires) and `--ok-actions` (who to tell when it's fine again):
```bash
alarm() { # name metric threshold description
  awsl cloudwatch put-metric-alarm --alarm-name "$1" --alarm-description "$4" --namespace RecipeOrganizer/Auth \
    --metric-name "$2" --statistic Sum --period 300 --evaluation-periods 1 --threshold "$3" \
    --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data notBreaching \
    --alarm-actions $TOPIC --ok-actions $TOPIC
}
alarm auth-brute-force   FailedLogins   10 "10+ wrong passwords in 5 minutes: possible password guessing"
alarm auth-token-theft   TokenTheft     1  "A refresh token was reused: a session was probably stolen"
alarm auth-server-errors ServerErrors   5  "5+ server errors in 5 minutes"
alarm auth-forbidden     Forbidden      20 "20+ forbidden requests in 5 minutes: someone probing admin routes"
alarm import-ssrf-probe  BlockedImports 3  "3+ blocked import links in 5 minutes: someone trying to reach private addresses (SSRF)"
alarm import-quota-abuse LimitedImports 10 "10+ refused imports in 5 minutes: someone trying to use up the Spoonacular quota"
awsl cloudwatch describe-alarms --alarm-name-prefix auth- --query 'MetricAlarms[].[AlarmName,length(AlarmActions)]' --output text
awsl cloudwatch describe-alarms --alarm-name-prefix import- --query 'MetricAlarms[].[AlarmName,length(AlarmActions)]' --output text
```
- `alarm() {…}` is a small helper so you don't repeat the long command 6 times.
- **Period 300 + evaluation periods 1** = count over **5 minutes**, judge once.
- **`treat-missing-data notBreaching`** = no log lines means "fine", not "broken".
- The last two lines should show each alarm with **1** action (before: 0).

**Step 6: Make sure the deploy script keeps the link**
`import-service/infra/deploy/deploy.sh` re-creates the alarms on every `START.bat`, **without** actions. So the link from step 5 would be lost on the next deploy. Add the topic and the actions to the script's `alarm()` function, the same as step 5. Ask Claude to make that one change; it's in your own file.

## Section 1.2: Test and prove it

**Test 1: An alarm drill (no attack needed)**
```bash
awsl cloudwatch set-alarm-state --alarm-name import-ssrf-probe --state-value ALARM --state-reason "Drill: 3 blocked SSRF links in 5 minutes"
sleep 3
awsl sqs receive-message --queue-url $INBOX --wait-time-seconds 5 --query 'Messages[0].Body' --output text
```
You should see the alert: the alarm name, `"NewStateValue":"ALARM"` and your reason. This is exactly what the admin's email contains. Take a screenshot (report section 11).

**Test 2: A real attack triggers it**
Log in on the website, open the import page and paste **3 blocked links within 5 minutes**:
- `http://169.254.169.254/latest/meta-data/`
- `https://localhost/x`
- `https://10.0.0.5/`

CloudWatch updates its metrics about once a minute, so wait 1–2 minutes, then:
```bash
awsl cloudwatch describe-alarms --alarm-names import-ssrf-probe --query 'MetricAlarms[0].StateValue' --output text
awsl sqs receive-message --queue-url $INBOX --wait-time-seconds 10 --query 'Messages[0].Body' --output text
```

**Test 3: Who is subscribed**
```bash
awsl sns list-subscriptions-by-topic --topic-arn $TOPIC --query 'Subscriptions[].[Protocol,Endpoint]' --output table
```

**Security points for the report:**

| Point | How |
|---|---|
| Only our alarms can publish | Topic policy: principal CloudWatch, source = our account's alarms |
| Subscriptions are approved | Email must be confirmed before anything is delivered |
| Messages encrypted at rest | `KmsMasterKeyId=alias/aws/sns` |
| No personal data in alerts | Alarms send **counts** and alarm names, never emails, passwords or tokens |
| The app can't spam admins | The app has **no** `sns:Publish` permission at all; only CloudWatch publishes |

---

# Part 2: SQS, an import queue with a dead-letter queue

**What:** a **queue** holds messages until a **worker** takes them. One worker handles each message, at its own pace. Messages are kept until processed (up to the retention time), so nothing is lost if the worker is busy.

**Why in this project:** an import calls Spoonacular, which is **slow** (up to 10 s) and **limited** (50 calls a day).
- **Without a queue,** a rush of imports means requests time out, people retry, and the quota is gone in minutes.
- **With a queue,** each import request is accepted immediately, waits in line, and a worker processes **2 at a time**. A broken link can't loop forever: after 3 failed tries it moves to a **dead-letter queue (DLQ)** for an admin to look at.

**How it works:**
```
1. User pastes a link -> import service: login, SSRF check, budget check
2. It saves a draft with status "reading", sends {draftId, link} to the queue, answers 202 Accepted
3. Worker Lambda receives the message -> calls Spoonacular -> normalizes -> draft becomes "draft"
4. The page asks "is my draft ready?" every 2 seconds (GET /api/import/drafts/{id})
5. The worker fails? The message becomes visible again after the visibility timeout and is retried
6. 3 failed tries -> the message moves to the DLQ -> the DLQ alarm -> SNS email
```

**Key terms:**

| Term | Meaning | Our value |
|---|---|---|
| Visibility timeout | While a worker handles a message, others can't see it. If the worker doesn't finish (crash), it reappears for a retry | 90 s (AWS advises 6× the worker's time limit of 15 s) |
| Retention | How long an unprocessed message is kept | 1 hour (a draft is only useful for 1 hour anyway) |
| maxReceiveCount | Tries before a message moves to the DLQ | 3 |
| DLQ retention | How long failed messages are kept to investigate | 4 days |
| Worker concurrency | Workers running at once | 2 (protects the 50-a-day quota and Neon) |

## Section 2.1: Build it

**Step 1: The dead-letter queue (create it first, the main queue points to it)**
```bash
DLQ=$(awsl sqs create-queue --queue-name recipe-import-dlq --attributes SqsManagedSseEnabled=true,MessageRetentionPeriod=345600 --query QueueUrl --output text)
DLQ_ARN=$(awsl sqs get-queue-attributes --queue-url $DLQ --attribute-names QueueArn --query Attributes.QueueArn --output text)
echo "DLQ=$DLQ_ARN"
```
- `SqsManagedSseEnabled=true` = messages **encrypted at rest**.
- `345600` seconds = 4 days.

**Step 2: The import queue, with the redrive policy pointing to the DLQ**
```bash
QUEUE=$(awsl sqs create-queue --queue-name recipe-import-queue --attributes "{\"SqsManagedSseEnabled\":\"true\",\"VisibilityTimeout\":\"90\",\"MessageRetentionPeriod\":\"3600\",\"ReceiveMessageWaitTimeSeconds\":\"20\",\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"$DLQ_ARN\\\",\\\"maxReceiveCount\\\":\\\"3\\\"}\"}" --query QueueUrl --output text)
QUEUE_ARN=$(awsl sqs get-queue-attributes --queue-url $QUEUE --attribute-names QueueArn --query Attributes.QueueArn --output text)
awsl sqs get-queue-attributes --queue-url $QUEUE --attribute-names VisibilityTimeout MessageRetentionPeriod RedrivePolicy --query Attributes --output json
```
- **`RedrivePolicy`:** after **3** failed receives, the message moves to the DLQ.
- **`ReceiveMessageWaitTimeSeconds=20`:** "long polling", where the worker waits up to 20 s for a message instead of asking again and again (fewer empty requests, lower cost).

**Step 3: The queue policy, so only your import service may send**
```bash
awsl sqs set-queue-attributes --queue-url $QUEUE --attributes "{\"Policy\":\"{\\\"Version\\\":\\\"2012-10-17\\\",\\\"Statement\\\":[{\\\"Sid\\\":\\\"OnlyTheImportService\\\",\\\"Effect\\\":\\\"Allow\\\",\\\"Principal\\\":{\\\"AWS\\\":\\\"arn:aws:iam::$ACCOUNT:role/recipe-ecs-task-role\\\"},\\\"Action\\\":\\\"sqs:SendMessage\\\",\\\"Resource\\\":\\\"$QUEUE_ARN\\\"}]}\"}"
```
A **resource policy** on the queue itself: only the role the copies of your import service wear (`recipe-ecs-task-role`) may **send**. Even another role in the same account with broad rights can't push fake jobs.

**Step 4: Allow the import service to send (its IAM role)**
```bash
awsl iam put-role-policy --role-name recipe-ecs-task-role --policy-name send-import-jobs --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"SendToTheImportQueueOnly\",\"Effect\":\"Allow\",\"Action\":\"sqs:SendMessage\",\"Resource\":\"$QUEUE_ARN\"}]}"
```
Both sides must agree: the **queue policy** (step 3) says who may come in, and the **role policy** (step 4) says where the service may go. Only `SendMessage`, only this queue.

**Step 5: The worker's own role (least privilege)**
```bash
TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
awsl iam create-role --role-name import-worker-role --assume-role-policy-document "$TRUST" --query Role.Arn --output text
SECRET_ARN=$(awsl secretsmanager describe-secret --secret-id recipe-organizer/auth --query ARN --output text)
awsl iam put-role-policy --role-name import-worker-role --policy-name worker-least-privilege --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[
 {\"Sid\":\"TakeJobsFromOurQueue\",\"Effect\":\"Allow\",\"Action\":[\"sqs:ReceiveMessage\",\"sqs:DeleteMessage\",\"sqs:GetQueueAttributes\"],\"Resource\":\"$QUEUE_ARN\"},
 {\"Sid\":\"FillTheDrafts\",\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:UpdateItem\"],\"Resource\":\"arn:aws:dynamodb:us-east-1:$ACCOUNT:table/ImportDrafts\"},
 {\"Sid\":\"ReadOurSecret\",\"Effect\":\"Allow\",\"Action\":\"secretsmanager:GetSecretValue\",\"Resource\":\"$SECRET_ARN\"},
 {\"Sid\":\"WriteOurLogs\",\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":\"arn:aws:logs:us-east-1:$ACCOUNT:log-group:/aws/lambda/import-worker:*\"}]}"
awsl logs create-log-group --log-group-name /aws/lambda/import-worker
awsl logs put-retention-policy --log-group-name /aws/lambda/import-worker --retention-in-days 14
```

The worker may only:

| Permission | Why |
|---|---|
| Receive / delete from **this queue** | Take jobs and remove finished ones |
| Read and update the **drafts table** | Fill in the draft. It can't create or delete drafts, and can't touch any other table |
| Read **our one secret** | The Spoonacular key and the ingredients database link |
| Write **its own logs** | Evidence and alarms |

It **can't** send to the queue, so a worker bug can't create endless jobs.

**Step 6: The worker Lambda (code changes, see Section 2.2)**
Packaging a Lambda is mechanical (zip the code plus packages), so it's added to `infra/deploy/deploy.sh`. It creates `import-worker` with handler `src/worker.handler`, role `import-worker-role`, **timeout 15 s**, and the same settings as the service copies. Then run `START.bat`, or only the deploy container:
```bash
docker compose -f infra/floci/docker-compose.yml --profile app up -d --build auth-deploy
```

**Step 7: Connect the queue to the worker (event source mapping)**
```bash
awsl lambda create-event-source-mapping --function-name import-worker --event-source-arn $QUEUE_ARN \
  --batch-size 1 --scaling-config MaximumConcurrency=2 --function-response-types ReportBatchItemFailures \
  --query '[State,BatchSize]' --output text
```
- **Event source mapping:** Lambda itself watches the queue and calls the worker with each message. You don't write a loop.
- **`batch-size 1`:** one import per call. If it fails, only that import is retried.
- **`MaximumConcurrency=2`:** at most **2 workers at the same time**, the "safe pace" protecting the quota and the database.
- **`ReportBatchItemFailures`:** the worker reports exactly which message failed, so a success is never retried by mistake.

**Step 8: Alarms on the queue, sent to the SNS topic from Part 1**
```bash
awsl cloudwatch put-metric-alarm --alarm-name import-dlq-not-empty --alarm-description "An import failed 3 times and is in the dead-letter queue" --namespace AWS/SQS --metric-name ApproximateNumberOfMessagesVisible --dimensions Name=QueueName,Value=recipe-import-dlq --statistic Maximum --period 60 --evaluation-periods 1 --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data notBreaching --alarm-actions $TOPIC
awsl cloudwatch put-metric-alarm --alarm-name import-queue-backlog --alarm-description "Imports are waiting more than 5 minutes: the worker is stuck or too slow" --namespace AWS/SQS --metric-name ApproximateAgeOfOldestMessage --dimensions Name=QueueName,Value=recipe-import-queue --statistic Maximum --period 60 --evaluation-periods 5 --threshold 300 --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data notBreaching --alarm-actions $TOPIC
```
- **DLQ not empty:** something failed 3 times, so an admin should look.
- **Backlog:** the oldest waiting import is over 5 minutes old (judged 5 times, once a minute), so the worker is stuck or overloaded.

## Section 2.2: The code changes (your files only)

| File | Change |
|---|---|
| `import/backend/services/import.service.js` | `preview()` keeps the login, SSRF and budget checks, then saves a draft `{status: "reading"}` and **sends** `{draftId, userId, url, host}` to the queue with the AWS SDK. It answers **202 Accepted** instead of 201 |
| `import/backend/repositories/drafts.store.js` | Drafts get the new statuses `reading` and `failed` (plus the existing `draft` and `saving`). Edits and confirm only allow `draft` |
| `src/worker.js` *(new)* | The Lambda handler. For each message: load the draft (it must still be `reading` and belong to `userId`), call Spoonacular, clean, normalize, and set the status to `draft`. "Not a recipe" (Spoonacular 4xx) → status `failed` with a message, **no retry**. Timeouts and 5xx → report the failure (retry, then the DLQ). The `import_log` row and the budget count move here |
| `import/frontend/js/import.js` | After 202, show "Reading the recipe…" and ask `GET /api/import/drafts/{id}` every 2 s until `draft` (show it) or `failed` (show the message), giving up after 60 s |
| `src/shared/config.js` + `.env.example` | `IMPORT_QUEUE_URL`. Empty means "no queue": the import runs straight away as today, so your PC and the tests still work without Floci |
| `infra/deploy/deploy.sh` | Package and create `import-worker` (step 6) |
| Tests | Preview answers 202 and sends exactly one message; the worker fills the draft; "not a recipe" → `failed` with no retry; a timeout → reported as a failure; the worker refuses a draft that belongs to someone else |

**Security rules the code keeps:**
- The **message never holds the API key or the login token**: only ids and the already-checked link.
- The **SSRF check runs before** the message is sent. The worker re-checks the link's shape too (defence in depth: never trust a message just because it came from a queue).
- The worker checks the draft **belongs to `userId`** and is still `reading`. A replayed or edited message can't overwrite someone else's draft or a finished one.
- The budget (5 per user per hour, 45 per day) is still checked **before** queueing, so a flood of queued jobs can't burn the quota.

## Section 2.3: Test and prove it

**Test 1: A normal import goes through the queue**
Import a recipe on the website. You'll see "Reading the recipe…" for a few seconds, then the draft. Proof:
```bash
awsl logs filter-log-events --log-group-name /aws/lambda/import-worker --query 'events[-3:].message' --output text
```

**Test 2: A job that keeps failing ends in the DLQ, and the alarm fires**
Send a bad job by hand. Its draft doesn't exist, so the worker reports a failure each time:
```bash
awsl sqs send-message --queue-url $QUEUE --message-body '{"draftId":"00000000-0000-4000-8000-000000000000","userId":"test","url":"https://example.com/","host":"example.com"}'
```
After about 3 × 90 s (three tries, each made visible again after the visibility timeout):
```bash
awsl sqs get-queue-attributes --queue-url $DLQ --attribute-names ApproximateNumberOfMessages --query Attributes --output text
awsl cloudwatch describe-alarms --alarm-names import-dlq-not-empty --query 'MetricAlarms[0].StateValue' --output text
awsl sqs receive-message --queue-url $INBOX --wait-time-seconds 10 --query 'Messages[0].Body' --output text
```
The DLQ shows 1 message, the alarm is `ALARM`, and the alert is in the test inbox.

**Test 3: The queue absorbs a rush**
Import 5 recipes quickly, from 5 users or tabs. All 5 get **202** at once, and the worker log shows **at most 2 processed at the same time**.

**Security points for the report:**

| Point | How |
|---|---|
| Only the import service can add jobs | Queue policy + `sqs:SendMessage` on that one queue in the service's role |
| The worker can't add jobs or touch other data | Its role: receive/delete on the queue, get/update on the drafts table, one secret, its own logs |
| Encrypted at rest | `SqsManagedSseEnabled=true` on both queues |
| No secrets in messages | Only ids and the checked link |
| A poison message can't loop forever | 3 tries → DLQ → alarm → SNS |
| The quota and database are protected | Budget checked before queueing; worker concurrency 2 |
| Old jobs don't pile up | Queue retention 1 hour; DLQ 4 days to investigate |

---

# Order of work

1. **Part 1 completely (SNS):** about 20 minutes, no code changes.
2. **Part 2, steps 1–5 (SQS setup by hand):** about 20 minutes.
3. **Part 2, Section 2.2 (code), then steps 6–8:** the code changes come first, because step 7 needs the worker to exist.
4. **The tests in 1.2 and 2.3:** take screenshots for report sections 11 (monitoring) and 12 (security tests).
