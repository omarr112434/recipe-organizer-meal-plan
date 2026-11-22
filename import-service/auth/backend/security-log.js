// One JSON line per security event (CloudWatch Logs on Lambda; metric filters count them).
// Never logs passwords, codes or tokens. Emails are masked: sara@example.com -> s***@example.com
const log = require('../../src/shared/log');

function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  const [name, domain] = email.split('@');
  return `${name[0]}***@${domain}`;
}

function securityEvent(event, details = {}) {
  const entry = { type: 'security', event, ...details };
  if (entry.email) entry.email = maskEmail(entry.email);
  log.info(entry);
}

module.exports = { securityEvent, maskEmail };
