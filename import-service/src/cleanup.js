// Lambda entry point for the daily clean-up (handler = src/cleanup.handler).
// Started by an EventBridge schedule, never by a web request (no API Gateway route goes here).
const { loadSecretsIntoEnv } = require('./shared/secrets');

module.exports.handler = async () => {
  await loadSecretsIntoEnv();
  const log = require('./shared/log');
  const { runCleanup } = require('../auth/backend/repositories/cleanup.repo');
  const removed = await runCleanup();
  log.info({ type: 'maintenance', event: 'cleanup', removed });
  return removed;
};
