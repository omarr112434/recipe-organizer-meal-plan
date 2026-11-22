// START.bat (docker compose) runs the API with AUTO_CREATE_TABLES=true, the same switch the Meal Plan
// service uses to create its DynamoDB tables. Then this makes sure the Recipe Library's own AWS
// resources exist on Floci, so a fresh clone works without any manual step:
//   - the PRIVATE photo bucket: public access blocked, encrypted, CORS only for our pages
//   - the KMS key (alias) that encrypts private notes
// DEPLOY-FLOCI.bat makes the same resources for the Lambda (infra/floci/deploy/recipes.js).
// Safe to run on every start: existing resources are kept as they are.
const need = require('./packages');
const logger = require('../../backend/logger');

const isMissing = (error, names) => names.includes(error.name) || (error.$metadata && error.$metadata.httpStatusCode === 404);

async function ensurePhotoBucket(aws, bucket, origins) {
  const s3lib = need('@aws-sdk/client-s3');
  const s3 = new s3lib.S3Client({ region: aws.region, endpoint: aws.endpoint, credentials: aws.credentials, forcePathStyle: Boolean(aws.endpoint) });
  try {
    await s3.send(new s3lib.HeadBucketCommand({ Bucket: bucket }));
  } catch (error) {
    if (!isMissing(error, ['NotFound', 'NoSuchBucket'])) throw error;
    await s3.send(new s3lib.CreateBucketCommand({ Bucket: bucket }));
    logger.info('created the private photo bucket', { event: 'recipes_setup', bucket });
  }
  const optional = async (command) => {
    try {
      await s3.send(command);
    } catch (error) {
      logger.warn('photo bucket setting not applied', { event: 'recipes_setup', setting: command.constructor.name, reason: error.name });
    }
  };
  await optional(new s3lib.PutPublicAccessBlockCommand({
    Bucket: bucket,
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true }
  }));
  await optional(new s3lib.PutBucketEncryptionCommand({
    Bucket: bucket,
    ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] }
  }));
  // the browser uploads (PUT) and shows (GET) photos with presigned links, only from our own pages
  await optional(new s3lib.PutBucketCorsCommand({
    Bucket: bucket,
    CORSConfiguration: { CORSRules: [{ AllowedOrigins: origins, AllowedMethods: ['GET', 'PUT'], AllowedHeaders: ['content-type'], MaxAgeSeconds: 600 }] }
  }));
}

async function ensureNotesKey(aws, alias) {
  const kmslib = need('@aws-sdk/client-kms');
  const kms = new kmslib.KMSClient({ region: aws.region, endpoint: aws.endpoint, ...(aws.credentials ? { credentials: aws.credentials } : {}) });
  try {
    const found = await kms.send(new kmslib.DescribeKeyCommand({ KeyId: alias }));
    if (found.KeyMetadata && found.KeyMetadata.KeyState === 'Enabled') return;
  } catch (error) {
    if (!isMissing(error, ['NotFoundException'])) throw error;
  }
  const created = await kms.send(new kmslib.CreateKeyCommand({
    Description: 'Recipe Library: encrypts private recipe notes (Team 07)', KeyUsage: 'ENCRYPT_DECRYPT', KeySpec: 'SYMMETRIC_DEFAULT'
  }));
  await kms.send(new kmslib.CreateAliasCommand({ AliasName: alias, TargetKeyId: created.KeyMetadata.KeyId }));
  logger.info('created the KMS key for recipe notes', { event: 'recipes_setup', alias });
}

// Never stops the API: if Floci is not reachable, the rest still runs and the problem is logged.
async function ensureRecipeAwsResources({ aws, bucket, notesKeyId, corsOrigins }) {
  const origins = [...new Set([...corsOrigins, 'http://localhost:4566', 'http://team07-meal-plan-web.s3-website-us-east-1.localhost:4566'])];
  for (const [what, run] of [
    ['photo bucket', () => ensurePhotoBucket(aws, bucket, origins)],
    ['notes key', () => (notesKeyId.startsWith('alias/') ? ensureNotesKey(aws, notesKeyId) : null)]
  ]) {
    try {
      await run();
    } catch (error) {
      logger.warn(`Recipe Library: could not prepare the ${what} on Floci`, { event: 'recipes_setup_failed', what, reason: error.name });
    }
  }
}

module.exports = { ensureRecipeAwsResources };
