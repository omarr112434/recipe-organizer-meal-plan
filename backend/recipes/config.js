// Recipe Library settings. All come from environment variables (backend/.env locally),
// so no database password, bucket or key is ever in the code.
const config = require('../config'); // loads backend/.env

const env = process.env;

module.exports = {
  // Neon connection string for the least-privilege user recipes_app (see db/neon-setup.sql).
  // Neon requires TLS: keep ?sslmode=verify-full (or require) at the end.
  databaseUrl: env.RECIPES_DATABASE_URL || '',
  // Only for `npm run db:recipes` (creating the tables): the owner's connection string.
  adminDatabaseUrl: env.RECIPES_ADMIN_DATABASE_URL || '',

  // Private S3 bucket for recipe photos (Floci locally).
  imagesBucket: env.RECIPE_IMAGES_BUCKET || 'team07-recipe-images',
  uploadLinkSeconds: 5 * 60,
  viewLinkSeconds: 10 * 60,

  aws: config.aws
};
