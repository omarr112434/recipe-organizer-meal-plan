// All settings come from environment variables (import-service/.env locally,
// Lambda environment + Secrets Manager when deployed). Nothing secret is written in code.
require('dotenv').config({ quiet: true });

const env = process.env;

function list(value, fallback) {
  return (value || fallback)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const config = {
  port: Number(env.PORT) || 3001,
  isProduction: env.NODE_ENV === 'production',
  corsOrigins: list(env.CORS_ORIGINS, 'http://localhost:8080'),
  // Per-IP request limits for the auth routes (per 15 minutes).
  authLimits: {
    register: Number(env.AUTH_LIMIT_REGISTER) || 10,
    login: Number(env.AUTH_LIMIT_LOGIN) || 20,
    // every open tab renews its login (no password check, cheap): 200 covers a shared lab Wi-Fi
    refresh: Number(env.AUTH_LIMIT_REFRESH) || 200,
    verify: Number(env.AUTH_LIMIT_VERIFY) || 20,
    resend: Number(env.AUTH_LIMIT_RESEND) || 10
  },
  // /api/ingredients (per 15 minutes): the real limit PER USER (one import session uses about
  // 30 requests), and a high per-address flood guard (a whole lab can share one address).
  ingredientsLimit: Number(env.INGREDIENTS_LIMIT) || 300,
  ingredientsIpLimit: Number(env.INGREDIENTS_IP_LIMIT) || 3000,
  // Recipe imports (Spoonacular free plan = 50 calls/day for the whole app).
  importLimits: {
    perUserPerHour: Number(env.IMPORT_LIMIT_USER_HOUR) || 5,
    perDay: Number(env.IMPORT_LIMIT_DAY) || 45
  },
  // DynamoDB table for import drafts (TTL 1 hour). Empty = in memory (PC / tests only).
  importDraftsTable: env.IMPORT_DRAFTS_TABLE || '',
  // SQS queue for import jobs (read by the worker, src/worker.js). Empty = import straight away (PC / tests).
  importQueueUrl: env.IMPORT_QUEUE_URL || '',
  // Where the Recipe Library API runs (Omar's backend). Confirmed imports are saved there.
  recipeLibraryUrl: (env.RECIPE_LIBRARY_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  // Cookies only over HTTPS. On by default in production; the local Docker setup runs on
  // plain http://localhost, so it sets COOKIE_SECURE=false there.
  cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
  // true only when we run behind OUR proxy (nginx / API Gateway): then the last X-Forwarded-For
  // entry is the client IP. Off on a PC, so nobody can fake their IP with that header.
  trustProxy: env.TRUST_PROXY === '1',
  // DynamoDB table for rate-limit counters, shared by every Lambda copy. Empty = in memory (PC).
  rateLimitTable: env.RATE_LIMIT_TABLE || '',
  // Only on your PC: let the app register the SES sender itself (the deploy script does it on Floci).
  sesAutoCreateSender: env.SES_AUTO_CREATE_SENDER === 'true',
  logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),

  // Must be the SAME secret the rest of the API (backend/.env) uses to check access tokens.
  jwtSecret: env.JWT_SECRET || '',

  // Two separate Neon databases, each reached by its own least-privilege user.
  authDatabaseUrl: env.AUTH_DATABASE_URL || '',
  ingredientsDatabaseUrl: env.INGREDIENTS_DATABASE_URL || '',

  recipeApiKey: env.RECIPE_API_KEY || '',

  // Secret used to hash the 6-digit email codes (HMAC). Different from JWT_SECRET.
  otpSecret: env.OTP_SECRET || '',

  // Two browser tabs may refresh at the same moment: an old refresh token used again within
  // this many seconds is treated as that race, not as theft.
  refreshReuseGraceSeconds: Number(env.REFRESH_REUSE_GRACE_SECONDS ?? 10),

  // Reject sign-ups whose email domain can't receive email (DNS MX check). On by default.
  emailMxCheck: env.EMAIL_MX_CHECK !== 'off',

  // Email sending (AWS SES). On Floci the endpoint is http://localhost:4566.
  sesFrom: env.SES_FROM || 'no-reply@recipe-organizer.test',
  aws: {
    region: env.AWS_REGION || 'us-east-1',
    endpoint: env.AWS_ENDPOINT_URL || undefined
  }
};

// Returns a list of problems. The server refuses to start if there are any,
// so a missing or weak secret is caught before any request is served.
config.check = function check() {
  const problems = [];

  if (config.jwtSecret.length < 32) {
    problems.push('JWT_SECRET must be at least 32 characters.');
  }
  if (/change-me/i.test(config.jwtSecret) && config.isProduction) {
    problems.push('JWT_SECRET still has the example value.');
  }
  if (config.otpSecret.length < 32) {
    problems.push('OTP_SECRET must be at least 32 characters.');
  }
  if (config.otpSecret && config.otpSecret === config.jwtSecret) {
    problems.push('OTP_SECRET must be different from JWT_SECRET.');
  }
  if (config.isProduction && !config.authDatabaseUrl) {
    problems.push('AUTH_DATABASE_URL is missing.');
  }

  for (const [name, url] of [
    ['AUTH_DATABASE_URL', config.authDatabaseUrl],
    ['INGREDIENTS_DATABASE_URL', config.ingredientsDatabaseUrl]
  ]) {
    if (!url) continue; // optional until the database step
    if (!/^postgres(ql)?:\/\//.test(url)) problems.push(`${name} must be a postgres:// URL.`);
    if (!/sslmode=(require|verify-full)/.test(url)) problems.push(`${name} must use sslmode=require (encrypted connection to Neon).`);
  }
  // only a fixed http(s) address from settings, never from a request (no SSRF through this)
  if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(config.recipeLibraryUrl)) {
    problems.push('RECIPE_LIBRARY_URL must be like http://localhost:3000 (no path).');
  }
  // an SQS queue address: <endpoint>/<12-digit account>/<queue name>, nothing else
  if (config.importQueueUrl && !/^https?:\/\/[a-z0-9.-]+(:\d+)?\/\d{12}\/[A-Za-z0-9_-]{1,80}$/i.test(config.importQueueUrl)) {
    problems.push('IMPORT_QUEUE_URL must be an SQS queue address like http://floci:4566/000000000000/recipe-import-queue.');
  }
  if (config.authDatabaseUrl && config.authDatabaseUrl === config.ingredientsDatabaseUrl) {
    problems.push('AUTH_DATABASE_URL and INGREDIENTS_DATABASE_URL must be different databases/users.');
  }

  return problems;
};

module.exports = config;
