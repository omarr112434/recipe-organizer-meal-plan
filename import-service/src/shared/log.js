// Writes one JSON object per line (used by the 3 copies and the 2 Lambdas).
// On Lambda, console.log() puts "date  requestId  INFO" in front
// of every line, which breaks CloudWatch's JSON filters ({ $.event = "login" }). Writing straight to
// stdout keeps each line pure JSON, so the metric filters and alarms can read it.
//
// The containers (the copies behind the load balancer) have no Lambda to forward their output to
// CloudWatch, so when LOG_GROUP is set each copy ALSO sends its lines to CloudWatch Logs itself:
// log group LOG_GROUP (e.g. /ecs/recipe-import), one log stream per copy. The metric filters and
// security alarms read that group, so they keep seeing attacks whichever copy handled them.
//  - sent in small batches every 2 s (not one call per line)
//  - at most 1000 lines wait in memory; if CloudWatch is down the oldest are dropped and the app
//    keeps running (logging never breaks a request), stdout still has everything
//  - lines never contain secrets: the code only logs ids, counts, events (never passwords/tokens)
const os = require('os');

const MAX_WAITING = 1000;
const SEND_EVERY_MS = 2000;

let waiting = [];
let cloud = null; // created only when LOG_GROUP is set

function cloudWatch() {
  if (cloud || !process.env.LOG_GROUP) return cloud;
  const { CloudWatchLogsClient, PutLogEventsCommand, CreateLogStreamCommand } = require('@aws-sdk/client-cloudwatch-logs');
  const client = new CloudWatchLogsClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const group = process.env.LOG_GROUP;
  const stream = `${process.env.INSTANCE_ID || os.hostname()}-${Date.now()}`;
  let streamReady = null;

  async function send() {
    if (waiting.length === 0) return;
    const batch = waiting;
    waiting = [];
    try {
      if (!streamReady) {
        streamReady = client.send(new CreateLogStreamCommand({ logGroupName: group, logStreamName: stream }))
          .catch((error) => { if (error.name !== 'ResourceAlreadyExistsException') { streamReady = null; throw error; } });
      }
      await streamReady;
      await client.send(new PutLogEventsCommand({ logGroupName: group, logStreamName: stream, logEvents: batch }));
    } catch (error) {
      process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'warn', msg: 'cloudwatch logs not sent', code: error.name, lines: batch.length })}\n`);
    }
  }

  setInterval(send, SEND_EVERY_MS).unref(); // unref: never keeps the process alive by itself
  cloud = { send };
  return cloud;
}

function write(stream, entry) {
  const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
  stream.write(`${line}\n`);
  if (cloudWatch()) {
    waiting.push({ timestamp: Date.now(), message: line });
    if (waiting.length > MAX_WAITING) waiting.shift();
  }
}

const log = {
  info: (entry) => write(process.stdout, { level: 'info', ...entry }),
  warn: (entry) => write(process.stdout, { level: 'warn', ...entry }),
  error: (entry) => write(process.stderr, { level: 'error', ...entry }),
  // send what is waiting now (used when a copy stops)
  flush: async () => { if (cloud) await cloud.send(); }
};

module.exports = log;
