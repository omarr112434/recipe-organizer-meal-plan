// The free Spoonacular plan gives 50 calls a day for the WHOLE app.
//  - each user: at most 5 imports per hour (one person can't use up everyone's imports)
//  - whole app: at most 45 a day (a safety margin, so we never hit Spoonacular's hard limit)
// The counts come from the import log in the database, so every copy of the app (every Lambda)
// sees the same numbers. A limit kept in memory could be dodged by hitting different copies.
const config = require('../../../src/shared/config');
const importLog = require('../repositories/import-log.repo');
const { AppError } = require('../../../auth/backend/errors');
const { securityEvent } = require('../../../auth/backend/security-log');

function secondsToNextUtcDay() {
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((midnight - now.getTime()) / 1000);
}

async function checkBudget(userId, host) {
  if (await importLog.userCallsLastHour(userId) >= config.importLimits.perUserPerHour) {
    securityEvent('import_limited', { userId, scope: 'user' });
    await importLog.add({ userId, host, status: 'limited' });
    throw new AppError(429, 'RATE_LIMITED', `You can import ${config.importLimits.perUserPerHour} recipes per hour. Please try again later.`, 3600);
  }
  if (await importLog.callsToday() >= config.importLimits.perDay) {
    securityEvent('import_limited', { userId, scope: 'daily' });
    await importLog.add({ userId, host, status: 'limited' });
    throw new AppError(503, 'IMPORT_UNAVAILABLE', 'Importing is not available today. Please try again tomorrow.', secondsToNextUtcDay());
  }
}

module.exports = { checkBudget };
