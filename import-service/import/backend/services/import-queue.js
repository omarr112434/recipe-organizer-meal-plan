// Sends import jobs to the SQS queue (IMPORT_QUEUE_URL). The worker (src/worker.js) takes them one by
// one, at most 2 at a time, so a rush of imports waits in line instead of timing out or burning the
// Spoonacular quota. No queue set (your PC, the tests) -> imports run straight away, as before.
//
// SECURITY: a job holds ONLY ids and the link that already passed the SSRF checks. Never the login
// token or the Spoonacular key: anyone able to read the queue would get nothing useful.
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const config = require('../../../src/shared/config');

let client = null;

function enabled() {
  return Boolean(config.importQueueUrl);
}

async function send(job) {
  if (!client) client = new SQSClient({ region: config.aws.region, endpoint: config.aws.endpoint });
  await client.send(new SendMessageCommand({
    QueueUrl: config.importQueueUrl,
    MessageBody: JSON.stringify({ draftId: job.draftId, userId: job.userId, url: job.url, host: job.host })
  }));
}

module.exports = { enabled, send };
