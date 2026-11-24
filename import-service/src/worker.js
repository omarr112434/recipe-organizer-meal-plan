// The import WORKER: an AWS Lambda that SQS calls with jobs from the import queue (handler =
// src/worker.handler). One job = one recipe link to read with Spoonacular. At most 2 run at the same
// time (the queue's MaximumConcurrency), which protects the 50-a-day quota and the database.
//
// What happens to a job:
//   filled / failed (not a recipe) / skipped (already done) -> success: SQS deletes the message
//   a problem worth retrying (timeout, Spoonacular down)   -> reported as failed: SQS shows it
//     again after the visibility timeout; after 3 tries it moves to the dead-letter queue (alarm)
//   a message that is not a valid job                      -> reported as failed (ends in the DLQ)
//
// SECURITY: a message is NOT trusted just because it came from our queue. Its shape is checked, the
// link is checked again (SSRF), and the draft must exist, belong to that user and still be "reading".
const { z } = require('zod');
const { loadSecretsIntoEnv } = require('./shared/secrets');

const JOB = z.strictObject({
  draftId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  userId: z.string().min(1).max(128),
  url: z.string().max(500),
  host: z.string().max(253)
});

let ready = null;

// Once per Lambda copy: read the secrets (Spoonacular key, database link), check the settings.
async function start() {
  await loadSecretsIntoEnv();
  const config = require('./shared/config'); // required AFTER the secrets are in process.env
  const log = require('./shared/log');
  const problems = config.check();
  if (problems.length > 0) {
    problems.forEach((problem) => log.error({ msg: 'config problem', problem }));
    throw new Error('Configuration is not valid (see the log).');
  }
  return {
    log,
    urlGuard: require('../import/backend/services/url-guard'),
    importService: require('../import/backend/services/import.service')
  };
}

async function handleRecord(record, { log, urlGuard, importService }) {
  let job;
  try {
    job = JOB.parse(JSON.parse(record.body));
  } catch {
    log.warn({ type: 'security', event: 'import_job_invalid', messageId: record.messageId });
    return false; // not a job we created: keep it for the admin (dead-letter queue)
  }
  // checked again here (defence in depth): DNS answers can change between the request and now
  const source = await urlGuard.checkRecipeUrl(job.url);
  if (source.host !== job.host) {
    log.warn({ type: 'security', event: 'import_job_invalid', messageId: record.messageId, reason: 'host' });
    return false;
  }
  const lastTry = Number(record.attributes && record.attributes.ApproximateReceiveCount) >= 3;
  const result = await importService.fillDraft(job.userId, job.draftId, source, { lastTry });
  log.info({ type: 'import', event: 'job_done', result, messageId: record.messageId });
  return true;
}

// SQS -> Lambda: { Records: [...] }. We answer which messages failed (ReportBatchItemFailures), so
// a message that worked is never handled again.
module.exports.handler = async (event) => {
  if (!ready) ready = start().catch((error) => { ready = null; throw error; });
  const parts = await ready;
  const batchItemFailures = [];
  for (const record of event.Records || []) {
    let ok = false;
    try {
      ok = await handleRecord(record, parts);
    } catch (error) {
      parts.log.warn({ type: 'import', event: 'job_retry', messageId: record.messageId, code: error.code || error.name, status: error.status });
    }
    if (!ok) batchItemFailures.push({ itemIdentifier: record.messageId });
  }
  return { batchItemFailures };
};
