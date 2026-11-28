// Starts the API as a long-running server: on your PC (npm run dev) and as one COPY behind the load
// balancer (the containers import-api-1/2/3 in docker compose = the ECS task on real AWS).
//
// In a container SECRET_ID is set: the secrets (database links, JWT / OTP secrets, Spoonacular key)
// are read ONCE from AWS Secrets Manager before the app loads, like ECS injecting them at start.
// They are never in the image, the compose file or the logs. On your PC, .env is used instead.
const { loadSecretsIntoEnv } = require('./shared/secrets');

async function start() {
  await loadSecretsIntoEnv();
  const config = require('./shared/config'); // required AFTER the secrets are in process.env
  const log = require('./shared/log');
  const { createApp } = require('./app');

  const problems = config.check();
  if (problems.length > 0) {
    problems.forEach((problem) => log.error({ msg: 'config problem', problem }));
    await log.flush();
    process.exit(1);
  }

  const copy = process.env.INSTANCE_ID || 'local';
  const server = createApp().listen(config.port, () => {
    log.info({ msg: 'import-service listening', port: config.port, copy });
  });

  // The load balancer / ECS stops a copy with SIGTERM: finish the requests in progress, send the
  // last log lines to CloudWatch, then exit (no request is cut off half-way).
  process.on('SIGTERM', () => {
    log.info({ msg: 'stopping', copy });
    server.close(async () => {
      await log.flush();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10000).unref(); // never hang for more than 10 s
  });
}

start().catch((error) => {
  // never print the error object itself: it could contain a connection string
  console.error(JSON.stringify({ level: 'error', msg: 'start failed', name: error.name, code: error.code }));
  process.exit(1);
});
