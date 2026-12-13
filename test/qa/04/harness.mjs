// QA slice 04 harness: real hub + worker processes from dist/, own fixture site, own proxies. No imports from src/ or test/.
// Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');

export const MARKER = 'QA-MARKER-5d1e';
const procs = new Set();
const dirs = [];
const closers = [];

export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa04-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const c of closers.splice(0)) try { c(); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'PRIORITY_CAP_TOTAL', 'HUB_URL', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS']) if (!(k in extra)) delete e[k];
  return e;
};

export function kill(h) {
  return new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    c.once('exit', () => res());
    c.kill('SIGKILL');
  });
}

// MAX_PARALLEL / BENCH_MS (slice 05): pacing and benches are not under test here; one fixture site takes many jobs at once and many blocks.
export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', MAX_PARALLEL: '100000', BENCH_MS: '1', EXAM_OFF: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(child);
  let out = '';
  const url = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('hub did not start: ' + out)), 20000);
    const on = (d) => {
      out += d;
      const m = out.match(/listening on (http:\/\/\S+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.once('exit', () => rej(new Error('hub exited: ' + out)));
  });
  const h = { url, dataDir, child, pid: child.pid, env, out: () => out };
  h.stop = () => kill(h);
  return h;
}

export function mkKey(hub, kind, name, extra = []) {
  const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: hub.dataDir }), encoding: 'utf8' });
  const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
  if (!k) throw new Error('no key: ' + r.stdout + r.stderr);
  return k;
}

// EXIT_IP_URL (slice 05): a closed port, so a test worker never asks the internet for its IP.
export function startWorker({ hubUrl, key, name = 'w', slots = 1, allow = '127.0.0.1', env = {} }) {
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, WORKER_KEY: key, WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', SSRF_ALLOW_HOSTS: allow, ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const w = { child, pid: child.pid, out: () => out };
  w.stop = () => kill(w);
  return w;
}

export function api(url, key) {
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(url + path, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
  };
  const a = {
    call,
    submit: (spec) => call('POST', '/v1/jobs', spec),
    get: (id) => call('GET', `/v1/jobs/${id}`),
    del: (id) => call('DELETE', `/v1/jobs/${id}`),
    async until(id, statuses = ['done', 'failed', 'cancelled'], ms = 15000) {
      const end = Date.now() + ms;
      let last;
      while (Date.now() < end) {
        last = (await a.get(id)).json;
        if (last && statuses.includes(last.status)) return last;
        await sleep(50);
      }
      throw new Error(`job ${id} not in ${statuses} after ${ms} ms: ${JSON.stringify(last)}`);
    },
  };
  return a;
}

// http-engine job spec with the knobs that keep tests stable across later slices (no retries, no pacing).
let n = 0;
export const spec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}n=${++n}`;

// Local fixture site (own implementation). requests = "METHOD path?query".
export async function startSite(host = '127.0.0.1') {
  const requests = [];
  const starts = [];
  const timers = new Set();
  const slowSeen = new Map();
  const counts = new Map();
  const big = Buffer.from(`<html><body><h1>${MARKER}</h1>` + Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919 + 13) % 251)).toString('base64').repeat(1300)).subarray(0, 5 * 1024 * 1024);
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    requests.push(`${req.method} ${u.pathname}${u.search}`);
    starts.push({ path: `${u.pathname}${u.search}`, t: Date.now() });
    const p = u.pathname;
    const html = (b, s = 200, h = {}) => res.writeHead(s, { 'content-type': 'text/html; charset=utf-8', ...h }).end(b);
    if (p === '/static') return html(`<html><body><h1>${MARKER}</h1></body></html>`);
    const m = p.match(/^\/status\/(\d+)$/);
    if (m) return html(`<html><body>status ${m[1]}</body></html>`, Number(m[1]));
    if (p === '/slow') {
      // key=<k>: only the first hit with that key is slow (a re-run answers at once)
      const key = u.searchParams.get('key');
      const seen = key ? (slowSeen.get(key) ?? 0) : 0;
      if (key) slowSeen.set(key, seen + 1);
      const ms = seen ? 0 : Number(u.searchParams.get('ms') ?? 1000);
      const t = setTimeout(() => (timers.delete(t), res.writableEnded || html(`<html><body>${MARKER} slow</body></html>`)), ms);
      timers.add(t);
      return;
    }
    if (p === '/count') {
      // a different body on every hit of the same key: tells a re-scrape from a cache hit
      const key = u.searchParams.get('k') ?? '';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return html(`<html><body>count-${key}-${counts.get(key)}</body></html>`);
    }
    if (p === '/flip') {
      // 200 on the first hit of a key, 500 on every later one (the trap: a failed refresh must not evict the good result)
      const key = u.searchParams.get('k') ?? '';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      const c = counts.get(key);
      return c === 1 ? html(`<html><body>flip-good-${key}</body></html>`) : html(`<html><body>flip-bad-${c}</body></html>`, 500);
    }
    if (p === '/challenge') return html('<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>', Number(u.searchParams.get('status') ?? 200));
    if (p === '/redirect-to') return res.writeHead(302, { location: u.searchParams.get('to') }).end();
    if (p === '/echo') return res.writeHead(200, { 'content-type': 'application/json', 'X-Mixed-Case': 'Yes', 'set-cookie': 'seen=1; Path=/' }).end(JSON.stringify(req.headers));
    if (p === '/big') return html(big);
    html('not found', 404);
  });
  await new Promise((r) => server.listen(0, host, r));
  const port = server.address().port;
  closers.push(() => { timers.forEach(clearTimeout); server.close(); server.closeAllConnections(); });
  return {
    url: `http://${host}:${port}`,
    port,
    requests,
    starts,
    bigSha: sha256(big),
    bigBytes: big.length,
    hits: (needle) => requests.filter((r) => r.includes(needle)).length,
    close: () => new Promise((r) => { timers.forEach(clearTimeout); server.close(() => r()); server.closeAllConnections(); }),
  };
}

export async function closedPort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

// Forwarding proxy with a mutable target. faults: queue of 'drop' | 'after' applied to result POSTs
// ('drop' = not forwarded, 502; 'after' = forwarded, reply replaced by a 502). resultPosts records attempt_ids.
export async function startProxy(getTarget, faults = []) {
  const queue = [...faults];
  const resultPosts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const isResult = req.method === 'POST' && req.url === '/v1/worker/result';
    const fault = isResult ? queue.shift() : undefined;
    if (isResult) {
      try {
        const raw = req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
        resultPosts.push(JSON.parse(raw.toString('utf8')).attempt_id);
      } catch {}
    }
    if (fault === 'drop') return res.writeHead(502).end('bad gateway');
    try {
      const headers = Object.fromEntries(['authorization', 'content-type', 'content-encoding'].filter((h) => req.headers[h]).map((h) => [h, req.headers[h]]));
      const up = await fetch(getTarget() + req.url, { method: req.method, headers, body: req.method === 'GET' ? undefined : body });
      const text = await up.text();
      if (fault === 'after') return res.writeHead(502).end('bad gateway');
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
    } catch {
      res.writeHead(502).end('upstream down');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, resultPosts, close: () => new Promise((r) => (server.close(() => r()), server.closeAllConnections())) };
}

// Fully valid worker result body for manual POSTs.
export const workerResult = (attempt_id, extra = {}) => ({
  attempt_id, outcome: 'ok', http_status: 200, final_url: 'http://127.0.0.1/x', scraped_at: new Date().toISOString(), html: `<p>${MARKER}</p>`, ...extra,
});

// Hub + fixture site + clients (+ a worker unless worker:false). Everything is killed in t.after().
export async function stack(t, { hubEnv = {}, clients = ['a'], worker = true, slots = 1, caps = {} } = {}) {
  const site = await startSite();
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', ...hubEnv } });
  const keys = Object.fromEntries(clients.map((c) => [c, mkKey(hub, 'client', c, caps[c] ?? [])]));
  const wkey = mkKey(hub, 'worker', 'w1');
  const apis = Object.fromEntries(clients.map((c) => [c, api(hub.url, keys[c])]));
  const s = { site, hub, keys, wkey, api: apis[clients[0]], apis, workers: [] };
  s.startWorker = (o = {}) => { const w = startWorker({ hubUrl: hub.url, key: wkey, slots, ...o }); s.workers.push(w); return w; };
  if (worker) s.startWorker();
  t.after(async () => {
    for (const w of s.workers) await w.stop();
    await hub.stop();
    await site.close();
    cleanup();
  });
  return s;
}
export const bodyOf = (j) => j.result?.html;
