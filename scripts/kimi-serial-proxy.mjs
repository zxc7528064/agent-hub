// A streaming reverse proxy that serializes Kimi model-generation requests.
// Both local Kimi Code and ARTEX use this endpoint, preventing account-level
// concurrency collisions while keeping their own Authorization headers.
import http from 'node:http';
import https from 'node:https';

const HOST = process.env.KIMI_QUEUE_HOST || '0.0.0.0';
const PORT = Number(process.env.KIMI_QUEUE_PORT || 18787);
const UPSTREAM = new URL(process.env.KIMI_QUEUE_UPSTREAM || 'https://api.kimi.ai');
const queues = { kimi: [], artex: [] };
let active = 0;
let activeSource = null;
let total = 0;
let kimiStreak = 0;

const queued = () => queues.kimi.length + queues.artex.length;

function trusted(address = '') {
  const ip = address.replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isGeneration(req) {
  if (req.method !== 'POST') return false;
  return /\/(?:chat\/completions|responses)(?:\?|$)/.test(req.url || '');
}

function pump() {
  if (active || !queued()) return;
  // Interactive Kimi turns get low latency, while every fourth slot is
  // reserved for ARTEX when both have work so background tasks cannot starve.
  const source = queues.kimi.length && (kimiStreak < 3 || !queues.artex.length) ? 'kimi' : 'artex';
  const entry = queues[source].shift();
  active = 1;
  activeSource = source;
  if (source === 'kimi') kimiStreak += 1;
  else kimiStreak = 0;
  entry.start();
}

function acquire(source, res) {
  return new Promise((resolve) => {
    const entry = {
      start() {
        res.off('close', cancel);
        resolve(true);
      },
    };
    const cancel = () => {
      const i = queues[source].indexOf(entry);
      if (i !== -1) queues[source].splice(i, 1);
      resolve(false);
    };
    res.once('close', cancel);
    queues[source].push(entry);
    pump();
  });
}

function release() {
  if (!active) return;
  active = 0;
  activeSource = null;
  setImmediate(pump);
}

function proxy(req, res, serialized) {
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    if (serialized) release();
  };
  const headers = { ...req.headers, host: UPSTREAM.host };
  delete headers.connection;
  delete headers['proxy-connection'];
  const transport = UPSTREAM.protocol === 'http:' ? http : https;
  const upstream = transport.request(
    {
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port || (UPSTREAM.protocol === 'http:' ? 80 : 443),
      method: req.method,
      path: req.url,
      headers,
      servername: UPSTREAM.hostname,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.once('end', done);
      upstreamRes.once('close', done);
      upstreamRes.once('error', done);
    },
  );
  upstream.once('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Kimi queue upstream error: ${err.message}`, type: 'proxy_error' } }));
    done();
  });
  req.once('aborted', () => upstream.destroy());
  res.once('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  if (!trusted(req.socket.remoteAddress)) {
    res.writeHead(403, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'forbidden' }));
  }
  if (req.method === 'GET' && req.url === '/__queue/status') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      active,
      activeSource,
      queued: queued(),
      queuedKimi: queues.kimi.length,
      queuedArtex: queues.artex.length,
      total,
      concurrency: 1,
      policy: 'kimi-3:artex-1',
    }));
  }
  const serialized = isGeneration(req);
  if (serialized) {
    total += 1;
    const source = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ? 'kimi' : 'artex';
    if (!(await acquire(source, res))) return;
  }
  proxy(req, res, serialized);
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.listen(PORT, HOST, () => console.log(`Kimi serial queue listening on ${HOST}:${PORT}`));

