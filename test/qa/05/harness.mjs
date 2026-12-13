// QA slice 05 harness: real hub + worker processes from dist/, own fixture sites, IP echo, counting proxy, stub workers.
// No imports from src/ or test/. Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');

const procs = new Set();
const dirs = [];
const closers = [];

export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa05-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const c of closers.splice(0)) try { c(); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'PRIORITY_CAP_TOTAL', 'HUB_URL', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS', 'MAX_PARALLEL', 'BENCH_MS', 'ONLINE_MS', 'EXIT_IP_URL', 'EXIT_CHECK_MS']) if (!(k in extra)) delete e[k];
  return e;
};

export const kill = (h) =>
  new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    c.once('exit', () => res());
    c.kill('SIGKILL');
  });

// The hub keeps the real defaults (max_parallel 1, bench 1 h) unless env says otherwise.
export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', EXAM_OFF: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(child);
  let out = '';
  const url = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('hub did not start: ' + out)), 8000);
    const on = (d) => {
      out += d;
      const m = out.match(/listening on (http:\/\/\S+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.once('exit', () => (clearTimeout(t), rej(new Error('hub exited: ' + out))));
  });
  const h = { url, dataDir, child, pid: child.pid, env, out: () => out };
  h.stop = () => kill(h);
  return h;
}

export function mkKey(hub, kind, name, extra = []) {
  const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: hub.dataDir }), encoding: 'utf8', timeout: 15000 });
  const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
  if (!k) throw new Error('no key: ' + r.stdout + r.stderr);
  return k;
}

// Real worker. ipUrl = its IP echo (default: a closed port, so no IP).
export function startWorker({ hubUrl, key, name = 'w', slots = 1, ipUrl = 'http://127.0.0.1:1/', env = {} }) {
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, WORKER_KEY: key, WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: ipUrl, SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', ...env }),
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
  const call = async (method, path, body) => {
    const r = await fetch(url + path, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const a = {
    call,
    submit: (spec) => call('POST', '/v1/jobs', spec),
    get: (id) => call('GET', `/v1/jobs/${id}`),
    fleet: () => call('GET', '/v1/fleet'),
    async until(id, statuses = ['done', 'failed', 'cancelled'], ms = 10000) {
      const end = Date.now() + ms;
      let last;
      while (Date.now() < end) {
        last = (await a.get(id)).json;
        if (last && statuses.includes(last.status)) return last;
        await sleep(30);
      }
      throw new Error(`job ${id} not in ${statuses} after ${ms} ms: ${JSON.stringify(last)}`);
    },
    async fleetUntil(pred, ms = 3000) {
      const end = Date.now() + ms;
      let last;
      while (Date.now() < end) {
        last = (await a.fleet()).json;
        if (last && pred(last)) return last;
        await sleep(50);
      }
      throw new Error(`fleet predicate not met after ${ms} ms: ${JSON.stringify(last)}`);
    },
  };
  return a;
}

// Stub worker: claims and posts results by hand, with exits of its choice.
export function stubWorker(hubUrl, key, ip, { labels = ['http', 'browser'], name = 'direct' } = {}) {
  const post = async (path, body) => {
    const r = await fetch(hubUrl + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const s = {
    ip,
    exits: () => [{ name, pool: 'direct', country: null, public_ip: s.ip }],
    claim: (free = 4, hold_ms = 0) => post('/v1/worker/claim', { free, labels, exits: s.exits(), version: 'stub', hold_ms }),
    result: (attempt_id, outcome, extra = {}) =>
      post('/v1/worker/result', { attempt_id, outcome, http_status: outcome === 'ok' ? 200 : outcome === 'blocked' ? 403 : null, final_url: 'http://127.0.0.1/x', scraped_at: new Date().toISOString(), error: outcome === 'ok' ? null : outcome, ...extra }),
    // claim until one job arrives (deadline ms), return the claimed job
    async next(ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const c = await s.claim(1, 0);
        if (c.json?.jobs?.length) return c.json.jobs[0];
        await sleep(40);
      }
      return null;
    },
  };
  return s;
}

export const spec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
let n = 0;
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}n=${++n}`;

// Fixture site on a loopback address. starts = [{ path, t }], maxInflight = highest concurrent requests.
export async function startSite(host = '127.0.0.1') {
  const starts = [];
  const timers = new Set();
  const counts = new Map();
  let inflight = 0;
  const site = { maxInflight: 0 };
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    starts.push({ path: u.pathname + u.search, t: Date.now() });
    inflight++;
    site.maxInflight = Math.max(site.maxInflight, inflight);
    res.on('close', () => inflight--);
    const html = (b, s = 200, h = {}) => res.writeHead(s, { 'content-type': 'text/html', ...h }).end(b);
    const ms = Number(u.searchParams.get('ms') ?? 0);
    const reply = () => {
      const p = u.pathname;
      const m = p.match(/^\/status\/(\d+)$/);
      if (m) return html(`<html><body>status ${m[1]}</body></html>`, Number(m[1]));
      if (p === '/flaky') {
        // the first hit of key k answers `first` (default 403), every later one 200
        const k = u.searchParams.get('k') ?? '';
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return counts.get(k) === 1 ? html('<html><body>nope</body></html>', Number(u.searchParams.get('first') ?? 403)) : html('<html><body>fine</body></html>');
      }
      if (p === '/hang1') {
        const k = u.searchParams.get('k') ?? '';
        counts.set(k, (counts.get(k) ?? 0) + 1);
        if (counts.get(k) === 1) { const t = setTimeout(() => res.writableEnded || html('late'), 5000); timers.add(t); return; }
        return html('<html><body>fine</body></html>');
      }
      if (p === '/redirect-private') return res.writeHead(302, { location: 'http://10.255.255.1/x' }).end();
      if (p === '/407') return res.writeHead(407, { 'content-type': 'text/html' }).end('<html><body>proxy auth</body></html>');
      html('<html><body>ok</body></html>');
    };
    if (ms > 0) { const t = setTimeout(reply, ms); timers.add(t); } else reply();
  });
  await new Promise((r) => server.listen(0, host, r));
  const port = server.address().port;
  closers.push(() => { timers.forEach(clearTimeout); server.close(); server.closeAllConnections(); });
  return Object.assign(site, {
    url: `http://${host}:${port}`,
    starts,
    // start times of paths containing needle
    times: (needle) => starts.filter((s) => s.path.includes(needle)).map((s) => s.t),
    close: () => new Promise((r) => { timers.forEach(clearTimeout); server.close(() => r()); server.closeAllConnections(); }),
  });
}

// IP echo: /<anything> answers ip=<ips[path]> (or `default`); the test changes `ips` at will.
export async function startEcho(ips = {}) {
  const e = { ips, hits: 0 };
  const server = createServer((req, res) => {
    e.hits++;
    const ip = e.ips[req.url.split('?')[0].slice(1)] ?? e.ips.default;
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`fl=1\nip=${ip}\nts=1\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  e.url = (name) => `http://127.0.0.1:${server.address().port}/${name}`;
  e.close = () => new Promise((r) => (server.close(() => r()), server.closeAllConnections()));
  return e;
}

// Counting proxy between a worker and the hub: records the time of every claim request.
export async function startCountProxy(getTarget) {
  const claims = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === '/v1/worker/claim') claims.push(Date.now());
    const ctl = new AbortController();
    res.on('close', () => ctl.abort());
    try {
      const headers = Object.fromEntries(['authorization', 'content-type', 'content-encoding'].filter((h) => req.headers[h]).map((h) => [h, req.headers[h]]));
      const up = await fetch(getTarget() + req.url, { method: req.method, headers, body: req.method === 'GET' ? undefined : body, signal: ctl.signal });
      const text = await up.text();
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
    } catch {
      res.writeHead(502).end('upstream down');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, claims, close: () => new Promise((r) => (server.close(() => r()), server.closeAllConnections())) };
}

// Hub + client key + worker key (+ sites). Everything is killed in t.after().
export async function stack(t, { hubEnv = {}, sites = 1 } = {}) {
  const hosts = ['127.0.0.1', '127.0.0.2', '127.0.0.3'].slice(0, sites);
  const siteList = [];
  for (const h of hosts) siteList.push(await startSite(h));
  const hub = await startHub({ env: hubEnv });
  const ckey = mkKey(hub, 'client', 'c');
    const s = { sites: siteList, site: siteList[0], hub, ckey, api: api(hub.url, ckey), workers: [] };
  s.wkeys = {};
  s.startWorker = (o = {}) => { const nm = o.name ?? 'w'; s.wkeys[nm] ??= mkKey(hub, 'worker', nm); const w = startWorker({ hubUrl: hub.url, key: s.wkeys[nm], ...o }); s.workers.push(w); return w; };
  s.stub = (ip, o) => stubWorker(hub.url, (s.wkeys.stub ??= mkKey(hub, 'worker', 'stub')), ip, o);
  t.after(async () => {
    for (const w of s.workers) await w.stop();
    await hub.stop();
    for (const x of siteList) await x.close();
    cleanup();
  });
  return s;
}

// Wait until the fleet lists `n` workers with a public ip each (a real worker has sent its first claim).
export const workersUp = (a, n, ms = 5000) => a.fleetUntil((f) => f.workers.filter((w) => w.exits.some((e) => e.public_ip)).length >= n, ms);
export const gaps = (ts) => ts.slice(1).map((t, i) => t - ts[i]);
