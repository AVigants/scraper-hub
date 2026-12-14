// QA slice 06 harness: real hub + worker processes from dist/ with the exam ON, own fixture sites, stub workers.
// No imports from src/ or test/. Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');
export const REAL_CHROME = '/usr/bin/chromium-browser';

const procs = new Set();
const dirs = [];
const closers = [];

export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa06-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const c of closers.splice(0)) try { c(); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

// env knobs of hub and worker that the test's own env must not leak into a child
const KNOBS = ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'PRIORITY_CAP_TOTAL', 'HUB_URL', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS', 'MAX_PARALLEL', 'BENCH_MS', 'ONLINE_MS', 'EXIT_IP_URL', 'EXIT_CHECK_MS', 'EXAM_OFF', 'EXAM_EVERY_MS', 'EXAM_RETRY_MS', 'EXAM_DELAY_MS', 'EXAM_CHALLENGE_MS', 'ENROLL_TOKEN', 'CHROME_PATH', 'BROWSER_IDLE_MS', 'WORKER_VERSION', 'LAUNCH_TIMEOUT_MS', 'RETENTION_HOURS', 'DATA_DIR'];
const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of KNOBS) if (!(k in extra)) delete e[k];
  return e;
};

export const kill = (h) =>
  new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    c.once('exit', () => res());
    c.kill('SIGKILL');
  });
// graceful stop (SIGTERM): lets the worker close its Chromium and Xvfb
export const term = (h, ms = 8000) =>
  new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    const t = setTimeout(() => c.kill('SIGKILL'), ms);
    c.once('exit', () => (clearTimeout(t), res()));
    c.kill('SIGTERM');
  });

// Exam on. MAX_PARALLEL/BENCH_MS generous: pacing is not under test.
export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', MAX_PARALLEL: '100000', BENCH_MS: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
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
  for (let i = 0; i < 5; i++) {
    const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: hub.dataDir }), encoding: 'utf8', timeout: 15000 });
    const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
    if (k) return k;
    if (i === 4) throw new Error('no key: ' + r.stdout + r.stderr);
  }
}

// Real worker. Its guard allows only `allow` (default: the two fixture loopbacks, not 127.0.0.1: the hub's address).
export function startWorker({ hubUrl, key, name = 'w', slots = 1, env = {} }) {
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, ...(key && { WORKER_KEY: key }), WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', SSRF_ALLOW_HOSTS: '127.0.0.2,127.0.0.3', ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const w = { child, pid: child.pid, name, out: () => out, t0: Date.now() };
  w.stop = () => term(w);
  w.kill = () => kill(w);
  return w;
}

// A CHROME_PATH wrapper: execs the real Chromium while `flag` does not exist, exits 1 while it does.
export function chromeWrapper(dir, flag) {
  const p = join(dir, 'chrome-wrapper.sh');
  writeFileSync(p, `#!/bin/bash\n[ -e "${flag}" ] && exit 1\nexec ${REAL_CHROME} "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}

export function api(url, key) {
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(url + path, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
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
    // alive(): a function that throws when a process the wait depends on has died
    async until(id, statuses = ['done', 'failed', 'cancelled'], ms = 10000, alive = () => {}) {
      const end = Date.now() + ms;
      let last;
      while (Date.now() < end) {
        alive();
        last = (await a.get(id)).json;
        if (last && statuses.includes(last.status)) return last;
        await sleep(30);
      }
      throw new Error(`job ${id} not in ${statuses} after ${ms} ms: ${JSON.stringify(last)}`);
    },
    async fleetUntil(pred, ms = 3000, alive = () => {}) {
      const end = Date.now() + ms;
      let last;
      while (Date.now() < end) {
        alive();
        const r = await a.fleet();
        last = r.json;
        if (r.status !== 200) throw new Error(`GET /v1/fleet -> ${r.status} ${r.text.slice(0, 200)}`);
        if (last && pred(last)) return last;
        await sleep(40);
      }
      throw new Error(`fleet predicate not met after ${ms} ms: ${JSON.stringify(last)}`);
    },
  };
  return a;
}
export const wOf = (fleet, name) => fleet.workers.find((w) => w.name === name);
export const alive = (...hs) => () => { for (const h of hs) if (h.child.exitCode !== null || h.child.signalCode !== null) throw new Error(`process ${h.name ?? 'hub'} (pid ${h.pid}) died: ${h.out().slice(-400)}`); };

// Stub worker driven by hand: claims, fetches exam pages like a capable worker would, posts results.
export function stubWorker(hubUrl, key, { version = 'stub1' } = {}) {
  const post = async (path, body) => {
    const r = await fetch(hubUrl + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const s = {
    version,
    exits: [{ name: 'direct', pool: 'direct', country: null, public_ip: '127.0.0.9' }],
    claim: (free = 4, hold_ms = 0) => post('/v1/worker/claim', { free, labels: ['http', 'browser', 'headful'], exits: s.exits, version: s.version, hold_ms }),
    result: (attempt_id, outcome, extra = {}) =>
      post('/v1/worker/result', { attempt_id, outcome, http_status: outcome === 'ok' ? 200 : null, final_url: 'http://127.0.0.1/x', scraped_at: new Date().toISOString(), error: outcome === 'ok' ? null : outcome, ...extra }),
    async next(ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const c = await s.claim(8, 0);
        if (c.json?.jobs?.length) return c.json;
        await sleep(40);
      }
      return null;
    },
  };
  return s;
}

// What a capable browser would render for one exam job: follow redirects, decode script-written answers (the nonce sits in base64 in the page source).
export async function render(spec) {
  const headers = { ...(spec.request?.headers ?? {}) };
  if (spec.browser?.user_agent) headers['user-agent'] = spec.browser.user_agent;
  if (spec.browser?.locale) headers['accept-language'] = `${spec.browser.locale},${spec.browser.locale.split('-')[0]};q=0.9`;
  if (spec.request?.cookies?.length) headers.cookie = spec.request.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  let url = spec.url;
  for (let i = 0; i < 100; i++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'follow' });
    let html = await res.text();
    const js = html.match(/location\.replace\('([^']+)'\)/);
    if (js) { url = new URL(js[1], url).href; continue; }
    if (/just a moment/i.test(html)) { await sleep(200); continue; }
    const b = html.match(/atob\('([^']+)'\)/);
    if (b) html += `<p id="answer">${Buffer.from(b[1], 'base64').toString()}</p>`;
    return { http_status: res.status, html };
  }
  throw new Error('exam page never settled');
}

export const spec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
let n = 0;
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}n=${++n}`;

// Fixture site on a loopback address; /slow?ms= delays; counts hits.
export async function startSite(host = '127.0.0.2') {
  const site = { hits: 0 };
  const timers = new Set();
  const server = createServer((req, res) => {
    site.hits++;
    const u = new URL(req.url, 'http://x');
    const ms = Number(u.searchParams.get('ms') ?? 0);
    const reply = () => res.writeHead(200, { 'content-type': 'text/html' }).end(`<html><body><p id="ok">ok ${u.pathname}</p></body></html>`);
    if (ms > 0) timers.add(setTimeout(reply, ms)); else reply();
  });
  await new Promise((r) => server.listen(0, host, r));
  closers.push(() => { timers.forEach(clearTimeout); server.close(); server.closeAllConnections(); });
  return Object.assign(site, { url: `http://${host}:${server.address().port}`, close: () => new Promise((r) => { timers.forEach(clearTimeout); server.close(() => r()); server.closeAllConnections(); }) });
}

// Hub + client key (+ a fixture site). Everything is killed in t.after().
export async function stack(t, { hubEnv = {}, site = true } = {}) {
  const s = { hub: await startHub({ env: hubEnv }), workers: [], wkeys: {} };
  s.ckey = mkKey(s.hub, 'client', 'c');
  s.api = api(s.hub.url, s.ckey);
  if (site) s.site = await startSite('127.0.0.2');
  s.startWorker = (o = {}) => {
    const nm = o.name ?? 'w';
    if (!o.noKey) s.wkeys[nm] ??= mkKey(s.hub, 'worker', nm);
    const w = startWorker({ hubUrl: s.hub.url, key: o.noKey ? undefined : s.wkeys[nm], ...o });
    s.workers.push(w);
    return w;
  };
  s.alive = (...ws) => alive(s.hub, ...ws);
  t.after(async () => {
    for (const w of s.workers) await w.stop();
    await s.hub.stop();
    await s.site?.close();
    cleanup();
  });
  return s;
}
