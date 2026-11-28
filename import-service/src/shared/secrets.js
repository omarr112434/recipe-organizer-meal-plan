// On AWS (the 3 copies and the 2 Lambdas) the secrets (database URL, JWT_SECRET, OTP_SECRET) are
// NOT in the settings: they live in AWS Secrets Manager. At start-up the code reads them once, using
// its IAM role (no keys in code), and puts them into process.env before the app loads.
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

// Only these names are taken from the secret; anything else in it is ignored.
const ALLOWED = ['JWT_SECRET', 'OTP_SECRET', 'AUTH_DATABASE_URL', 'INGREDIENTS_DATABASE_URL', 'RECIPE_API_KEY'];

async function loadSecretsIntoEnv() {
  const secretId = process.env.SECRET_ID;
  if (!secretId) return; // on your PC: .env is used instead

  const client = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  const values = JSON.parse(SecretString);
  for (const name of ALLOWED) {
    if (typeof values[name] === 'string' && values[name]) process.env[name] = values[name];
  }
}

module.exports = { loadSecretsIntoEnv };
