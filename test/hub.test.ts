import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTRACT_VERSION } from '../src/contract/index.js';
import { config } from '../src/hub/config.js';
import { key, rmDir, startHub, tempDir, type Hub } from './helpers/hub.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
const hub = async (d: string, extra?: Record<string, string>) => hubs[hubs.push(await startHub(d, extra)) - 1];
const get = (h: Hub, path: string, k?: string) => fetch(h.url + path, { headers: k ? { Authorization: `Bearer ${k}` } : {} });

after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  dirs.forEach(rmDir);
});

test('AC-00.1 contract version exported', () => {
  assert.equal(CONTRACT_VERSION, '1.0.0-dev');
});

test('AC-00.2/3 documented defaults come from env only', () => {
  const saved = { ...process.env };
  try {
    delete process.env.PORT;
    delete process.env.BIND;
    delete process.env.DATA_DIR;
    delete process.env.LEASE_MS;
    delete process.env.CLAIM_HOLD_MS;
    delete process.env.PRIORITY_CAP_TOTAL;
    delete process.env.RETENTION_HOURS;
    delete process.env.MAX_PARALLEL;
    delete process.env.BENCH_MS;
    for (const k of ['ONLINE_MS', 'EXAM_OFF', 'EXAM_EVERY_MS', 'EXAM_RETRY_MS', 'EXAM_DELAY_MS', 'EXAM_CHALLENGE_MS', 'ENROLL_TOKEN']) delete process.env[k];
    delete process.env.SSRF_ALLOW_HOSTS;
    for (const k of Object.keys(process.env)) if (/^BQ_|^FLEET_EVERY_MS$/.test(k)) delete process.env[k];
    assert.deepEqual(config(), { port: 3060, bind: '127.0.0.1', dataDir: './data', leaseMs: 60000, claimHoldMs: 25000, priorityCapTotal: 20, retentionHours: 72, maxParallel: 1, benchMs: 3600000, onlineMs: 120000, examOff: false, examEveryMs: 86400000, examRetryMs: 3000, examDelayMs: 1500, examChallengeMs: 4000, enrollToken: '', fleetEveryMs: 60000, bq: undefined, ssrfAllowHosts: [] });
    // slice 08: BigQuery is on only with BQ_PROJECT; each request to it has its own deadline of at most 10 s (AC-08.7)
    process.env.BQ_PROJECT = 'p';
    assert.deepEqual(config().bq, { project: 'p', dataset: 'scraperhub', location: 'EU', api: 'https://bigquery.googleapis.com/bigquery/v2', tokenUrl: '', flushMs: 60000, timeoutMs: 10000 });
    Object.assign(process.env, { PORT: '4001', BIND: '0.0.0.0', DATA_DIR: '/x', LEASE_MS: '2000', CLAIM_HOLD_MS: '3000', PRIORITY_CAP_TOTAL: '7', RETENTION_HOURS: '1.5', MAX_PARALLEL: '5', BENCH_MS: '2500', ONLINE_MS: '9000', EXAM_OFF: '1', EXAM_EVERY_MS: '5000', EXAM_RETRY_MS: '700', EXAM_DELAY_MS: '100', EXAM_CHALLENGE_MS: '900', ENROLL_TOKEN: 'tok', FLEET_EVERY_MS: '3000', SSRF_ALLOW_HOSTS: ' Localhost,127.0.0.1 ' });
    delete process.env.BQ_PROJECT;
    assert.deepEqual(config(), { port: 4001, bind: '0.0.0.0', dataDir: '/x', leaseMs: 2000, claimHoldMs: 3000, priorityCapTotal: 7, retentionHours: 1.5, maxParallel: 5, benchMs: 2500, onlineMs: 9000, examOff: true, examEveryMs: 5000, examRetryMs: 700, examDelayMs: 100, examChallengeMs: 900, enrollToken: 'tok', fleetEveryMs: 3000, bq: undefined, ssrfAllowHosts: ['localhost', '127.0.0.1'] });
  } finally {
    process.env = saved;
  }
});

test('AC-00.2 health is open; AC-00.3 default bind is loopback only, BIND is respected', async () => {
  const h = await hub(dir());
  assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(new URL(h.url).port, '3060');
  const res = await get(h, '/v1/health');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.version, 'string');
  assert.equal(typeof body.uptime_s, 'number');

  const all = await hub(dir(), { BIND: '0.0.0.0' });
  assert.match(all.url, /^http:\/\/0\.0\.0\.0:\d+$/);
  assert.equal(JSON.stringify(await (await get({ ...all, url: all.url.replace('0.0.0.0', '127.0.0.1') }, '/v1/health')).json()).includes('ok'), true);
});

test('AC-00.3 DATA_DIR is respected', async () => {
  const d = dir();
  await hub(d);
  assert.ok(readdirSync(d).includes('hub.db'));
});

test('AC-00.4/5 key CLI, whoami, revoke', async () => {
  const d = dir();
  const h = await hub(d);
  const made = key(d, 'client', 'ducky', '--priority-cap', '7');
  assert.equal(made.status, 0, made.stderr);
  const k = made.key!;
  assert.ok(k);

  assert.equal((await get(h, '/v1/whoami')).status, 401);
  assert.equal((await get(h, '/v1/whoami', 'shk_wrong')).status, 401);
  const ok = await get(h, '/v1/whoami', k);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { client: 'ducky' });

  // the key (and so a leaked copy of the data dir) is never stored
  const files = readdirSync(d).map((f) => readFileSync(join(d, f)));
  assert.ok(files.length >= 1);
  for (const f of files) assert.ok(!f.includes(k));

  const list = key(d, 'list');
  assert.match(list.stdout, /ducky\tpriority_cap=7/);
  assert.ok(!list.stdout.includes(k));
  assert.equal(key(d, 'client', 'ducky').status, 1);

  assert.equal(key(d, 'revoke', 'ducky').status, 0);
  assert.equal((await get(h, '/v1/whoami', k)).status, 401);
  assert.equal(key(d, 'revoke', 'ducky').status, 1);
});

test('AC-00.6 WAL, and clients survive a restart', async () => {
  const d = dir();
  const h1 = await hub(d);
  const k = key(d, 'client', 'persist').key!;
  assert.equal((await get(h1, '/v1/whoami', k)).status, 200);
  await h1.stop();

  const db = new DatabaseSync(join(d, 'hub.db'));
  assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
  db.close();

  const h2 = await hub(d);
  assert.deepEqual(await (await get(h2, '/v1/whoami', k)).json(), { client: 'persist' });
});

test('AC-00.9 Swagger UI and OpenAPI JSON', async () => {
  const h = await hub(dir());
  const ui = await get(h, '/docs');
  assert.equal(ui.status, 200);
  assert.match(await ui.text(), /swagger/i);
  const spec = await (await get(h, '/docs-json')).json();
  assert.ok(spec.paths['/v1/health']);
  assert.ok(spec.paths['/v1/whoami']);
});

test('AC-00.7/8 test plumbing: port 0, temp DATA_DIR, qa folder runs', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /npm run test:main/);
  assert.match(pkg.scripts["test:main"], /test\/qa\/\*\*\/\*\.test\.mjs/);
  assert.match(pkg.scripts["test:main"], /dist\/test\/\*\*\/\*\.test\.js/);
  assert.equal(pkg.scripts.gate, 'bash scripts/gate.sh');
});
