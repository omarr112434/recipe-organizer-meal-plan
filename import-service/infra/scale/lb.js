// The load balancer in front of the copies of the Import & Ingredient service. It plays the role of
// the AWS Application Load Balancer (Floci only RECORDS the ALB; this one really forwards traffic).
//
//   In docker compose (START.bat):  node infra/scale/lb.js import-api-1:3001 import-api-2:3001 import-api-3:3001
//   On your PC (k6 tests):          node infra/scale/lb.js 3101 3102 3103
//
// What an ALB does, and what this file does:
//   - ONE address in front of many copies                     -> listens on LB_PORT (8081)
//   - round robin: copy 1, 2, 3, 1, 2, 3 ...                  -> pickTarget()
//   - health check every 3 s (GET /api/import-service/health) -> checkHealth()
//   - a copy that fails is skipped until it is healthy again  -> healthy flag
//   - a copy that dies mid-request: the request is tried ONCE on another copy
//   - the client's address goes in X-Forwarded-For           -> the app reads it (TRUST_PROXY=1)
// It also adds "X-Served-By: <copy>" to every answer, so you can SEE the round robin.
//
// SECURITY:
//   - request bodies above 1 MB are refused (413) BEFORE being buffered: a huge body can't fill
//     the load balancer's memory (the app's own limit is 64 kb)
//   - TRUST_FORWARDED_FOR=1 only when the ONLY way in is our nginx, which overwrites
//     X-Forwarded-For with the real browser address; otherwise the caller's own address is used,
//     so nobody can fake an address to dodge the per-address rate limits
const http = require('http');

const PORT = Number(process.env.LB_PORT) || 8081;
const BIND = process.env.LB_BIND || '127.0.0.1'; // 0.0.0.0 inside a container
const TRUST_FORWARDED_FOR = process.env.TRUST_FORWARDED_FOR === '1';
const MAX_BODY_BYTES = 1024 * 1024;

// "import-api-1:3001" -> { host: 'import-api-1', port: 3001 }; "3101" -> { host: '127.0.0.1', port: 3101 }
const targets = process.argv.slice(2).map((text) => {
  const [host, port] = text.includes(':') ? text.split(':') : ['127.0.0.1', text];
  return { host, port: Number(port), name: text.includes(':') ? host : `copy-${port}`, healthy: true };
});
if (targets.length === 0 || targets.some((t) => !Number.isInteger(t.port) || !/^[a-z0-9.-]+$/i.test(t.host))) {
  console.error('Usage: node infra/scale/lb.js 3101 3102 3103   or   node infra/scale/lb.js import-api-1:3001 ...');
  process.exit(1);
}

let next = 0;
function pickTarget() {
  for (let tries = 0; tries < targets.length; tries += 1) {
    const target = targets[next];
    next = (next + 1) % targets.length;
    if (target.healthy) return target;
  }
  return null; // every copy is down
}

function checkHealth() {
  for (const target of targets) {
    const req = http.get({ host: target.host, port: target.port, path: '/api/import-service/health', timeout: 2000 }, (res) => {
      const ok = res.statusCode === 200;
      if (ok !== target.healthy) console.log(`[lb] ${target.name} is now ${ok ? 'HEALTHY' : 'UNHEALTHY'}`);
      target.healthy = ok;
      res.resume();
    });
    req.on('error', () => {
      if (target.healthy) console.log(`[lb] ${target.name} is now UNHEALTHY (no answer)`);
      target.healthy = false;
      dropInFlight(target);
    });
    req.on('timeout', () => req.destroy());
  }
}
setInterval(checkHealth, 3000);

function clientAddress(req) {
  const direct = req.socket.remoteAddress.replace(/^::ffff:/, '');
  if (!TRUST_FORWARDED_FOR) return direct;
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((part) => part.trim()).filter(Boolean);
  return hops[hops.length - 1] || direct; // the entry our nginx wrote
}

// Requests a copy is answering right now. When the health check finds the copy dead, they are stopped
// at once instead of waiting for the 30 s timeout (a killed container just goes silent).
const inFlight = new Map(targets.map((target) => [target, new Set()]));
function dropInFlight(target) {
  for (const proxyReq of inFlight.get(target)) proxyReq.destroy(new Error('copy is down'));
}

// Safe to send again: the request never reached the copy, or it only READS (GET/HEAD/OPTIONS).
// A request that changes data (POST/PATCH/DELETE) may already have been done by the dead copy,
// so it is answered 502 instead of repeated (no recipe saved twice) - the same rule as AWS's ALB.
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

function forward(clientReq, clientRes, body, attempt) {
  const target = pickTarget();
  if (!target) {
    clientRes.writeHead(503, { 'content-type': 'application/json' });
    clientRes.end('{"error":{"code":"NO_HEALTHY_COPY","message":"The service is not available right now. Please try again."}}');
    return;
  }
  const headers = { ...clientReq.headers, 'x-forwarded-for': clientAddress(clientReq) };
  let connected = false;
  const proxyReq = http.request({ host: target.host, port: target.port, method: clientReq.method, path: clientReq.url, headers, timeout: 30000, agent: false }, (proxyRes) => {
    clientRes.writeHead(proxyRes.statusCode, { ...proxyRes.headers, 'x-served-by': target.name });
    proxyRes.pipe(clientRes);
  });
  inFlight.get(target).add(proxyReq);
  proxyReq.on('close', () => inFlight.get(target).delete(proxyReq));
  proxyReq.on('socket', (socket) => {
    socket.once('connect', () => { connected = true; });
    // no connection within 2 s: the copy is gone (a dead container does not even refuse)
    socket.setTimeout(2000, () => { if (!connected) proxyReq.destroy(new Error('connect timeout')); });
    socket.once('connect', () => socket.setTimeout(30000));
  });
  proxyReq.on('timeout', () => proxyReq.destroy(new Error('timeout')));
  proxyReq.on('error', () => {
    if (clientRes.headersSent) { clientRes.destroy(); return; } // the answer had started: nothing to redo
    console.log(`[lb] ${target.name} failed: no answer`);
    target.healthy = false;
    const safeToRepeat = !connected || READS.has(clientReq.method);
    if (attempt === 0 && safeToRepeat) {
      forward(clientReq, clientRes, body, 1); // once, on the next healthy copy
    } else {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end('{"error":{"code":"COPY_FAILED","message":"Something went wrong. Please try again."}}');
    }
  });
  proxyReq.end(body);
}

http.createServer((req, res) => {
  if (Number(req.headers['content-length'] || 0) > MAX_BODY_BYTES) {
    res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
    res.end('{"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body is too large."}}');
    req.destroy();
    return;
  }
  const parts = [];
  let size = 0;
  req.on('data', (part) => {
    size += part.length;
    if (size > MAX_BODY_BYTES) { // no or wrong Content-Length: stop reading at 1 MB
      if (!res.headersSent) {
        res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
        res.end('{"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body is too large."}}');
      }
      req.destroy();
      return;
    }
    parts.push(part);
  });
  req.on('end', () => { if (size <= MAX_BODY_BYTES) forward(req, res, Buffer.concat(parts), 0); });
}).listen(PORT, BIND, () => {
  console.log(`[lb] listening on ${BIND}:${PORT} -> ${targets.map((t) => t.name).join(', ')}`);
  checkHealth();
});

// stop cleanly when docker stops the container
process.on('SIGTERM', () => process.exit(0));
