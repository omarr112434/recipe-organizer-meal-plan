// Recipe Library settings. All come from environment variables (backend/.env locally, the Lambda's
// settings on Floci), so no database password, bucket or key is ever in the code.
const config = require('../../backend/config'); // loads backend/.env

const env = process.env;

module.exports = {
  // Neon connection string for the least-privilege user recipes_app (see db/neon-setup.sql).
  // Neon requires TLS: keep ?sslmode=verify-full at the end.
  // The example value from .env.example (with <password>) counts as "not set".
  databaseUrl: /<[a-z-]+>/.test(env.RECIPES_DATABASE_URL || '') ? '' : (env.RECIPES_DATABASE_URL || ''),
  // On the Lambda: the NAME of the Secrets Manager secret that holds the connection string (secrets.js)
  databaseUrlSecretId: env.RECIPES_DATABASE_URL_SECRET_ID || '',
  // The owner's connection string is deliberately NOT here: only db/migrate.js reads it, from
  // recipe-library/.env, so the running API never has it.

  // KMS key that protects the private notes (an alias works; made by DEPLOY-FLOCI / the guide)
  notesKeyId: env.RECIPE_NOTES_KEY_ID || 'alias/team07-recipe-notes',

  // Private S3 bucket for recipe photos (Floci locally).
  imagesBucket: env.RECIPE_IMAGES_BUCKET || 'team07-recipe-images',
  // The address the BROWSER reaches S3 on, used in presigned links. Inside Docker the API talks to
  // Floci as http://floci:4566, which the browser can't open, so links are signed for localhost.
  imagesPublicEndpoint: env.RECIPE_IMAGES_PUBLIC_ENDPOINT || config.aws.endpoint,
  uploadLinkSeconds: 5 * 60,
  viewLinkSeconds: 10 * 60,

  aws: config.aws
};
