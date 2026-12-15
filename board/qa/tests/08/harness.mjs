// QA slice 08 harness: real hub (+ worker) processes from dist/, a fake BigQuery + token endpoint, a fixture site.
// No imports from src/ or test/. Build root: env SH_ROOT (default cwd). Not a test file (no .test.mjs suffix).
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const WORKER = join(ROOT, 'dist/src/worker/main.js');
const KEYCLI = join(ROOT, 'dist/src/hub/key-cli.js');

const procs = new Set();
const dirs = [];
const closers = [];
export const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa08-'))) - 1];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const cleanup = () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const c of closers.splice(0)) try { c(); } catch {}
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
};
process.on('exit', cleanup);

const KNOBS = ['BIND', 'SSRF_ALLOW_HOSTS', 'LEASE_MS', 'CLAIM_HOLD_MS', 'PRIORITY_CAP_TOTAL', 'HUB_URL', 'WORKER_KEY', 'WORKER_NAME', 'SLOTS', 'POLL_MS', 'MAX_PARALLEL', 'BENCH_MS', 'ONLINE_MS', 'EXIT_IP_URL', 'EXIT_CHECK_MS', 'EXAM_OFF', 'EXAM_EVERY_MS', 'EXAM_RETRY_MS', 'EXAM_DELAY_MS', 'EXAM_CHALLENGE_MS', 'ENROLL_TOKEN', 'CHROME_PATH', 'WORKER_VERSION', 'RETENTION_HOURS', 'DATA_DIR', 'GIT_SHA', 'GOOGLE_APPLICATION_CREDENTIALS'];
const baseEnv = (extra) => {
  const e = { ...process.env, ...extra };
  for (const k of KNOBS) if (!(k in extra)) delete e[k];
  for (const k of Object.keys(e)) if (/^BQ_|^FLEET_EVERY_MS$/.test(k) && !(k in extra)) delete e[k];
  return e;
};

export const kill = (h) =>
  new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    c.once('exit', () => res());
    c.kill('SIGKILL');
  });
export const term = (h, ms = 8000) =>
  new Promise((res) => {
    const c = h.child;
    if (c.exitCode !== null || c.signalCode !== null) return res();
    const t = setTimeout(() => c.kill('SIGKILL'), ms);
    c.once('exit', () => (clearTimeout(t), res()));
    c.kill('SIGTERM');
  });

export async function startHub({ dataDir = tmp(), env = {} } = {}) {
  const child = spawn('node', [HUB], { env: baseEnv({ DATA_DIR: dataDir, PORT: '0', SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', MAX_PARALLEL: '100000', BENCH_MS: '1', EXAM_OFF: '1', ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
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
  const h = { url, dataDir, child, pid: child.pid, env, out: () => out, name: 'hub' };
  h.stop = () => term(h);
  h.kill = () => kill(h);
  return h;
}

export function mkKey(dataDir, kind, name, extra = []) {
  for (let i = 0; i < 5; i++) {
    const r = spawnSync('node', [KEYCLI, kind, name, ...extra], { env: baseEnv({ DATA_DIR: dataDir }), encoding: 'utf8', timeout: 15000 });
    const k = r.stdout.match(/sh[kw]_\S+/)?.[0];
    if (k) return k;
    if (i === 4) throw new Error('no key: ' + r.stdout + r.stderr);
  }
}

export function startWorker({ hubUrl, key, name = 'w1', slots = 1, env = {} }) {
  const child = spawn('node', [WORKER], {
    env: baseEnv({ HUB_URL: hubUrl, WORKER_KEY: key, WORKER_NAME: name, SLOTS: String(slots), POLL_MS: '100', EXIT_IP_URL: 'http://127.0.0.1:1/', SSRF_ALLOW_HOSTS: '127.0.0.2,127.0.0.3', GIT_SHA: 'qa08sha', ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const w = { child, pid: child.pid, name, out: () => out };
  w.stop = () => term(w);
  w.kill = () => kill(w);
  return w;
}
export const alive = (...hs) => () => { for (const h of hs) if (h.child.exitCode !== null || h.child.signalCode !== null) throw new Error(`process ${h.name} (pid ${h.pid}) died: ${h.out().slice(-400)}`); };

export function api(url, key) {
  const call = async (method, path, body) => {
    const r = await fetch(url + path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const a = {
    call,
    submit: (spec) => call('POST', '/v1/jobs', spec),
    get: (id) => call('GET', `/v1/jobs/${id}`),
    del: (id) => call('DELETE', `/v1/jobs/${id}`),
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
  };
  return a;
}

export async function until(what, fn, ms, alive = () => {}) {
  const end = Date.now() + ms;
  for (;;) {
    alive();
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(25);
  }
}

export const spec = (url, extra = {}) => ({ url, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
let N = 0;
export const uniq = (p) => `${p}${p.includes('?') ? '&' : '?'}n=${++N}-${process.pid}`;

// Read-only view of the hub's SQLite (WAL: safe next to a running hub).
export function db(dataDir) {
  const d = new DatabaseSync(join(dataDir, 'hub.db'), { readOnly: true });
  d.exec('PRAGMA busy_timeout = 3000');
  return d;
}
export const outbox = (dataDir, where = '1=1') => {
  const d = db(dataDir);
  try {
    return d.prepare(`SELECT * FROM outbox WHERE ${where} ORDER BY id`).all();
  } finally {
    d.close();
  }
};

// ---------------------------------------------------------------- fixture site on 127.0.0.2
export async function startSite(host = '127.0.0.2') {
  const hits = new Map();
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const k = u.searchParams.get('key') ?? u.searchParams.get('n') ?? u.pathname;
    hits.set(k, (hits.get(k) ?? 0) + 1);
    if (u.pathname === '/flaky' && hits.get(k) === 1) { res.writeHead(503, { 'content-type': 'text/html' }); return res.end('<h1>unavailable</h1>'); }
    if (u.pathname === '/slow') return setTimeout(() => (res.writeHead(200, { 'content-type': 'text/html' }), res.end('<h1>slow</h1>')), Number(u.searchParams.get('ms') ?? 1000));
    if (u.pathname === '/block') { res.writeHead(403, { 'content-type': 'text/html' }); return res.end('<h1>forbidden</h1>'); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><h1>hello</h1>' + 'x'.repeat(Number(u.searchParams.get('size') ?? 100)) + '</body></html>');
  });
  await new Promise((r) => server.listen(0, host, r));
  const url = `http://${host}:${server.address().port}`;
  closers.push(() => { server.closeAllConnections?.(); server.close(); });
  return { url, hits };
}

// ---------------------------------------------------------------- fake BigQuery + token endpoint
// f.mode: 'ok' | 'err500' | 'hang' | 'reject2' (row index 1 of every insert rejected) | { reject: { idx: msg } } | fn({table, rows}) => one of those
export async function startFake() {
  const dir = tmp();
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const f = { mode: 'ok', requests: [], tokenReqs: [], created: new Set(), tables: {}, inserts: [], stored: [], hung: [], validTokens: new Set(), tokenSeq: 0, jwtOk: [], tokenStatus: 200 };
  f.rows = (tbl) => f.stored.filter((r) => r.table === tbl).map((r) => r.json);
  f.ids = (tbl) => f.stored.filter((r) => r.table === tbl).map((r) => r.insertId);
  f.revoke = () => f.validTokens.clear();
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => res(b)); });
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url, 'http://x');
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/token') {
      f.tokenReqs.push({ body, at: Date.now() });
      if (f.tokenStatus !== 200) return send(f.tokenStatus, { error: 'nope', error_description: 'token refused' });
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const [h, c, s] = p.get('assertion').split('.');
        const ok = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(pub, Buffer.from(s, 'base64url'));
        f.jwtOk.push({ ok, claim: JSON.parse(Buffer.from(c, 'base64url').toString()) });
        if (!ok) return send(400, { error: 'invalid_grant' });
      } else if (p.get('grant_type') === 'refresh_token') {
        if (p.get('refresh_token') !== 'qa-refresh-token' || p.get('client_secret') !== 'qa-client-secret') return send(400, { error: 'invalid_grant' });
      } else return send(400, { error: 'unsupported_grant_type' });
      const t = `qa-access-${++f.tokenSeq}`;
      f.validTokens.add(t);
      return send(200, { access_token: t, expires_in: 3600, token_type: 'Bearer' });
    }
    const auth = req.headers.authorization ?? '';
    let json;
    try { json = body ? JSON.parse(body) : undefined; } catch {}
    f.requests.push({ method: req.method, path: url.pathname, auth, body: json, at: Date.now() });
    if (!f.validTokens.has(auth.replace(/^Bearer /, ''))) return send(401, { error: { code: 401, message: 'Invalid Credentials' } });
    let m;
    if ((m = url.pathname.match(/^\/projects\/([^/]+)\/datasets$/)) && req.method === 'POST') {
      const k = `ds:${json.datasetReference.datasetId}`;
      if (f.created.has(k)) return send(409, { error: { code: 409, message: 'Already Exists' } });
      f.created.add(k);
      f.dataset = json;
      return send(200, json);
    }
    if ((m = url.pathname.match(/^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables$/)) && req.method === 'POST') {
      const k = `t:${m[2]}.${json.tableReference.tableId}`;
      if (f.created.has(k)) return send(409, { error: { code: 409, message: 'Already Exists' } });
      f.created.add(k);
      f.tables[json.tableReference.tableId] = json;
      return send(200, json);
    }
    if ((m = url.pathname.match(/^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)\/insertAll$/)) && req.method === 'POST') {
      const table = m[3];
      const rows = json.rows ?? [];
      const mode = typeof f.mode === 'function' ? f.mode({ table, rows }) : f.mode;
      f.inserts.push({ table, rows, at: Date.now(), mode: typeof mode === 'string' ? mode : 'custom', skipInvalidRows: json.skipInvalidRows });
      if (mode === 'hang') {
        const h = { path: url.pathname, at: Date.now(), closedAt: null };
        f.hung.push(h);
        res.on('close', () => (h.closedAt = Date.now()));
        return;
      }
      if (mode === 'err500') return send(500, { error: { code: 500, message: 'backend error' } });
      let rejected = new Map();
      if (mode === 'reject2') rejected.set(1, 'invalid: field x');
      if (mode && typeof mode === 'object') rejected = new Map(Object.entries(mode.reject).map(([k, v]) => [Number(k), v]));
      const insertErrors = [];
      rows.forEach((r, i) => {
        if (rejected.has(i)) insertErrors.push({ index: i, errors: [{ reason: 'invalid', message: rejected.get(i) }] });
        else f.stored.push({ table, insertId: r.insertId, json: r.json, at: Date.now() });
      });
      return send(200, insertErrors.length ? { kind: 'bigquery#tableDataInsertAllResponse', insertErrors } : { kind: 'bigquery#tableDataInsertAllResponse' });
    }
    send(404, { error: { message: 'not found ' + url.pathname } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  f.api = base;
  f.tokenUrl = `${base}/token`;
  f.saKeyFile = join(dir, 'sa.json');
  writeFileSync(f.saKeyFile, JSON.stringify({ type: 'service_account', client_email: 'qa@example.iam.gserviceaccount.com', private_key: priv, token_uri: `${base}/token` }));
  f.adcFile = join(dir, 'adc.json');
  writeFileSync(f.adcFile, JSON.stringify({ type: 'authorized_user', client_id: 'qa-client-id', client_secret: 'qa-client-secret', refresh_token: 'qa-refresh-token' }));
  f.privateKey = priv;
  f.dir = dir;
  f.close = () => new Promise((r) => (server.closeAllConnections?.(), server.close(r)));
  closers.push(() => { server.closeAllConnections?.(); server.close(); });
  f.env = (extra = {}) => ({ BQ_PROJECT: 'qa-proj', BQ_DATASET: 'qads', BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, GOOGLE_APPLICATION_CREDENTIALS: f.saKeyFile, BQ_FLUSH_MS: '200', FLEET_EVERY_MS: '60000', ...extra });
  return f;
}

// hub + keys + real http workers, all pointed at the fake
export async function stack({ fake, env = {}, workers = 1, slots = 2, workerEnv = {}, dataDir } = {}) {
  const hub = await startHub({ dataDir, env: fake ? fake.env(env) : env });
  const ckey = mkKey(hub.dataDir, 'client', 'qa');
  const ws = [];
  let wkey;
  for (let i = 0; i < workers; i++) ws.push(startWorker({ hubUrl: hub.url, key: (wkey = mkKey(hub.dataDir, 'worker', `w${i + 1}`)), name: `w${i + 1}`, slots, env: workerEnv }));
  const c = api(hub.url, ckey);
  const dead = alive(hub, ...ws);
  return { hub, ckey, wkey, workers: ws, c, dead, stop: async () => { for (const w of ws) await w.stop(); await hub.stop(); } };
}
