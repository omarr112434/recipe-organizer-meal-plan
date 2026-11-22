// On the Lambda (Floci) the Neon connection string is NOT in the Lambda settings: only the NAME of
// the secret is (RECIPES_DATABASE_URL_SECRET_ID). It is read here from AWS Secrets Manager, which the
// Lambda's IAM role may read for this one secret only. Locally it comes from backend/.env instead.
const need = require('./packages'); // the API's installed packages (backend/node_modules)
const { SecretsManagerClient, GetSecretValueCommand } = need('@aws-sdk/client-secrets-manager');
const recipesConfig = require('./config');

async function loadRecipeSecrets() {
  if (!recipesConfig.databaseUrlSecretId) return false;
  const aws = recipesConfig.aws;
  const client = new SecretsManagerClient({
    region: aws.region,
    endpoint: aws.endpoint,
    ...(aws.credentials ? { credentials: aws.credentials } : {})
  });
  const result = await client.send(new GetSecretValueCommand({ SecretId: recipesConfig.databaseUrlSecretId }));
  recipesConfig.databaseUrl = result.SecretString || '';
  return true;
}

module.exports = { loadRecipeSecrets };
