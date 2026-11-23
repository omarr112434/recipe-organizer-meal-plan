// Recipe Library (Ahmed Shakib): the AWS services of this part, deployed on Floci by deploy.js.
//
//   Secrets Manager  recipe-organizer/recipes-db-url   the Neon connection string (recipes_app), so the
//                                                       password is never in the code or Lambda settings
//   S3               team07-recipe-images              PRIVATE bucket for recipe photos: public access
//                                                       blocked, encrypted, only presigned links work
//   KMS              alias/team07-recipe-notes           encrypts private recipe notes (envelope encryption)
//   IAM              extra statements on the Lambda role: only this bucket's recipes/ folder and only
//                                                       this one secret (least privilege)
//   CloudWatch       metric filters + alarms on this part's security events (-> SNS topic)
//   API Gateway      /api/recipes and /api/tags routes to the same Lambda
//
// deploy.js calls the functions below; everything here is safe to run again (it updates in place).
const fs = require('fs');
const path = require('path');
const {
  CreateBucketCommand, PutPublicAccessBlockCommand, PutBucketEncryptionCommand, PutBucketCorsCommand,
  PutBucketPolicyCommand, PutBucketOwnershipControlsCommand
} = require('@aws-sdk/client-s3');
const { CreateSecretCommand, PutSecretValueCommand, DescribeSecretCommand } = require('@aws-sdk/client-secrets-manager');
const { PutMetricFilterCommand } = require('@aws-sdk/client-cloudwatch-logs');
const { PutMetricAlarmCommand } = require('@aws-sdk/client-cloudwatch');

const RECIPES = {
  bucket: 'team07-recipe-images',
  secret: 'recipe-organizer/recipes-db-url',
  notesKeyAlias: 'alias/team07-recipe-notes',
  routes: ['ANY /api/recipes', 'ANY /api/recipes/{proxy+}', 'ANY /api/tags', 'ANY /api/tags/{proxy+}', 'ANY /api/shared/{proxy+}']
};

async function ignore(names, promise) {
  try {
    return await promise;
  } catch (error) {
    if (names.includes(error.name) || names.includes(error.Code)) return null;
    throw error;
  }
}

// RECIPES_DATABASE_URL from backend/.env (never printed). Neon needs TLS: refuse a URL without it.
function readDatabaseUrl(project) {
  const file = path.join(project, 'backend', '.env');
  const line = fs.readFileSync(file, 'utf8').split(/\r?\n/).find((text) => text.startsWith('RECIPES_DATABASE_URL='));
  const url = line ? line.slice('RECIPES_DATABASE_URL='.length).trim() : '';
  if (!url || /<[a-z-]+>/.test(url)) {
    // a fresh clone without the private value: deploy anyway, the planner uses the sample recipes
    console.log('    note: RECIPES_DATABASE_URL is not set in backend/.env, so the planner uses the sample recipes');
    console.log('          (the Recipes pages need the database).');
    console.log('          Get the Neon settings privately from Ahmed Shakib to use the real database.');
    return '';
  }
  const parsed = new URL(url);
  if (parsed.username !== 'recipes_app') {
    throw new Error('RECIPES_DATABASE_URL must use the least-privilege user recipes_app, not the owner.');
  }
  if (!/^(require|verify-ca|verify-full)$/.test(parsed.searchParams.get('sslmode') || '')) {
    throw new Error('RECIPES_DATABASE_URL must end with ?sslmode=verify-full (Neon only accepts TLS).');
  }
  return url;
}

const deployState = { hasDbSecret: false };

async function storeDatabaseSecret(secrets, url) {
  if (!url) return null; // no Neon address: no secret (and no permission for one)
  deployState.hasDbSecret = true;
  const created = await ignore(['ResourceExistsException'], secrets.send(new CreateSecretCommand({
    Name: RECIPES.secret, SecretString: url, Description: 'Recipe Library: Neon connection string for recipes_app (Team 07)'
  })));
  if (!created) await secrets.send(new PutSecretValueCommand({ SecretId: RECIPES.secret, SecretString: url }));
  const described = await secrets.send(new DescribeSecretCommand({ SecretId: RECIPES.secret }));
  return described.ARN;
}

// Private photo bucket. The browser only ever gets presigned links made by the API.
async function createImageBucket(s3, allowedOrigins) {
  await ignore(['BucketAlreadyOwnedByYou', 'BucketAlreadyExists'], s3.send(new CreateBucketCommand({ Bucket: RECIPES.bucket })));
  const optional = ['NotImplemented', 'AccessDenied', 'MalformedXML', 'InvalidRequest'];
  await ignore(optional, s3.send(new PutBucketOwnershipControlsCommand({
    Bucket: RECIPES.bucket, OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] } // no ACLs at all
  })));
  await ignore(optional, s3.send(new PutPublicAccessBlockCommand({
    Bucket: RECIPES.bucket,
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true }
  })));
  await ignore(optional, s3.send(new PutBucketEncryptionCommand({
    Bucket: RECIPES.bucket,
    ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] }
  })));
  // the browser uploads (PUT) and shows (GET) photos with presigned links, only from our pages
  await s3.send(new PutBucketCorsCommand({
    Bucket: RECIPES.bucket,
    CORSConfiguration: {
      CORSRules: [{ AllowedOrigins: allowedOrigins, AllowedMethods: ['GET', 'PUT'], AllowedHeaders: ['content-type'], MaxAgeSeconds: 600 }]
    }
  }));
  // refuse anything that is not a JPEG/PNG/WebP under recipes/ (defence in depth: the API also checks)
  await ignore(optional, s3.send(new PutBucketPolicyCommand({
    Bucket: RECIPES.bucket,
    Policy: JSON.stringify({
      Version: '2012-10-17',
      Statement: [{
        Sid: 'OnlyPhotosUnderRecipes',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:PutObject',
        NotResource: [
          `arn:aws:s3:::${RECIPES.bucket}/recipes/*.jpg`,
          `arn:aws:s3:::${RECIPES.bucket}/recipes/*.png`,
          `arn:aws:s3:::${RECIPES.bucket}/recipes/*.webp`
        ]
      }]
    })
  })));
}

// KMS key for the private notes (envelope encryption, recipe-library/backend/notesCrypto.js).
// Made once; running the deploy again finds it by its alias. Yearly automatic key rotation on.
async function createNotesKey(aws) {
  const { KMSClient, DescribeKeyCommand, CreateKeyCommand, CreateAliasCommand, EnableKeyRotationCommand } = require('@aws-sdk/client-kms');
  const kms = new KMSClient(aws);
  const found = await ignore(['NotFoundException'], kms.send(new DescribeKeyCommand({ KeyId: RECIPES.notesKeyAlias })));
  if (found && found.KeyMetadata && found.KeyMetadata.KeyState === 'Enabled') return found.KeyMetadata.Arn;
  const created = await kms.send(new CreateKeyCommand({
    Description: 'Recipe Library: encrypts private recipe notes (Team 07)',
    KeyUsage: 'ENCRYPT_DECRYPT',
    KeySpec: 'SYMMETRIC_DEFAULT'
  }));
  await kms.send(new CreateAliasCommand({ AliasName: RECIPES.notesKeyAlias, TargetKeyId: created.KeyMetadata.KeyId }));
  await ignore(['NotImplemented', 'UnsupportedOperationException'], kms.send(new EnableKeyRotationCommand({ KeyId: created.KeyMetadata.KeyId })));
  return created.KeyMetadata.Arn;
}

// Added to the Lambda role's policy: this bucket's recipes/ folder, this secret and this key, nothing else.
function policyStatements(account, region, dbSecretArn, notesKeyArn) {
  return [
    {
      Sid: 'RecipeNotesKeyOnly', // only make/open data keys, only with this key, only for recipe notes
      Effect: 'Allow',
      Action: ['kms:GenerateDataKey', 'kms:Decrypt'],
      Resource: [notesKeyArn],
      Condition: { StringEquals: { 'kms:EncryptionContext:app': 'recipe-notes' } }
    },
    {
      Sid: 'RecipePhotosOnly', // no ListBucket, no other buckets, no bucket settings
      Effect: 'Allow',
      Action: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
      Resource: [`arn:aws:s3:::${RECIPES.bucket}/recipes/*`]
    },
    // only when there is a database secret (a clone without the private Neon settings has none)
    ...(dbSecretArn ? [{
      Sid: 'ReadTheRecipesDbSecretOnly',
      Effect: 'Allow',
      Action: ['secretsmanager:GetSecretValue'],
      Resource: [dbSecretArn]
    }] : [])
  ];
}

// Lambda settings of this part: names of things, never the secret itself.
function lambdaVariables() {
  return {
    RECIPE_SOURCE: 'library',
    ...(deployState.hasDbSecret ? { RECIPES_DATABASE_URL_SECRET_ID: RECIPES.secret } : {}),
    RECIPE_IMAGES_BUCKET: RECIPES.bucket,
    RECIPE_NOTES_KEY_ID: RECIPES.notesKeyAlias, // the key's name; the key itself never leaves KMS
    // presigned photo links must use the address the BROWSER reaches Floci on
    RECIPE_IMAGES_PUBLIC_ENDPOINT: 'http://localhost:4566'
  };
}

// CloudWatch: this part's security events -> metrics -> alarms (on the same SNS topic as the API's)
async function setUpMonitoring(logs, cloudwatch, { logGroup, namespace, topicArn }) {
  const filters = [
    { name: 'recipe-denied', pattern: '{ $.event = "recipe_denied" }', metric: 'RecipeDenied' },
    { name: 'recipe-tag-denied', pattern: '{ $.event = "recipe_tag_denied" }', metric: 'RecipeTagDenied' },
    { name: 'recipe-image-rejected', pattern: '{ $.event = "image_rejected" }', metric: 'RecipeImageRejected' },
    { name: 'recipe-rate-limited', pattern: '{ $.event = "recipe_rate_limited" }', metric: 'RecipeRateLimited' },
    { name: 'recipe-db-refused', pattern: '{ $.event = "db_refused" }', metric: 'RecipeDbRefused' },
    { name: 'recipe-rls-violation', pattern: '{ $.event = "rls_violation" }', metric: 'RecipeRlsViolation' },
    { name: 'recipe-share-guessing', pattern: '{ $.event = "share_not_found" }', metric: 'RecipeShareNotFound' }
  ];
  for (const filter of filters) {
    await logs.send(new PutMetricFilterCommand({
      logGroupName: logGroup,
      filterName: filter.name,
      filterPattern: filter.pattern,
      metricTransformations: [{ metricName: filter.metric, metricNamespace: namespace, metricValue: '1', defaultValue: 0 }]
    }));
  }
  const alarms = [
    { name: 'recipes-blocked-requests', metric: 'RecipeDenied', threshold: 10,
      text: '10+ requests for recipes that are not the user\'s in 5 minutes (someone guessing ids)' },
    { name: 'recipes-foreign-tags', metric: 'RecipeTagDenied', threshold: 5, text: '5+ attempts to use another user\'s tags in 5 minutes' },
    { name: 'recipes-bad-photos', metric: 'RecipeImageRejected', threshold: 10, text: '10+ refused photo uploads in 5 minutes' },
    { name: 'recipes-flooding', metric: 'RecipeRateLimited', threshold: 3, text: 'Users hitting the rate limit (possible scripted attack)' },
    { name: 'recipes-db-refused', metric: 'RecipeDbRefused', threshold: 5, text: 'The database refused 5+ queries in 5 minutes (bad input reached it)' },
    { name: 'recipes-share-guessing', metric: 'RecipeShareNotFound', threshold: 20,
      text: '20+ wrong share links in 5 minutes: someone may be guessing link codes' },
    { name: 'recipes-rls-violation', metric: 'RecipeRlsViolation', threshold: 1, text: 'Row-Level Security stopped a query: a bug tried to reach another user\'s data' }
  ];
  for (const alarm of alarms) {
    await cloudwatch.send(new PutMetricAlarmCommand({
      AlarmName: alarm.name,
      AlarmDescription: alarm.text,
      Namespace: namespace,
      MetricName: alarm.metric,
      Statistic: 'Sum',
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: alarm.threshold,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [topicArn]
    }));
  }
  return { filters: filters.length, alarms: alarms.length };
}

// The pages of this part (recipe-library/frontend) go into the website bucket under recipes/,
// next to Omar's pages, so links like ../js/api.js and ../css/style.css work the same as locally.
const PAGE_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

async function uploadPages(s3, PutObjectCommand, project, webBucket) {
  const root = path.join(project, 'recipe-library', 'frontend');
  const files = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (PAGE_TYPES[path.extname(entry.name)]) files.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  for (const file of files) {
    await s3.send(new PutObjectCommand({
      Bucket: webBucket,
      Key: `recipes/${file}`,
      Body: fs.readFileSync(path.join(root, file)),
      ContentType: PAGE_TYPES[path.extname(file)],
      CacheControl: 'no-cache'
    }));
  }
  return files.length;
}

// For SHOW-ON-FLOCI.bat (show.js): the Recipe Library's resources, read live from Floci.
// Changes nothing and never prints a secret's value.
async function show({ section, item, AWS, deployed }) {
  const s3lib = require('@aws-sdk/client-s3');
  const s3 = new s3lib.S3Client({ ...AWS, forcePathStyle: true });
  const { SecretsManagerClient, DescribeSecretCommand } = require('@aws-sdk/client-secrets-manager');
  const { KMSClient, DescribeKeyCommand } = require('@aws-sdk/client-kms');
  const { IAMClient, GetRolePolicyCommand } = require('@aws-sdk/client-iam');
  const { ApiGatewayV2Client, GetRoutesCommand } = require('@aws-sdk/client-apigatewayv2');
  const { CloudWatchClient, DescribeAlarmsCommand } = require('@aws-sdk/client-cloudwatch');
  const nameOf = (arn) => String(arn || '').split(/[:/]/).pop();

  await section('Recipe Library (Ahmed Shakib): S3 photo bucket', async () => {
    const block = await s3.send(new s3lib.GetPublicAccessBlockCommand({ Bucket: RECIPES.bucket }));
    const blocked = Object.values(block.PublicAccessBlockConfiguration || {}).every(Boolean);
    const encryption = await s3.send(new s3lib.GetBucketEncryptionCommand({ Bucket: RECIPES.bucket }));
    const algorithm = encryption.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm;
    const cors = await s3.send(new s3lib.GetBucketCorsCommand({ Bucket: RECIPES.bucket }));
    const photos = await s3.send(new s3lib.ListObjectsV2Command({ Bucket: RECIPES.bucket, Prefix: 'recipes/' }));
    item('Bucket', `${RECIPES.bucket}: public access ${blocked ? 'BLOCKED' : 'open!'}, encrypted ${algorithm}, ${photos.KeyCount || 0} photo(s)`);
    item('CORS (upload from)', cors.CORSRules[0].AllowedOrigins.join(', '));
    const pages = await s3.send(new s3lib.ListObjectsV2Command({ Bucket: 'team07-meal-plan-web', Prefix: 'recipes/' }));
    item('Pages in the website', `${pages.KeyCount || 0} files under recipes/`);
  });

  await section('Recipe Library: KMS key and Secrets Manager', async () => {
    const key = await new KMSClient(AWS).send(new DescribeKeyCommand({ KeyId: RECIPES.notesKeyAlias }));
    item('KMS key', `${RECIPES.notesKeyAlias}: ${key.KeyMetadata.KeyState}, ${key.KeyMetadata.Description}`);
    try {
      const secret = await new SecretsManagerClient(AWS).send(new DescribeSecretCommand({ SecretId: RECIPES.secret }));
      item('Secret', `${secret.Name} (the value is never printed)`);
    } catch {
      item('Secret', 'none: no Neon address in backend/.env, the planner uses the sample recipes');
    }
  });

  await section('Recipe Library: IAM statements, API routes, alarms', async () => {
    const role = nameOf(deployed.role);
    const policy = await new IAMClient(AWS).send(new GetRolePolicyCommand({ RoleName: role, PolicyName: 'meal-plan-service-least-privilege' }));
    const document = JSON.parse(decodeURIComponent(policy.PolicyDocument));
    for (const statement of document.Statement.filter((s) => /^Recipe|RecipesDb/.test(s.Sid))) {
      item(`IAM ${statement.Sid}`, `${[].concat(statement.Action).join(', ')} on ${[].concat(statement.Resource).map((r) => (r.startsWith('arn:aws:s3:::') ? r.slice(13) : nameOf(r))).join(', ')}`);
    }
    const routes = await new ApiGatewayV2Client(AWS).send(new GetRoutesCommand({ ApiId: deployed.apiId }));
    const mine = (routes.Items || []).map((route) => route.RouteKey).filter((key) => RECIPES.routes.includes(key)).sort();
    item('API Gateway routes', mine.join(', '));
    const alarms = await new CloudWatchClient(AWS).send(new DescribeAlarmsCommand({ AlarmNamePrefix: 'recipes-' }));
    for (const alarm of alarms.MetricAlarms || []) {
      item('Alarm', `${alarm.AlarmName}: ${alarm.StateValue}, when ${alarm.MetricName} sum >= ${alarm.Threshold} in ${alarm.Period / 60} min`);
    }
  });
}

module.exports = { RECIPES, readDatabaseUrl, uploadPages, storeDatabaseSecret, createImageBucket, createNotesKey, policyStatements, lambdaVariables, setUpMonitoring, show };
