// QA slice 00: black-box, real hub/key-cli processes from dist/. Build root: env SH_ROOT (default cwd).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = resolve(process.env.SH_ROOT || process.cwd());
const HUB = join(ROOT, 'dist/src/hub/main.js');
const KEY = join(ROOT, 'dist/src/hub/key-cli.js');
const dirs = [];
const procs = [];
const tmp = () => dirs[dirs.push(mkdtempSync(join(tmpdir(), 'qa00-'))) - 1];
const envFor = (dataDir, extra = {}) => {
  const e = { ...process.env, DATA_DIR: dataDir, PORT: '0', ...extra };
  if (!('BIND' in extra)) delete e.BIND;
  return e;
};

async function hub(dataDir, extra = {}, cwd = tmp()) {
  const child = spawn('node', [HUB], { env: envFor(dataDir, extra), cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(child);
  let out = '';
  const url = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no start: ' + out)), 20000);
    const on = (d) => {
      out += d;
      const m = out.match(/listening on (http:\/\/\S+)/);
      if (m) { clearTimeout(t); res(m[1]); }
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', () => rej(new Error('exited: ' + out)));
  });
  child.removeAllListeners('exit');
  const stop = () => new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res(child.exitCode);
    child.once('exit', (c) => res(c));
    child.kill('SIGTERM');
  });
  return { url, pid: child.pid, stop, out: () => out, child };
}
const key = (dataDir, ...args) => {
  const r = spawnSync('node', [KEY, ...args], { env: envFor(dataDir), encoding: 'utf8', cwd: tmp() });
  return { ...r, key: r.stdout?.match(/shk_\S+/)?.[0] };
};
const get = (h, p, auth) => fetch(h.url + p, { headers: auth === undefined ? {} : { Authorization: auth } });
const listening = (pid) => spawnSync('ss', ['-ltnpH'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`pid=${pid},`)).map((l) => l.trim().split(/\s+/)[3]);

after(() => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

test('AC-00.1 strict tsconfig, TS major <= 6, build output exists', () => {
  const ts = readFileSync(join(ROOT, 'tsconfig.json'), 'utf8');
  assert.match(ts, /"strict"\s*:\s*true/);
  const v = JSON.parse(readFileSync(join(ROOT, 'node_modules/typescript/package.json'), 'utf8')).version;
  assert.ok(Number(v.split('.')[0]) <= 6, v);
  assert.ok(existsSync(HUB));
});

test('AC-00.2 health body and open access', async () => {
  const h = await hub(tmp());
  const r = await get(h, '/v1/health');
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.ok, true);
  assert.equal(typeof b.version, 'string');
  assert.equal(typeof b.uptime_s, 'number');
  assert.match(h.out(), /listening on http:\/\/127\.0\.0\.1:\d+/);
  await h.stop();
});

test('AC-00.3 loopback only by default, BIND respected, DATA_DIR respected, no stray ./data', async () => {
  const d = tmp();
  const cwd = tmp();
  const h = await hub(d, {}, cwd);
  const a = listening(h.pid);
  assert.ok(a.length >= 1, 'ss saw no listener');
  for (const x of a) assert.match(x, /^127\.0\.0\.1:\d+$/, x);
  assert.ok(existsSync(join(d, 'hub.db')));
  assert.ok(!existsSync(join(cwd, 'data')), 'wrote ./data although DATA_DIR set');
  await h.stop();

  const all = await hub(tmp(), { BIND: '0.0.0.0' });
  const b = listening(all.pid);
  assert.ok(b.some((x) => /^0\.0\.0\.0:\d+$/.test(x)), b.join());
  await all.stop();

  const lo = await hub(tmp(), { BIND: '127.0.0.1' });
  for (const x of listening(lo.pid)) assert.match(x, /^127\.0\.0\.1:/);
  await lo.stop();
});

test('AC-00.3 default DATA_DIR is ./data relative to cwd', async () => {
  const cwd = tmp();
  const e = envFor('', {});
  delete e.DATA_DIR;
  const child = spawn('node', [HUB], { env: e, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(child);
  let out = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(out)), 20000);
    const on = (x) => { out += x; if (/listening on/.test(out)) { clearTimeout(t); res(); } };
    child.stdout.on('data', on); child.stderr.on('data', on);
  });
  assert.ok(existsSync(join(cwd, 'data/hub.db')));
  await new Promise((res) => { child.once('exit', res); child.kill('SIGTERM'); });
});

test('AC-00.4 key printed once, never stored, list hides keys, revoke -> 401', async () => {
  const d = tmp();
  const h = await hub(d);
  const made = key(d, 'client', 'ducky');
  assert.equal(made.status, 0, made.stderr);
  const k = made.key;
  assert.ok(k && k.length > 20);
  assert.equal((await get(h, '/v1/whoami', `Bearer ${k}`)).status, 200);
  // hub is live: WAL file may hold data too; scan every file under DATA_DIR
  for (const f of readdirSync(d)) assert.ok(!readFileSync(join(d, f)).includes(k), f);
  const list = key(d, 'list');
  assert.equal(list.status, 0);
  assert.match(list.stdout, /ducky/);
  assert.ok(!list.stdout.includes(k) && !list.stderr.includes(k));
  assert.equal(key(d, 'revoke', 'ducky').status, 0);
  assert.equal((await get(h, '/v1/whoami', `Bearer ${k}`)).status, 401);
  await h.stop();
  // still absent after checkpoint on clean shutdown
  for (const f of readdirSync(d)) assert.ok(!readFileSync(join(d, f)).includes(k), f);
});

test('AC-00.4 key CLI bad input exits non-zero and does not create junk', () => {
  const d = tmp();
  assert.notEqual(key(d).status, 0);
  assert.notEqual(key(d, 'client').status, 0);
  assert.notEqual(key(d, 'client', 'x', '--priority-cap', 'abc').status, 0);
  assert.notEqual(key(d, 'client', 'x', '--priority-cap').status, 0);
  assert.notEqual(key(d, 'revoke', 'ghost').status, 0);
  assert.notEqual(key(d, 'frobnicate').status, 0);
  assert.equal(key(d, 'client', 'dup').status, 0);
  assert.notEqual(key(d, 'client', 'dup').status, 0);
  assert.equal(key(d, 'client', 'capped', '--priority-cap', '9').status, 0);
  assert.match(key(d, 'list').stdout, /capped\s+priority_cap=9/);
  // two keys for different names are distinct
  const a = key(d, 'client', 'a').key, b = key(d, 'client', 'b').key;
  assert.notEqual(a, b);
});

test('AC-00.5 whoami auth matrix', async () => {
  const d = tmp();
  const h = await hub(d);
  const k = key(d, 'client', 'ducky').key;
  assert.equal((await get(h, '/v1/whoami')).status, 401);
  assert.equal((await get(h, '/v1/whoami', 'Bearer shk_nope')).status, 401);
  assert.equal((await get(h, '/v1/whoami', 'Bearer ')).status, 401);
  assert.equal((await get(h, '/v1/whoami', k)).status, 401); // no Bearer prefix
  assert.equal((await get(h, '/v1/whoami', `Basic ${k}`)).status, 401);
  assert.equal((await get(h, '/v1/whoami', `Bearer ${k}x`)).status, 401);
  assert.equal((await get(h, '/v1/whoami', `Bearer ${k.slice(0, -1)}`)).status, 401);
  const ok = await get(h, '/v1/whoami', `Bearer ${k}`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { client: 'ducky' });
  // key is the identity: query/body names are ignored
  const o2 = await fetch(h.url + '/v1/whoami?client=evil', { headers: { Authorization: `Bearer ${k}`, 'X-Client': 'evil' } });
  assert.deepEqual(await o2.json(), { client: 'ducky' });
  // health stays open even with a bad key
  assert.equal((await get(h, '/v1/health', 'Bearer bad')).status, 200);
  await h.stop();
});

test('AC-00.6 WAL; clients survive restart', async () => {
  const d = tmp();
  const h1 = await hub(d);
  const k = key(d, 'client', 'persist').key;
  assert.equal((await get(h1, '/v1/whoami', `Bearer ${k}`)).status, 200);
  // WAL while the hub is live
  const live = new DatabaseSync(join(d, 'hub.db'), { readOnly: true });
  assert.equal(live.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  live.close();
  await h1.stop();
  const db = new DatabaseSync(join(d, 'hub.db'));
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('SELECT count(*) c FROM clients').get().c, 1);
  db.close();
  const h2 = await hub(d);
  assert.deepEqual(await (await get(h2, '/v1/whoami', `Bearer ${k}`)).json(), { client: 'persist' });
  await h2.stop();
});

test('AC-00.6 SIGKILL then restart keeps clients', async () => {
  const d = tmp();
  const h1 = await hub(d);
  const k = key(d, 'client', 'tough').key;
  h1.child.kill('SIGKILL');
  await new Promise((r) => h1.child.once('exit', r));
  const h2 = await hub(d);
  assert.equal((await get(h2, '/v1/whoami', `Bearer ${k}`)).status, 200);
  await h2.stop();
});

test('AC-00.9 swagger UI + OpenAPI JSON list both routes', async () => {
  const h = await hub(tmp());
  const ui = await get(h, '/docs');
  assert.equal(ui.status, 200);
  assert.match(await ui.text(), /swagger/i);
  const spec = await (await get(h, '/docs-json')).json();
  assert.ok(spec.paths['/v1/health']?.get);
  assert.ok(spec.paths['/v1/whoami']?.get);
  await h.stop();
});

test('AC-00.7 concurrent hubs on port 0 do not clash (even with 3060 busy elsewhere)', async () => {
  const [a, b] = await Promise.all([hub(tmp()), hub(tmp())]);
  assert.notEqual(new URL(a.url).port, new URL(b.url).port);
  assert.notEqual(new URL(a.url).port, '3060');
  await Promise.all([a.stop(), b.stop()]);
});

test('AC-00.8 plumbing: npm test script covers dist tests and test/qa mjs', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /npm run test:main/);
  assert.match(pkg.scripts["test:main"], /test\/qa\/\*\*\/\*\.test\.mjs/);
  assert.match(pkg.scripts["test:main"], /dist\/test\/\*\*\/\*\.test\.js/);
  assert.equal(pkg.scripts.gate, 'bash scripts/gate.sh');
  for (const s of ['build', 'hub', 'worker', 'key']) assert.ok(pkg.scripts[s], s);
});

test('worker without HUB_URL exits non-zero and says so', () => {
  const env = { ...process.env };
  delete env.HUB_URL;
  delete env.WORKER_KEY;
  const r = spawnSync('node', [join(ROOT, 'dist/src/worker/main.js')], { encoding: 'utf8', env });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /HUB_URL is required/);
});
