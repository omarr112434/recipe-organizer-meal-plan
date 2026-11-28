// Checks a recipe link BEFORE it is sent anywhere.
// SSRF (server-side request forgery): an attacker could paste a link to a place only servers can
// reach, e.g. http://localhost:3001/api/admin, http://169.254.169.254/ (cloud keys), 10.0.0.5.
// Spoonacular fetches the page (not our server), so this is a second layer of defence, and it
// also stops our app being used to make Spoonacular probe other networks.
const dns = require('dns').promises;
const net = require('net');
const { AppError } = require('../../../auth/backend/errors');

const MAX_URL_LENGTH = 500; // the Recipe Library keeps source links of at most 500 characters
const DNS_TIMEOUT_MS = 3000;

// Addresses that are never a public website: this machine, private networks, cloud metadata...
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

function isPrivateAddress(address) {
  // "::ffff:127.0.0.1" is an IPv4 address written as IPv6: check the IPv4 part
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');
}

const badLink = (message) => new AppError(400, 'INVALID_URL', message);
// The same 400 for the user, but marked "blocked": a link aimed at a private place (an IP, a port,
// localhost, file:...) is a likely SSRF attempt, so the caller logs a security event for it.
const blockedLink = (message) => Object.assign(badLink(message), { blocked: true });

// Step 1: the link itself. new URL() reads it the same way a browser does, so tricks like
// "http://2130706433/" (= 127.0.0.1) or "HTTPS://LOCALHOST" are turned into their real form first.
function checkUrlShape(text) {
  if (typeof text !== 'string' || text.length > MAX_URL_LENGTH) throw badLink(`The link is too long (max ${MAX_URL_LENGTH} characters).`);
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    throw badLink('That is not a valid link.');
  }
  // only normal, encrypted web pages: no http, file:, ftp:, data:, javascript: ...
  // Where the link points is checked FIRST, so "http://localhost:3001" counts as an SSRF attempt,
  // not as a simple "use https" mistake.
  // "https://user:pass@site.com" can hide the real target and leak passwords into logs
  if (url.username || url.password) throw blockedLink('Links with a username or password are not allowed.');
  // only the normal https port (blocks probing other services like :22, :5432, :4566)
  if (url.port) throw blockedLink('Links with a port number are not allowed.');

  const host = url.hostname.toLowerCase();
  // raw addresses like https://10.0.0.5 or https://[::1] are never a recipe website
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) throw blockedLink('Use the website name, not an IP address.');
  // (no host at all = file:, javascript:, data: ...)
  if (!host.includes('.') || /\.(local|localhost|internal|lan|home|corp|test|invalid)$/.test(host) || host.length > 253) {
    throw blockedLink('That website is not allowed.');
  }
  // only normal, encrypted web pages (a public http:// recipe link is a mistake, not an attack)
  if (url.protocol !== 'https:') throw badLink('Only https:// links are allowed.');

  url.hash = ''; // the #part is never sent to a server anyway
  // checked again after cleaning: "new URL" can make a link longer (spaces become %20)
  if (url.toString().length > MAX_URL_LENGTH) throw badLink(`The link is too long (max ${MAX_URL_LENGTH} characters).`);
  return { url: url.toString(), host };
}

// Step 2: where the name really points. "recipes.evil.com" could be set up to point to
// 127.0.0.1, so we look the name up and refuse it if ANY of its addresses is private.
// Also refuses websites that don't exist, before a paid Spoonacular call is spent on them.
async function checkRecipeUrl(text, lookup = dns.lookup) {
  const { url, host } = checkUrlShape(text);
  let addresses;
  try {
    addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS).unref())
    ]);
  } catch {
    throw badLink('That website could not be found.');
  }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw badLink('That website is not allowed.');
  }
  return { url, host };
}

module.exports = { checkRecipeUrl, checkUrlShape, isPrivateAddress };
