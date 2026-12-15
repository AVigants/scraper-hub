// QA slice 09 harness: real hub (+ worker) processes from dist/, own fixture site, a raw MCP-over-HTTP client.
// No imports from src/ or test/. Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');
export const STDIO = join(ROOT, 'dist/src/mcp/stdio.js');

const procs = new Set();
const dirs = [];
const closers = [];
export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa09-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const onClose = (fn) => closers.push(fn);
export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) try { p.kill('SIGKILL'); } catch {}
  for (const c of closers.splice(0)) try { c(); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

const KNOBS = ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'PRIORITY_CAP_TOTAL', 'HUB_URL', 'CLIENT_KEY', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS', 'MAX_PARALLEL', 'BENCH_MS', 'ONLINE_MS', 'EXIT_IP_URL', 'EXIT_CHECK_MS', 'EXAM_OFF', 'ENROLL_TOKEN', 'CHROME_PATH', 'WORKER_VERSION', 'RETENTION_HOURS', 'DATA_DIR', 'MCP_MAX_HTML_BYTES', 'PORT'];
const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of KNOBS) if (!(k in extra)) delete e[k];
  return e;
};
export const envFor = baseEnv;

const exited = (c) => new Promise((res) => (c.exitCode !== null || c.signalCode !== null ? res() : c.once('exit', () => res())));
export const kill = async (h) => { if (h.child.exitCode === null && h.child.signalCode === null) h.child.kill('SIGKILL'); await exited(h.child); };
export const term = async (h, ms = 10000) => {
  const c = h.child;
  if (c.exitCode !== null || c.signalCode !== null) return;
  const t = setTimeout(() => c.kill('SIGKILL'), ms);
  c.kill('SIGTERM');
  await exited(c);
  clearTimeout(t);
};
export const dead = (...hs) => () => { for (const h of hs) if (h.child.exitCode !== null || h.child.signalCode !== null) throw new Error(`${h.name ?? 'hub'} (pid ${h.pid}) died: ${h.out().slice(-300)}`); };

export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', MAX_PARALLEL: '100000', BENCH_MS: '1', EXAM_OFF: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(child);
  let out = '';
  const url = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('hub did not start in 10 s: ' + out)), 10000);
    const on = (d) => { out += d; const m = out.match(/listening on (http:\/\/\S+)/); if (m) { clearTimeout(t); res(m[1]); } };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.once('exit', () => (clearTimeout(t), rej(new Error('hub exited: ' + out))));
  });
  const h = { url, dataDir, child, pid: child.pid, out: () => out };
  h.stop = () => kill(h);
  return h;
}

export function mkKey(hub, kind, name, extra = []) {
  const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: hub.dataDir }), encoding: 'utf8', timeout: 15000 });
  const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
  if (!k) throw new Error('no key: ' + r.stdout + r.stderr);
  return k;
}

export function startWorker({ hubUrl, key, name = 'w', slots = 1, env = {} }) {
  const tdir = tmp();
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, WORKER_KEY: key, WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', SSRF_ALLOW_HOSTS: '127.0.0.2,127.0.0.3', TMPDIR: tdir, ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  const w = { child, pid: child.pid, name, tdir, out: () => out };
  w.stop = () => term(w, 20000);
  return w;
}

// ---- plain REST helper
export function rest(url, key) {
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(url + path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  };
  return { call, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}

// ---- raw MCP over Streamable HTTP (stateless hub: every call is its own request)
let rid = 0;
export async function mcpRaw(url, key, method, params, { headers = {}, timeout = 120000 } = {}) {
  const r = await fetch(url + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let msg;
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  try { msg = data.length ? JSON.parse(data[data.length - 1]) : JSON.parse(text); } catch {}
  return { status: r.status, msg, text, headers: r.headers };
}
export function mcp(url, key) {
  const a = {
    raw: (method, params, o) => mcpRaw(url, key, method, params, o),
    init: () => a.raw('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'qa09', version: '1' } }),
    tools: async () => (await a.raw('tools/list', {})).msg?.result?.tools,
    // returns { isError, json, raw } ; json = the first text block parsed
    async call(name, args = {}, o) {
      const r = await a.raw('tools/call', { name, arguments: args }, o);
      if (r.status !== 200 || r.msg?.error || !r.msg?.result) return { protocolError: true, status: r.status, msg: r.msg, text: r.text };
      const res = r.msg.result;
      let json; try { json = JSON.parse(res.content?.[0]?.text); } catch {}
      return { isError: !!res.isError, json, text: res.content?.[0]?.text, res };
    },
  };
  return a;
}

// ---- fixture site on 127.0.0.2 (own implementation)
export async function startSite(host = '127.0.0.2') {
  const requests = [];
  const timers = new Set();
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    requests.push(`${req.method} ${p}${u.search}`);
    const html = (b, s = 200) => res.writeHead(s, { 'content-type': 'text/html; charset=utf-8' }).end(b);
    if (p === '/favicon.ico') return res.writeHead(404).end();
    if (p === '/ok') return html('<html><body><h1>QA09-OK</h1></body></html>');
    if (p === '/js') return html(`<html><body><div id=a></div><script>document.getElementById('a').textContent='JS-'+(20+22)</script></body></html>`);
    if (p === '/slow') { const t = setTimeout(() => (timers.delete(t), html('<html><body>slow</body></html>')), Number(u.searchParams.get('ms') ?? 3000)); timers.add(t); return; }
    if (p === '/big') {
      const n = Number(u.searchParams.get('bytes') ?? 1_048_576);
      const line = '<p>' + 'abcdefghij'.repeat(10) + '</p>\n';
      return html(('<html><body><h1>QA09-BIG</h1>\n' + line.repeat(Math.ceil(n / line.length))).slice(0, n));
    }
    if (p === '/utf') { // multi-byte chars: a cut must not split one
      const n = Number(u.searchParams.get('n') ?? 150000);
      return html('<html><body>' + 'é€'.repeat(n) + '</body></html>');
    }
    html('not found', 404);
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, host, res); });
  const sockets = new Set();
  server.on('connection', (s) => (sockets.add(s), s.once('close', () => sockets.delete(s))));
  const port = server.address().port;
  const site = {
    url: `http://${host}:${port}`, port, requests,
    close: () => new Promise((res) => { for (const t of timers) clearTimeout(t); for (const s of sockets) s.destroy(); server.close(() => res()); }),
  };
  closers.push(() => { for (const t of timers) clearTimeout(t); for (const s of sockets) s.destroy(); server.close(); });
  return site;
}

let n = 0;
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}n=${++n}`;
export const hspec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
export const bspec = (url, extra = {}) => ({ url, engine: 'browser', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, browser: { headless: true }, ...extra });

// hub + client key (+ worker key and worker when asked)
export async function stack({ worker = true, slots = 4, hubEnv = {}, workerEnv = {}, clientArgs = [] } = {}) {
  const hub = await startHub({ env: hubEnv });
  const key = mkKey(hub, 'client', 'qa', clientArgs);
  const out = { hub, key, url: hub.url, rest: rest(hub.url, key), mcp: mcp(hub.url, key), stops: [() => hub.stop()] };
  if (worker) {
    const wk = mkKey(hub, 'worker', 'w1');
    const w = startWorker({ hubUrl: hub.url, key: wk, slots, env: workerEnv });
    out.worker = w; out.workerKey = wk; out.stops.push(() => w.stop());
    out.alive = dead(hub, w);
    const end = Date.now() + 15000;
    for (;;) {
      out.alive();
      const f = (await out.rest.get('/v1/fleet')).json;
      if (f?.workers?.some((x) => x.name === 'w1' && x.online)) break;
      if (Date.now() > end) throw new Error('worker not online in 15 s: ' + w.out());
      await sleep(50);
    }
  } else out.alive = dead(hub);
  out.stop = async () => { for (const s of out.stops.reverse()) await s(); };
  return out;
}
