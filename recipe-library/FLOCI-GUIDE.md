# Floci for beginners: switching on the Recipe Library's AWS services

## 0. What is Floci? (read this first)

**AWS** is Amazon's cloud: computers, storage and databases you rent over the internet.
**Floci** is a *pretend AWS that runs on your own PC* inside Docker. It answers exactly like real AWS,
but nothing costs money and nothing leaves your computer. The doctor's lab uses it so every student can
practise real cloud services for free.

Think of Floci as a **toy city**: every AWS service is a different building (a warehouse, a safe, a
security guard...). You "switch on" a service by sending Floci a command, just like you would to real AWS.

Floci lives at **http://localhost:4566**. Its console (like the AWS website) is **http://localhost:4566/_floci/ui**:
open it any time to *see* what you made.

### Get ready (once per PowerShell window)

1. Floci must be running: double-click **START.bat** (or it is already running if the website works).
2. Open **PowerShell** in the project folder (the one with `backend`, `recipe-library`, `infra`).
3. Paste this. It makes a short command `floci` that runs Amazon's official AWS command-line tool
   inside Docker and points it at Floci (nothing to install; the keys `test` are Floci's fake keys, not secrets):

```powershell
function floci { docker run --rm -i --network team07_net -e AWS_ACCESS_KEY_ID=test -e AWS_SECRET_ACCESS_KEY=test -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli --endpoint-url http://floci:4566 @args }
```

4. Test it: `floci s3 ls` lists the buckets (the first time Docker downloads the tool, wait a bit).

> Two PowerShell rules used below: values with commas are put in **'single quotes'**, and a double
> quote *inside* a value is written `\"`. Otherwise PowerShell changes the command before AWS sees it.

---

## 1. S3: the photo warehouse 📦

**What it is:** S3 stores files ("objects") in folders called **buckets**.
**Why I need it:** recipe photos are files, and they don't belong in the database.
**The security idea:** the bucket is **private**. Nobody can open a photo with a normal link. My API makes a
**presigned link**: a temporary ticket, valid 5 minutes to upload and 10 minutes to view, for one file only.

**Switch it on:**

```powershell
floci s3 mb s3://team07-recipe-images
floci s3api put-public-access-block --bucket team07-recipe-images --public-access-block-configuration 'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true'
floci s3api put-bucket-encryption --bucket team07-recipe-images --server-side-encryption-configuration 'Rules=[{ApplyServerSideEncryptionByDefault={SSEAlgorithm=AES256}}]'
```

```powershell
floci s3api put-bucket-cors --bucket team07-recipe-images --cors-configuration 'CORSRules=[{AllowedOrigins=[http://localhost:8080,http://localhost:4566,http://team07-meal-plan-web.s3-website-us-east-1.localhost:4566],AllowedMethods=[GET,PUT],AllowedHeaders=[content-type],MaxAgeSeconds=600}]'
```

- Line 1 = **make bucket** (`mb`).
- Line 2 = lock the door for the public: no public links, ever.
- Line 3 = every file is **encrypted** on disk (AES-256).
- Line 4 = **CORS**: the website (`localhost:8080`) and the bucket (`localhost:4566`) are different addresses, so
  before uploading, the browser asks the bucket "may this website send you a file?". This rule says yes **only
  for our own pages**. Without it the browser refuses and says "Failed to fetch". Any other website still gets 403.

**Check it worked:**

```powershell
floci s3 ls
floci s3api get-public-access-block --bucket team07-recipe-images
```

You should see `team07-recipe-images` and four `true` values. In the console: S3 → the bucket.
Now the photo button on the recipe form works: after an upload, `floci s3 ls s3://team07-recipe-images --recursive`
shows `recipes/<user id>/<recipe id>.jpg`.

**Tell the doctor:** "Photos are in a private, encrypted S3 bucket. The browser only gets presigned links
that expire, the server chooses the file name, and only JPEG, PNG or WebP up to 2 MB is allowed."

---

## 2. Secrets Manager: the safe 🔐

**What it is:** a safe for passwords and keys.
**Why I need it:** my API needs the Neon database password. Writing it in the code or in the Lambda's
settings would let anyone who sees them read it. Instead the Lambda only knows the **name** of the secret
and opens the safe when it starts.

**Switch it on** (this reads the Neon address from `backend/.env`; it is never typed or printed):

```powershell
$url = ((Get-Content backend\.env | Select-String '^RECIPES_DATABASE_URL=').ToString() -split '=', 2)[1]
floci secretsmanager create-secret --name recipe-organizer/recipes-db-url --secret-string $url --query Name --output text
Remove-Variable url
```

**Check it worked** (shows the name and date, NOT the password):

```powershell
floci secretsmanager describe-secret --secret-id recipe-organizer/recipes-db-url --query '[Name,CreatedDate]' --output text
```

**Tell the doctor:** "The Neon connection string is in Secrets Manager, not in the code or the Lambda's
settings. Only my Lambda's IAM role may read that one secret."

---

## 3. CloudWatch: the security camera and alarm 🚨

**What it is:** two parts.
- **CloudWatch Logs** = the diary. My API writes one line per event, for example
  `{"event":"recipe_denied","user":"..."}` when someone asks for a recipe that is not theirs.
- **Metric filter + alarm** = the camera that counts those lines, and a bell that rings when there are too many.

**Why I need it:** an attacker guessing recipe ids makes many `recipe_denied` lines. 10 in 5 minutes = alarm.

**Switch it on:**

```powershell
floci logs create-log-group --log-group-name /recipe-organizer/api
floci logs put-metric-filter --log-group-name /recipe-organizer/api --filter-name recipe-denied --filter-pattern '{ $.event = \"recipe_denied\" }' --metric-transformations 'metricName=RecipeDenied,metricNamespace=RecipeOrganizer,metricValue=1,defaultValue=0'
floci cloudwatch put-metric-alarm --alarm-name recipes-blocked-requests --alarm-description "10+ requests for recipes that are not the user's in 5 minutes" --namespace RecipeOrganizer --metric-name RecipeDenied --statistic Sum --period 300 --evaluation-periods 1 --threshold 10 --comparison-operator GreaterThanOrEqualToThreshold
```

(If line 1 says the group already exists, that's fine: Omar's API made it.)

- Line 2 = "every time a log line has `event = recipe_denied`, add 1 to the counter `RecipeDenied`".
- Line 3 = "if the counter reaches 10 within 300 seconds, ring the alarm".

**Check it worked:**

```powershell
floci logs describe-metric-filters --log-group-name /recipe-organizer/api --query 'metricFilters[].filterName' --output text
floci cloudwatch describe-alarms --alarm-names recipes-blocked-requests --query 'MetricAlarms[].[AlarmName,StateValue]' --output text
```

The state starts as `INSUFFICIENT_DATA` (= nothing happened yet). The deploy script adds 5 more alarms
the same way: foreign tags, bad photos, rate limiting, database refusals, and Row-Level Security violations.

**Tell the doctor:** "My security events are logged as JSON without tokens or passwords. Metric filters count
them, and 6 alarms fire on attacks, such as someone guessing recipe ids."

---

## 4. IAM: the ID badges 🪪

**What it is:** IAM decides **who may do what**. A Lambda gets a **role** (an ID badge) with a **policy**
(the list of doors the badge opens).
**Why I need it:** least privilege. If my code were hacked, the attacker could only do what the badge allows.
My part adds exactly two lines to the API Lambda's badge:

| Statement | Allows | On |
|---|---|---|
| `RecipePhotosOnly` | put, get, delete a file | only `team07-recipe-images/recipes/*` (no listing, no other bucket) |
| `ReadTheRecipesDbSecretOnly` | read a secret | only `recipe-organizer/recipes-db-url` |

**Switch it on:** the role belongs to the Lambda, so it is created together with the Lambda by
**DEPLOY-FLOCI.bat** (step 6). There is nothing to type by hand.

**Check it worked** (after step 6):

```powershell
floci iam list-roles --query 'Roles[].RoleName' --output text
floci iam get-role-policy --role-name meal-plan-service-role --policy-name meal-plan-service-least-privilege --query 'PolicyDocument.Statement[].Sid' --output text
```

You should see `RecipePhotosOnly` and `ReadTheRecipesDbSecretOnly` next to Omar's statements.

**Tell the doctor:** "The Lambda's role can only touch my photo folder and my one secret. Nothing else:
no other bucket, no listing, no other secret."

---

## 5. Lambda + API Gateway: the kitchen and the front door 🚪

**What they are:**
- **Lambda** = code that runs only when a request comes in (no server running all day). Our whole API,
  Omar's part and mine, is one Lambda function called `meal-plan-service`.
- **API Gateway** = the front door with a list of **routes**. Each route says which Lambda answers it.

**Why I need it:** my routes `/api/recipes` and `/api/tags` must reach the Lambda.

| Route | Goes to |
|---|---|
| `ANY /api/recipes` and `ANY /api/recipes/{proxy+}` | `meal-plan-service` |
| `ANY /api/tags` and `ANY /api/tags/{proxy+}` | `meal-plan-service` |

**Switch it on:** **DEPLOY-FLOCI.bat** (step 6) builds the Lambda (Omar's `backend/` + my `recipe-library/`),
uploads it, and adds the routes.

**Check it worked:**

```powershell
floci lambda list-functions --query 'Functions[].FunctionName' --output text
floci apigatewayv2 get-apis --query 'Items[].[Name,ApiId]' --output text
```

Then, with the id of `meal-plan-http-api`:

```powershell
floci apigatewayv2 get-routes --api-id PUT-THE-ID-HERE --query 'Items[].RouteKey' --output text
```

**Tell the doctor:** "My routes go through API Gateway to the same Lambda as the meal planner, so login,
logging and error handling are shared, and the planner can use my recipes directly."

---

## 6. Everything at once: DEPLOY-FLOCI.bat ⚡

Steps 1 to 5 by hand are for **learning and explaining**. For the real deployment, double-click
**DEPLOY-FLOCI.bat**. It runs `infra/floci/deploy/deploy.js`, which does all of it in order (my part is in
`infra/floci/deploy/recipes.js`) and prints one line per step, for example:

```
[n] Recipe Library: Neon connection string into Secrets Manager, private photo bucket in S3
    ok: arn:aws:secretsmanager:..., s3://team07-recipe-images (private, encrypted)
[n] IAM: Lambda role with least privilege (own tables, own logs, own secrets, own photo folder)
    ok: Recipe Library: 7 page files in s3://team07-meal-plan-web/recipes/
    ok: Recipe Library: 6 metric filters, 6 alarms
```

Running it again is safe: it updates what exists, and anything you already made by hand in steps 1–3 is reused.

## 7. KMS: the key keeper 🗝️

**What it is:** KMS (Key Management Service) keeps **master keys** that never leave it. You ask KMS to
lock or unlock small things (data keys) with the master key; you never see the master key itself.
**Why I need it:** private recipe notes ("grandma's secret...") are **encrypted before they reach Neon**.
If someone stole a copy of the database, they would only see `kms:v1:...` gibberish.
**How it works ("envelope encryption"):** for every save, KMS gives a fresh data key in two forms: open
and locked. The note is encrypted with the open one (AES-256-GCM), the open one is thrown away, and only
the locked one is stored next to the note. To read, the API asks KMS to unlock it.

**Switch it on** (DEPLOY-FLOCI.bat does this for you):

```powershell
$key = floci kms create-key --description 'Recipe Library: encrypts private recipe notes' --query KeyMetadata.KeyId --output text
floci kms create-alias --alias-name alias/team07-recipe-notes --target-key-id $key
```

**Check it worked:**

```powershell
floci kms describe-key --key-id alias/team07-recipe-notes --query 'KeyMetadata.[KeyState,Description]' --output text
```

**See the encryption with your own eyes:** write a note on a recipe, then look at it in Neon (SQL Editor,
database `recipes`): `SELECT title, left(notes, 40) FROM recipes;` shows `kms:v1:...`, while the website
shows your normal text.

**Tell the doctor:** "Private notes are encrypted at rest with a KMS key that only my Lambda may use.
Each note is bound to its user and recipe, so it cannot be moved or read anywhere else, and the database
itself refuses plain text."

## My AWS services (for the report: the doctor asks for 3 or more per student)

1. **S3**: private, encrypted photo bucket `team07-recipe-images` (hidden GPS data removed from photos)
2. **Secrets Manager**: `recipe-organizer/recipes-db-url`
3. **KMS**: `alias/team07-recipe-notes`, encrypts private notes
4. **IAM**: least-privilege statements on the Lambda role (photos folder, one secret, one key)
5. **CloudWatch**: 7 metric filters and 7 alarms on my security events
6. **Lambda + API Gateway**: my routes on the shared API

## Clean up (only if you want to start over)

```powershell
floci s3 rb s3://team07-recipe-images --force
floci secretsmanager delete-secret --secret-id recipe-organizer/recipes-db-url --force-delete-without-recovery
floci cloudwatch delete-alarms --alarm-names recipes-blocked-requests
```
