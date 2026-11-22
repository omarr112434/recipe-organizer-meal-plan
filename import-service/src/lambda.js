// AWS Lambda entry point (handler = src/lambda.handler). Runs the SAME Express app as on your PC:
// serverless-http turns the API Gateway event into an Express request and back (Lab 7 idea).
const serverless = require('serverless-http');
const { loadSecretsIntoEnv } = require('./shared/secrets');

let ready = null;

// Done once per Lambda copy ("cold start"): read the secrets, check the settings, build the app.
async function start() {
  await loadSecretsIntoEnv();
  const config = require('./shared/config');   // required AFTER the secrets are in process.env
  const log = require('./shared/log');
  const problems = config.check();
  if (problems.length > 0) {
    problems.forEach((problem) => log.error({ msg: 'config problem', problem }));
    throw new Error('Configuration is not valid (see the log).');
  }
  const { createApp } = require('./app');
  return serverless(createApp());
}

module.exports.handler = async (event, context) => {
  if (!ready) ready = start().catch((error) => { ready = null; throw error; });
  const app = await ready;
  return app(event, context);
};
