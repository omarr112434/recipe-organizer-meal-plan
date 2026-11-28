// Checks that an email's domain can actually RECEIVE email, before we save anything or send a code.
// Every mail domain (gmail.com, outlook.com...) publishes an "MX record" in DNS saying which
// server takes its email. A made-up domain has none. Uses Node's built-in dns: no extra library.
const dns = require('dns').promises;
const config = require('../../../src/shared/config');
const { AppError } = require('../errors');
const log = require('../../../src/shared/log');

const TIMEOUT_MS = 3000;
const CACHE_MINUTES = 10;
const CACHE_MAX = 1000; // DoS: made-up domains can't grow the cache without limit
const cache = new Map(); // domain -> { ok, until }  (so we don't ask DNS for gmail.com every time)

function withTimeout(promise) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), TIMEOUT_MS))
  ]);
}

// true  = the domain accepts email
// false = the domain does not exist, or says "no email here" (a "null MX", like example.com)
// null  = we could not ask DNS (no internet / DNS down) -> we let the sign-up continue,
//         because the 6-digit code still proves the inbox is real.
async function domainAcceptsEmail(domain) {
  const cached = cache.get(domain);
  if (cached && cached.until > Date.now()) return cached.ok;

  let ok;
  try {
    const records = await withTimeout(dns.resolveMx(domain));
    ok = records.some((record) => record.exchange && record.exchange !== '.');
  } catch (error) {
    if (['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(error.code)) {
      ok = false;
    } else {
      log.warn({ msg: 'MX check skipped', code: error.code });
      return null;
    }
  }

  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); // forget the oldest
  cache.set(domain, { ok, until: Date.now() + CACHE_MINUTES * 60 * 1000 });
  return ok;
}

// Throws 400 when the domain clearly can't receive email.
async function assertEmailDomain(email) {
  if (!config.emailMxCheck) return;
  const domain = email.split('@')[1];
  if (await domainAcceptsEmail(domain) === false) {
    throw new AppError(400, 'EMAIL_DOMAIN_INVALID', 'This email address cannot receive email. Please check the part after @.');
  }
}

module.exports = { assertEmailDomain, domainAcceptsEmail };
