// A tiny local load balancer: plays the role of the AWS Application Load Balancer on your PC
// (Floci only RECORDS the ALB; this one really forwards the traffic, like in Lab 8).
//
//   node infra/scale/lb.js 3101 3102 3103          (listens on http://localhost:8081)
//
// What an ALB does, and what this file does:
//   - ONE address in front of many copies                    -> listens on port 8081
//   - round robin: copy 1, 2, 3, 1, 2, 3 ...                 -> pickTarget()
//   - health check every 3 s (GET /api/import-service/health)-> checkHealth()
//   - a copy that fails is skipped until it is healthy again -> healthy flag
//   - the real client address goes in X-Forwarded-For        -> the app reads it (TRUST_PROXY=1)
// It also adds "X-Served-By: copy-<port>" to every answer, so you can SEE the round robin.
const http = require('http');

const PORT = Number(process.env.LB_PORT) || 8081;
const targets = process.argv.slice(2).map((port) => ({ port: Number(port), healthy: true }));
if (targets.length === 0 || targets.some((t) => !Number.isInteger(t.port))) {
  console.error('Usage: node infra/scale/lb.js 3101 3102 3103');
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
    const req = http.get({ host: '127.0.0.1', port: target.port, path: '/api/import-service/health', timeout: 2000 }, (res) => {
      const ok = res.statusCode === 200;
      if (ok !== target.healthy) console.log(`[lb] copy-${target.port} is now ${ok ? 'HEALTHY' : 'UNHEALTHY'}`);
      target.healthy = ok;
      res.resume();
    });
    req.on('error', () => {
      if (target.healthy) console.log(`[lb] copy-${target.port} is now UNHEALTHY (no answer)`);
      target.healthy = false;
    });
    req.on('timeout', () => req.destroy());
  }
}
setInterval(checkHealth, 3000);

function forward(clientReq, clientRes, body, attempt) {
  const target = pickTarget();
  if (!target) {
    clientRes.writeHead(503, { 'content-type': 'application/json' });
    clientRes.end('{"error":{"code":"NO_HEALTHY_COPY","message":"No healthy copy."}}');
    return;
  }
  const headers = { ...clientReq.headers, 'x-forwarded-for': clientReq.socket.remoteAddress.replace(/^::ffff:/, '') };
  const proxyReq = http.request({ host: '127.0.0.1', port: target.port, method: clientReq.method, path: clientReq.url, headers }, (proxyRes) => {
    clientRes.writeHead(proxyRes.statusCode, { ...proxyRes.headers, 'x-served-by': `copy-${target.port}` });
    proxyRes.pipe(clientRes);
  });
  proxyReq.on('error', () => {
    // the copy died while we were talking to it: mark it down and try the next one ONCE
    console.log(`[lb] copy-${target.port} failed: connection refused`);
    target.healthy = false;
    if (attempt === 0) forward(clientReq, clientRes, body, 1);
    else if (!clientRes.headersSent) { clientRes.writeHead(502); clientRes.end(); }
  });
  proxyReq.end(body);
}

http.createServer((req, res) => {
  const parts = [];
  req.on('data', (part) => parts.push(part));
  req.on('end', () => forward(req, res, Buffer.concat(parts), 0));
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[lb] listening on http://localhost:${PORT} -> copies ${targets.map((t) => t.port).join(', ')}`);
  checkHealth();
});
