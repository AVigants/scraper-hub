// QA slice 02 harness: real hub + worker processes from dist/, own fixture site. No imports from src/ or test/.
// Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');

const procs = new Set();
const dirs = [];
const closers = [];

export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa02-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// alive = not gone, not a zombie, and still has a command line (a killed process being torn down keeps state D with an empty cmdline until its memory is released)
export const alive = (pid) => { try { process.kill(pid, 0); if (isZombie(pid)) return false; return readFileSync(`/proc/${pid}/cmdline`, 'utf8').length > 0; } catch { return false; } };

// ---- /proc helpers
function stat(pid) {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const r = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return { state: r[0], ppid: Number(r[1]) };
  } catch { return null; }
}
const isZombie = (pid) => { const s = stat(pid); return !s || s.state === 'Z'; };
export function allProcs() {
  const out = [];
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue;
    const s = stat(n);
    if (!s || s.state === 'Z') continue;
    let cmd = '';
    try { cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { continue; }
    out.push({ pid: Number(n), ppid: s.ppid, cmd });
  }
  return out;
}
// Chromium processes whose command line mentions `needle` (the worker's own TMPDIR), plus all their descendants.
export function chromiumTree(needle) {
  const all = allProcs();
  const found = new Set(all.filter((p) => p.cmd.includes(needle)).map((p) => p.pid));
  for (let grew = true; grew; ) { grew = false; for (const p of all) if (found.has(p.ppid) && !found.has(p.pid)) { found.add(p.pid); grew = true; } }
  return all.filter((p) => found.has(p.pid));
}
// main browser processes (no --type=) of a worker's TMPDIR
export const browserMains = (needle) => chromiumTree(needle).filter((p) => /chrom/.test(p.cmd.split(' ')[0]) && !/--type=/.test(p.cmd) && p.cmd.includes('--user-data-dir'));
export const xvfbOf = (workerPid) => allProcs().filter((p) => /(^|\/)Xvfb\b/.test(p.cmd.split(' ')[0]) && p.ppid === workerPid);
export async function until(fn, ms = 10000, step = 50) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(step); }
}

export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) try { p.kill('SIGKILL'); } catch {}
  for (const c of closers.splice(0)) try { c(); } catch {}
  // anything left that carries one of our temp dirs
  for (const d of dirs) for (const p of chromiumTree(d)) try { process.kill(p.pid, 'SIGKILL'); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'HUB_URL', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS', 'BROWSER_IDLE_MS', 'CHALLENGE_BUDGET_MS', 'CHROME_PATH', 'PROTOCOL_TIMEOUT_MS']) if (!(k in extra)) delete e[k];
  return e;
};

export function exited(child) {
  return new Promise((res) => { if (child.exitCode !== null || child.signalCode !== null) return res(); child.once('exit', () => res()); });
}

// MAX_PARALLEL / BENCH_MS (slice 05): pacing and benches are not under test here; one fixture site takes many jobs at once and many blocks.
export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', MAX_PARALLEL: '100000', BENCH_MS: '1', EXAM_OFF: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(child);
  let out = '';
  const url = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('hub did not start: ' + out)), 20000);
    const on = (d) => { out += d; const m = out.match(/listening on (http:\/\/\S+)/); if (m) { clearTimeout(t); res(m[1]); } };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.once('exit', () => rej(new Error('hub exited: ' + out)));
  });
  const h = { url, dataDir, child, pid: child.pid, out: () => out };
  h.stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited(child); };
  return h;
}

export function mkKey(hub, kind, name, extra = []) {
  const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: hub.dataDir }), encoding: 'utf8' });
  const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
  if (!k) throw new Error('no key: ' + r.stdout + r.stderr);
  return k;
}

// Worker with its own TMPDIR (Chromium profiles + Xvfb are found through it). stop() = SIGTERM, the way the worker is meant to stop.
// EXIT_IP_URL (slice 05): a closed port, so a test worker never asks the internet for its IP.
export function startWorker({ hubUrl, key, name = 'w', slots = 1, allow = '127.0.0.1', env = {} }) {
  const tdir = tmp();
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, WORKER_KEY: key, WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', SSRF_ALLOW_HOSTS: allow, TMPDIR: tdir, ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  const w = { child, pid: child.pid, tdir, out: () => out, browsers: () => browserMains(tdir), tree: () => chromiumTree(tdir), xvfb: () => xvfbOf(child.pid) };
  w.stopping = false;
  w.dead = () => deadOf(`worker ${name} (pid ${child.pid}): ${out.slice(-300).replace(/\s+/g, ' ')}`, child, () => w.stopping);
  w.term = async (ms = 20000) => { w.stopping = true; child.kill('SIGTERM'); await Promise.race([exited(child), sleep(ms)]); };
  w.stop = async () => { w.stopping = true; if (child.exitCode === null && child.signalCode === null) await w.term(); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited(child); };
  return w;
}

// A process we started that died on its own: returns what to say, or null. A stopping worker (term/stop called) is not "dead".
export const deadOf = (label, child, stopping = () => false) =>
  child.exitCode === null && child.signalCode === null ? null : stopping() ? null : `${label} exited (code ${child.exitCode}, signal ${child.signalCode})`;

export function api(url, key, dead = () => null) {
  const call = async (method, path, body) => {
    const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const a = {
    call,
    submit: (spec) => call('POST', '/v1/jobs', spec),
    get: (id) => call('GET', `/v1/jobs/${id}`),
    async until(id, statuses = ['done', 'failed', 'cancelled'], ms = 60000) {
      const end = Date.now() + ms; let last;
      while (Date.now() < end) {
        const d = dead(); // fail at once when the worker or hub the job depends on has died
        if (d) throw new Error(`job ${id}: ${d}; last view ${JSON.stringify(last)?.slice(0, 200)}`);
        last = (await a.get(id)).json; if (last && statuses.includes(last.status)) return last; await sleep(50);
      }
      throw new Error(`job ${id} not in ${statuses} after ${ms} ms: ${JSON.stringify(last)}`);
    },
    // submit and wait for the end; returns the job view
    async run(s, ms) { const r = await a.submit(s); if (r.status >= 300) throw new Error('submit ' + r.status + ' ' + r.text); return a.until(r.json.id, undefined, ms); },
  };
  return a;
}

let n = 0;
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}n=${++n}`;
// browser job spec with the knobs that keep tests stable across later slices
export const bspec = (url, extra = {}) => ({ url, engine: 'browser', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra, browser: { headless: true, ...(extra.browser ?? {}) } });
export const hspec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
export const JSMARK = 'JS-MARKER-2';

// Local fixture site (own implementation). requests = "METHOD path?query" (also start times).
export async function startSite(host = '127.0.0.1') {
  const requests = [];
  const first = new Map(); // key -> first hit time
  const timers = new Set();
  const sockets = new Set();
  let inflight = 0, peak = 0;
  const track = { active: 0, peak: 0, log: [] }; // /page slow pages: concurrent open requests
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    requests.push(`${req.method} ${p}${u.search}`);
    const html = (b, s = 200, h = {}) => res.writeHead(s, { 'content-type': 'text/html; charset=utf-8', ...h }).end(b);
    const later = (ms, fn) => { const t = setTimeout(() => (timers.delete(t), fn()), ms); timers.add(t); };
    const q = (k, d) => u.searchParams.get(k) ?? d;
    if (p === '/favicon.ico') return res.writeHead(404).end();
    if (p === '/static') return html('<html><body><h1>STATIC-OK</h1></body></html>');
    if (p === '/js') return html(`<html><body><div id=a></div><script>document.getElementById('a').textContent='JS-MARKER-'+(1+1)</script></body></html>`);
    if (p === '/late') return html(`<html><body><div id=x></div><script>setTimeout(()=>{document.getElementById('x').innerHTML='<p id=late>LATE-OK</p>'},3000)</script></body></html>`);
    if (p === '/never-sel') return html('<html><body><p>no selector here</p></body></html>');
    if (p === '/jsredirect') return html(`<html><body>SOURCE-PAGE<script>document.addEventListener('DOMContentLoaded',()=>{location.replace('/target?from=js')})</script></body></html>`);
    if (p === '/jsredirect-late') return html(`<html><body>SOURCE-PAGE<script>setTimeout(()=>location.replace('/target?from=late'),150)</script></body></html>`);
    if (p === '/target') return html('<html><body><h1>TARGET-PAGE</h1></body></html>');
    if (p === '/status') return html(`<html><body>status ${q('s')}</body></html>`, Number(q('s', 200)));
    // challenge that turns into the real page `ms` after the first hit of its key, as a reload (status = challenge status)
    if (p === '/ch') {
      const k = q('k', 'x');
      if (!first.has(k)) first.set(k, Date.now());
      const ms = Number(q('ms', 4000));
      if (Date.now() - first.get(k) >= ms) return html('<html><body><h1>REAL-PAGE-AFTER-CHALLENGE</h1></body></html>');
      return html(`<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.<script>setTimeout(()=>location.reload(),500)</script></body></html>`, Number(q('status', 200)));
    }
    // challenge swapped in place by script (status stays what it was)
    if (p === '/ch-swap') return html(`<html><head><title>Just a moment...</title></head><body><div id=c>Checking your browser before accessing the site.</div><script>setTimeout(()=>{document.title='ok';document.getElementById('c').textContent='SWAPPED-REAL-PAGE'},${q('ms', 4000)})</script></body></html>`, Number(q('status', 200)));
    if (p === '/ch-never') return html(`<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>`, Number(q('status', 200)));
    // a page that never finishes loading: blocking script that never answers
    if (p === '/hang') return html('<html><body>HANG-START<script src="/never.js"></script></body></html>');
    if (p === '/never.js') return; // no answer
    if (p === '/noanswer') return;
    // a page that takes `ms` to answer; tracks concurrent in-flight
    if (p === '/page') {
      track.active++; track.peak = Math.max(track.peak, track.active);
      track.log.push({ t: Date.now(), active: track.active, id: q('i') });
      let ended = false;
      const end = () => { if (!ended) { ended = true; track.active--; } };
      res.on('close', end);
      return later(Number(q('ms', 3000)), () => { html(`<html><body><h1>PAGE-${q('i', '')}</h1></body></html>`); end(); });
    }
    if (p === '/img-page') return html(`<html><body>IMG-PAGE<img src="/img.png?id=${q('id', '')}"></body></html>`);
    if (p === '/img.png') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (p === '/echo') {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-qa-resp': 'yes', 'set-cookie': 'earned=1; Path=/' }).end(`<html><body><pre id=h>${JSON.stringify(req.headers)}</pre></body></html>`);
    }
    if (p === '/console') return html(`<html><body>CONSOLE-PAGE<script>console.log('hello-log');console.warn('hello-warn');console.error('hello-error')</script></body></html>`);
    if (p === '/pagethrows') return html(`<html><body>PAGE-THROWS<script>throw new Error('page boom')</script></body></html>`);
    if (p === '/cookie-set') return res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] }).end('<html><body>COOKIES-SET</body></html>');
    html('not found', 404);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, host, r));
  const port = server.address().port;
  const shut = () => { timers.forEach(clearTimeout); server.close(); for (const s of sockets) s.destroy(); };
  closers.push(shut);
  return {
    url: `http://${host}:${port}`, port, requests, track,
    hits: (needle) => requests.filter((r) => r.includes(needle)).length,
    close: () => new Promise((r) => { timers.forEach(clearTimeout); server.close(() => r()); for (const s of sockets) s.destroy(); }),
  };
}

// Hub + site + a client key + a worker. Everything is stopped in t.after(), then leftovers are checked.
export async function stack(t, { hubEnv = {}, slots = 1, worker = true, workerEnv = {}, allow = '127.0.0.1' } = {}) {
  const site = await startSite();
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: allow, ...hubEnv } });
  const key = mkKey(hub, 'client', 'a');
  const wkey = mkKey(hub, 'worker', 'w1');
  const s = { site, hub, wkey, workers: [], u: (p) => uniq(site.url + p) };
  s.dead = () => deadOf('hub', hub.child) ?? s.workers.map((w) => w.dead()).find(Boolean) ?? null;
  s.api = api(hub.url, key, s.dead);
  s.startWorker = (o = {}) => { const w = startWorker({ hubUrl: hub.url, key: wkey, slots, allow, env: workerEnv, ...o }); s.workers.push(w); return w; };
  if (worker) s.worker = s.startWorker();
  t.after(async () => {
    for (const w of s.workers) await w.stop();
    await hub.stop();
    await site.close();
    for (const w of s.workers) {
      const left = [...w.tree(), ...w.xvfb()];
      for (const p of left) try { process.kill(p.pid, 'SIGKILL'); } catch {}
      if (left.length) throw new Error('leftover processes after worker stop: ' + left.map((p) => p.pid + ' ' + p.cmd.slice(0, 80)).join('; '));
    }
    cleanup();
  });
  return s;
}
