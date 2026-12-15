import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TABLES } from '../src/hub/bq/schema.js';
import { setup, type Ctx } from './helpers/api.js';
import { outbox, startFakeBq, until, type FakeBq } from './helpers/bq.js';
import { addWorker, fleetWhen, startEcho } from './helpers/fleet.js';
import { key, rmDir, startHub, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { claimStub, passExam } from './helpers/exam.js';
import { alive } from './helpers/procs.js';
import { startSite, type Site } from './fixtures/site.js';

// Slice 08: the BigQuery logger against a fake BigQuery (test/helpers/bq.ts). Never Google: BQ_API and BQ_TOKEN_URL point at the fake.
const FLUSH_MS = 300;
const ROOT = join(import.meta.dirname, '../..');
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const closers: (() => Promise<void>)[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const uniq = (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`;

after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGKILL')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

const fake = async () => {
  const f = await startFakeBq(dir());
  closers.push(f.close);
  return f;
};
const site = async (): Promise<Site> => {
  const s = await startSite();
  closers.push(s.close);
  return s;
};
// The env that points a hub at the fake; `extra` overrides.
const bqEnv = (f: FakeBq, extra: Record<string, string> = {}): Record<string, string> => ({
  SSRF_ALLOW_HOSTS: '127.0.0.1,localhost', CLAIM_HOLD_MS: '200',
  BQ_PROJECT: 'p', BQ_DATASET: 'd', BQ_LOCATION: 'EU', BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, GOOGLE_APPLICATION_CREDENTIALS: f.saFile,
  BQ_FLUSH_MS: String(FLUSH_MS), BQ_TIMEOUT_MS: '5000', ...extra,
});
async function hub(f: FakeBq, extra: Record<string, string> = {}): Promise<Ctx> {
  const c = await setup(dir(), bqEnv(f, extra));
  hubs.push(c.hub);
  return c;
}
const spec = (url: string, extra: object = {}) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url, ...extra });
// A job finished by a stub worker (no process): claim it, post an ok result.
async function stubJob(c: Ctx, url: string, extra: object = {}) {
  const res = await c.submit(spec(url, extra));
  assert.equal(res.status, 202, await res.clone().text());
  const { id } = (await res.json()) as { id: string };
  const claimed = await c.claim();
  assert.equal(claimed.jobs[0]?.job.id, id);
  assert.equal((await c.result(claimed.jobs[0].attempt_id)).applied, true);
  return c.wait(id);
}
const unsent = (c: Ctx) => outbox(c.hub.dataDir).filter((r) => !r.sent_at && !r.failed);
const settled = (c: Ctx) => until('the hub to mark every row sent', () => unsent(c).length === 0, 700);
const insertAlls = (f: FakeBq) => f.requests.filter((r) => r.path.endsWith('/insertAll'));
// Nothing secret in what the hub logged, stored or sent.
function noSecrets(f: FakeBq, c: Ctx, more: string[] = []) {
  const haystack = [c.hub.out(), JSON.stringify(outbox(c.hub.dataDir)), JSON.stringify(f.inserted)].join('\n');
  for (const s of [...f.state.issued, 'PRIVATE KEY', f.secrets.refresh_token, f.secrets.client_secret, ...more]) assert.ok(!haystack.includes(s), `a secret is in the logs, outbox or exported rows: ${s.slice(0, 12)}`);
}

test('AC-08.1 BigQuery env unset: the outbox stays empty, nothing is requested, scraping works', { timeout: 10_000 }, async () => {
  const f = await fake();
  const s = await site();
  // BQ_API, the token URL and credentials are set, BQ_PROJECT is not; the intervals are short, so anything that would go out goes out
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1', BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, GOOGLE_APPLICATION_CREDENTIALS: f.saFile, BQ_FLUSH_MS: '100', FLEET_EVERY_MS: '100' });
  hubs.push(c.hub);
  const w = await addWorker(c, 'wa', 'http://127.0.0.1:1/');
  workers.push(w);
  c.dead = () => w.exited();
  const job = await (await c.submit(spec(s.url + uniq('/static')))).json();
  const done = await c.wait(job.id);
  assert.equal(done.status, 'done');
  await new Promise((r) => setTimeout(r, 1000)); // ten flushes and ten fleet snapshots, had it been on
  assert.equal(f.requests.length, 0, 'a request reached the fake');
  assert.equal(f.tokenCalls.length, 0);
  assert.deepEqual(outbox(c.hub.dataDir), []);
});

test('AC-08.2 + AC-08.3 attempts, jobs and the tables: 4 jobs (one retried) + a cached ticket → 5 + 5 rows; DAY partitions and clustering; a second boot creates nothing', { timeout: 15_000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f);
  const echo = await startEcho('203.0.113.7');
  closers.push(echo.close);
  const w = await addWorker(c, 'wa', echo.url, { GIT_SHA: 'abc1234' });
  workers.push(w);
  c.dead = () => w.exited();
  await fleetWhen(c, (x) => x.workers.some((k: any) => k.name === 'wa' && k.exits[0]?.public_ip === '203.0.113.7'), 3000, c.dead);

  const secret = { request: { headers: { 'x-secret-header': 'HEADER-VALUE-9' }, cookies: [{ name: 'sess', value: 'COOKIE-VALUE-9' }] } };
  const specs = [
    spec(s.url + uniq('/static'), { tags: { run: 'a', kind: 'first' }, ...secret }),
    spec(s.url + uniq('/static')),
    spec(s.url + uniq(`/flaky?key=k${n}&times=1&status=503`), { retry: { count: 1 } }),
    spec(s.url + uniq('/static')),
  ];
  const ids: string[] = [];
  for (const sp of specs) {
    const res = await c.submit(sp);
    assert.equal(res.status, 202, await res.clone().text());
    ids.push((await res.json()).id);
    assert.equal((await c.wait(ids.at(-1)!)).status, 'done');
  }
  const cached = await (await c.submit(specs[0])).json(); // the first one again: served from the cache
  ids.push(cached.id);
  assert.equal((await c.wait(cached.id)).cached, true);

  await until('5 attempts and 5 jobs at the fake', () => f.inserted.attempts.length >= 5 && f.inserted.jobs.length >= 5, 5000, c.dead);
  assert.equal(f.inserted.attempts.length, 5);
  assert.equal(f.inserted.jobs.length, 5);

  const attempts = f.rows('attempts');
  const first = attempts.find((a) => a.job === ids[0])!;
  assert.deepEqual(
    { ...first, ts: undefined, nav_ms: undefined, total_ms: undefined, queue_ms: undefined, bytes: undefined },
    { ts: undefined, job: ids[0], n: 1, client: 'ducky', lane: 'bulk', site: '127.0.0.1', url: specs[0].url, worker: 'wa', exit: 'direct', exit_ip: '203.0.113.7', engine: 'http', headless: null, outcome: 'ok', http_status: 200, error: null, queue_ms: undefined, nav_ms: undefined, challenge_ms: 0, script_ms: 0, total_ms: undefined, bytes: undefined, worker_sha: 'abc1234', tags: '{"run":"a","kind":"first"}' },
  );
  assert.match(first.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/);
  for (const a of attempts) {
    assert.ok(a.nav_ms >= 1 && a.total_ms >= a.nav_ms && a.queue_ms >= 0 && a.bytes > 0, JSON.stringify(a));
    assert.equal(a.tags, a === first ? '{"run":"a","kind":"first"}' : '{}');
  }
  const flaky = attempts.filter((a) => a.job === ids[2]).sort((a, b) => a.n - b.n);
  assert.deepEqual(flaky.map((a) => [a.n, a.outcome, a.http_status]), [[1, 'http_5xx', 503], [2, 'ok', 200]]);

  const jobs = f.rows('jobs');
  assert.deepEqual(jobs.map((j) => j.ticket).sort(), [...ids].sort());
  const byTicket = new Map(jobs.map((j) => [j.ticket, j]));
  assert.deepEqual([...ids].map((id) => byTicket.get(id)!.attempts), [1, 1, 2, 1, 0]);
  assert.deepEqual([...ids].map((id) => byTicket.get(id)!.cached), [false, false, false, false, true]);
  for (const j of jobs) {
    assert.deepEqual([j.client, j.lane, j.site, j.outcome, j.worker_errors, j.batch], ['ducky', 'bulk', '127.0.0.1', 'ok', 0, null]);
    assert.ok(Number.isInteger(j.ms) && j.ms >= 0, JSON.stringify(j));
  }
  assert.equal(byTicket.get(ids[0])!.tags, '{"run":"a","kind":"first"}');

  // every row went out once, under its outbox id; nothing is left unsent or failed
  await settled(c);
  const box = outbox(c.hub.dataDir);
  assert.equal(box.length, 10);
  assert.ok(box.every((r) => r.sent_at && !r.failed));
  assert.deepEqual([...f.inserted.attempts, ...f.inserted.jobs].map((r) => r.insertId).sort(), box.map((r) => String(r.id)).sort());
  noSecrets(f, c, ['HEADER-VALUE-9', 'COOKIE-VALUE-9']);

  // AC-08.3: the creation requests
  const creates = f.requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/insertAll'));
  const dataset = creates.find((r) => r.path === '/projects/p/datasets')!;
  assert.deepEqual(dataset.body, { datasetReference: { projectId: 'p', datasetId: 'd' }, location: 'EU' });
  const tables = creates.filter((r) => r.path === '/projects/p/datasets/d/tables').map((r) => r.body);
  assert.deepEqual(tables.map((t) => t.tableReference.tableId).sort(), ['attempts', 'fleet', 'jobs']);
  const cluster: Record<string, string[]> = { attempts: ['site', 'worker'], jobs: ['client', 'site'], fleet: ['worker'] };
  for (const t of tables) {
    const name = t.tableReference.tableId as string;
    assert.deepEqual(t.timePartitioning, { type: 'DAY', field: 'ts' }, name);
    assert.deepEqual(t.clustering, { fields: cluster[name] }, name);
    assert.deepEqual(t.schema.fields.map((x: any) => x.name), TABLES[name as keyof typeof TABLES].fields.map((x) => x.name));
    assert.ok(t.schema.fields.some((x: any) => x.name === 'ts' && x.type === 'TIMESTAMP'));
    assert.ok(!t.schema.fields.some((x: any) => /^(headers|cookies|script|extras|html|spec)$/.test(x.name)), `${name} exports a field it must not`);
  }
  // a second boot sends the same requests and creates nothing new
  const sentBefore = f.requests.length;
  await c.hub.stop();
  const again = await startHub(c.hub.dataDir, bqEnv(f));
  hubs.push(again);
  await until('the second boot to ask for the dataset and tables', () => f.requests.length >= sentBefore + 4, 10_000);
  assert.deepEqual([f.state.datasetsCreated, f.state.tablesCreated, f.tableDefs.size], [1, 3, 3]);
});

// The fake fails or hangs every request for a while; rows wait; on recovery each arrives once, under the same insertId.
for (const mode of ['500', 'hang'] as const) {
  test(`AC-08.4 BigQuery ${mode === '500' ? 'answers 500' : 'hangs'} for 3 flushes: rows wait, then each arrives once under the same insertId`, { timeout: mode === '500' ? 12_000 : 15_000 }, async () => {
    const f = await fake();
    const s = await site();
    const c = await hub(f, { BQ_TIMEOUT_MS: '400' });
    await until('the tables', () => f.tableDefs.size === 3, 8000);
    f.set(mode);
    for (let i = 0; i < 3; i++) await stubJob(c, s.url + uniq('/static'));
    await until('3 failed flushes', () => insertAlls(f).length >= 3, 3 * (FLUSH_MS + 400) + 500);
    assert.equal(f.inserted.attempts.length + f.inserted.jobs.length, 0);
    assert.equal(unsent(c).length, 6);
    if (mode === 'hang') {
      assert.ok(f.hung.length >= 3);
      const closed = await until('a hung request closed by the hub', () => f.hung.find((h) => h.closedAfter !== undefined), 1500);
      assert.ok(closed.closedAfter! >= 300 && closed.closedAfter! < 1200, `the hub gave up after ${closed.closedAfter} ms (BQ_TIMEOUT_MS=400)`);
    } else await until('the error in the hub log', () => /bigquery: BigQuery insert: backend down/.test(c.hub.out()), 1000);

    f.set(null);
    await until('every row, within 2 flush intervals of the recovery', () => f.inserted.attempts.length === 3 && f.inserted.jobs.length === 3, 2 * FLUSH_MS + 700);
    const failedIds = new Set(insertAlls(f).flatMap((r) => r.body.rows.map((x: any) => x.insertId)));
    const sentIds = f.insertCalls.flatMap((x) => x.ids);
    assert.equal(new Set(sentIds).size, sentIds.length, 'an id was sent twice');
    assert.deepEqual([...failedIds].sort(), [...sentIds].sort(), 'the retries used other ids');
    await settled(c);
    const calls = f.insertCalls.length;
    await new Promise((r) => setTimeout(r, 2 * FLUSH_MS + 100));
    assert.equal(f.insertCalls.length, calls, 'a sent row was sent again');
    noSecrets(f, c);
  });
}

test('AC-08.5 a row BigQuery rejects is marked failed, the rest of its batch is sent, later flushes go on', { timeout: 10_000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f);
  await until('the tables', () => f.tableDefs.size === 3, 8000);
  f.set('500', /insertAll$/);
  for (let i = 0; i < 3; i++) await stubJob(c, s.url + uniq('/static'));
  await until('a failed flush and 6 unsent rows', () => insertAlls(f).length >= 1 && unsent(c).length === 6, 8000);
  f.state.rejectIndex = 1; // row 2 of the next attempts batch
  f.set(null);
  await until('every row sent or failed, within 1 flush interval', () => unsent(c).length === 0, FLUSH_MS + 700);
  const attempts = outbox(c.hub.dataDir).filter((r) => r.tbl === 'attempts');
  assert.deepEqual(attempts.map((r) => [!!r.sent_at, r.failed]), [[true, 0], [false, 1], [true, 0]]);
  assert.match(attempts[1].error!, /bad row/);
  assert.equal(f.inserted.attempts.length, 2);
  assert.ok(!f.inserted.attempts.some((r) => r.insertId === String(attempts[1].id)));
  assert.equal(f.inserted.jobs.length, 3, 'the other table is untouched');
  await stubJob(c, s.url + uniq('/static')); // later flushes go on, the failed row is not retried
  await until('the next job', () => f.inserted.attempts.length === 3 && f.inserted.jobs.length === 4, FLUSH_MS + 700);
  assert.equal(outbox(c.hub.dataDir).filter((r) => r.failed).length, 1);
});

test('AC-08.6 fleet: each interval, a row per online worker and a hub row', { timeout: 20_000 }, async () => {
  const f = await fake();
  const s = await site();
  const EVERY = 500;
  const c = await hub(f, { FLEET_EVERY_MS: String(EVERY), BQ_FLUSH_MS: '100' });
  const wa = await addWorker(c, 'wa', 'http://127.0.0.1:1/', { SLOTS: '2', GIT_SHA: 'abc1234' });
  const wb = await addWorker(c, 'wb', 'http://127.0.0.1:1/', { SLOTS: '1', GIT_SHA: 'abc1234' });
  workers.push(wa, wb);
  c.dead = () => wa.exited() ?? wb.exited();
  await fleetWhen(c, (x) => x.workers.filter((k: any) => k.online).length === 2, 3000, c.dead);
  // 3 jobs that wait: only a stub (online, no free slot) holds the `gpu` label (slice 06 fails a job no online worker can run at submit); one slow job keeps a slot busy
  const stub = key(c.hub.dataDir, 'worker', 'stub').key!;
  assert.equal((await c.post('/v1/worker/claim', { free: 0, labels: ['http', 'browser', 'gpu'], version: 'test', hold_ms: 0 }, { key: stub })).status, 200);
  for (const priority of ['bulk', 'bulk', 'priority']) assert.equal((await c.submit(spec(s.url + uniq('/static'), { requires: ['gpu'], priority }))).status, 202);
  const slow = await (await c.submit(spec(s.url + uniq('/slow?ms=4000')))).json();
  await fleetWhen(c, (x) => x.workers.some((k: any) => k.in_flight === 1), 3000, c.dead);

  const snapshots = () => {
    const by = new Map<string, any[]>();
    for (const r of f.rows('fleet')) by.set(r.ts, [...(by.get(r.ts) ?? []), r]);
    return [...by.values()].filter((g) => g.length === 4); // wa, wb, the stub, the hub
  };
  const t0 = Date.now();
  const snap = await until('a fleet snapshot with a busy slot', () => snapshots().find((g) => g.some((r) => r.busy === 1)), EVERY + 1000, c.dead).catch(async (e) => {
    throw new Error(`${e.message}\nfleet rows: ${JSON.stringify(f.rows('fleet').slice(-6))}\njob: ${JSON.stringify(await (await c.get(slow.id)).json()).slice(0, 600)}`);
  });
  const hubRow = snap.find((r) => r.kind === 'hub');
  assert.equal(hubRow.worker, null);
  assert.deepEqual([hubRow.queued_exam, hubRow.queued_priority, hubRow.queued_bulk, hubRow.workers_online], [0, 1, 2, 3]);
  assert.ok(Number.isInteger(hubRow.oldest_queued_s) && hubRow.oldest_queued_s >= 0 && hubRow.oldest_queued_s < 10);
  const rows = snap.filter((r) => r.kind === 'worker' && r.worker !== 'stub').sort((a, b) => a.worker.localeCompare(b.worker));
  assert.deepEqual(rows.map((r) => [r.worker, r.slots, r.browsers, r.chromium, r.version, r.sha]), [['wa', 2, 0, 0, VERSION, 'abc1234'], ['wb', 1, 0, 0, VERSION, 'abc1234']]);
  assert.equal(rows[0].busy + rows[1].busy, 1); // the hub's own count of running attempts
  assert.ok(rows.every((r) => r.rss_bytes > 10_000_000), JSON.stringify(rows));
  // the next interval brings the next snapshot
  const next = await until('the next snapshot', () => snapshots().find((g) => g[0].ts > snap[0].ts), EVERY + 1000, c.dead);
  assert.equal(next.length, 4);
  assert.ok(Date.now() - t0 < 2 * EVERY + 2000);
  assert.equal((await c.wait(slow.id, 8000)).status, 'done');
});

test('AC-08.8 a hub killed with unsent rows sends them after the restart, under the same insertIds', { timeout: 10_000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f);
  await until('the tables', () => f.tableDefs.size === 3, 8000);
  f.set('500', /insertAll$/);
  for (let i = 0; i < 3; i++) await stubJob(c, s.url + uniq('/static'));
  const before = await until('6 unsent rows', () => unsent(c).length === 6 && outbox(c.hub.dataDir), 8000);
  process.kill(c.hub.pid, 'SIGKILL');
  await until('the hub to be gone', () => !alive(c.hub.pid), 8000);
  f.set(null);
  const again = await startHub(c.hub.dataDir, bqEnv(f));
  hubs.push(again);
  await until('every row, within 2 flush intervals of the restart', () => f.inserted.attempts.length === 3 && f.inserted.jobs.length === 3, 2 * FLUSH_MS + 700);
  assert.deepEqual([...f.inserted.attempts, ...f.inserted.jobs].map((r) => r.insertId).sort(), before.map((r) => String(r.id)).sort());
  await until('the hub to mark every row sent', () => outbox(c.hub.dataDir).every((r) => r.sent_at), 700);
});

test('AC-08.9 a service-account key: a signed JWT gets a token; no key, token or cookie is logged, stored or exported', { timeout: 8000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f);
  await stubJob(c, s.url + uniq('/static'), { request: { cookies: [{ name: 'sess', value: 'COOKIE-VALUE-7' }] } });
  await until('the rows', () => f.inserted.attempts.length === 1 && f.inserted.jobs.length === 1, 8000);
  assert.deepEqual(f.tokenCalls.map((t) => [t.kind, t.ok, t.iss]), [['sa', true, 'hub@fake.iam.test']]); // the fake checked the RS256 signature
  noSecrets(f, c, ['COOKIE-VALUE-7']);
});

test('AC-08.9 gcloud ADC (authorized_user) at its default path: a refresh token gets a token', { timeout: 8000 }, async () => {
  const f = await fake();
  const s = await site();
  const env = { ...bqEnv(f), HOME: f.home };
  delete (env as Record<string, string | undefined>).GOOGLE_APPLICATION_CREDENTIALS; // the hub reads ~/.config/gcloud/application_default_credentials.json
  const c = await setup(dir(), env);
  hubs.push(c.hub);
  await stubJob(c, s.url + uniq('/static'));
  await until('the rows', () => f.inserted.attempts.length === 1 && f.inserted.jobs.length === 1, 8000);
  assert.deepEqual(f.tokenCalls.map((t) => [t.kind, t.ok]), [['adc', true]]);
  noSecrets(f, c);
});

test('AC-08.9 after a 401 the token is refreshed once and the insert is retried', { timeout: 8000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f);
  await stubJob(c, s.url + uniq('/static'));
  await until('the first rows', () => f.inserted.attempts.length === 1 && f.inserted.jobs.length === 1, 8000);
  assert.equal(f.state.issued.length, 1);
  f.expireTokens(); // Google answers 401 to the cached token (a laptop suspend does this)
  const calls = insertAlls(f).length;
  await stubJob(c, s.url + uniq('/static'));
  await until('the rows after the 401, within 1 flush interval', () => f.inserted.attempts.length === 2 && f.inserted.jobs.length === 2, FLUSH_MS + 700);
  assert.equal(f.state.issued.length, 2, 'one refresh');
  const sent = insertAlls(f).slice(calls);
  assert.equal(sent.length, 3, 'a 401, its retry, and the jobs table');
  assert.deepEqual(sent[0].body.rows.map((r: any) => r.insertId), sent[1].body.rows.map((r: any) => r.insertId));
  await settled(c);
  noSecrets(f, c);
});

test('BigQuery down at boot: the tables are created when it comes back, and the rows follow', { timeout: 10_000 }, async () => {
  const f = await fake();
  const s = await site();
  f.set('500');
  const c = await hub(f);
  await stubJob(c, s.url + uniq('/static'));
  await until('a failed boot request', () => f.requests.length >= 2, 8000);
  assert.equal(f.tableDefs.size, 0);
  f.set(null);
  await until('tables and rows', () => f.tableDefs.size === 3 && f.inserted.attempts.length === 1 && f.inserted.jobs.length === 1, 2 * FLUSH_MS + 700);
});

test('retention: sent outbox rows older than RETENTION_HOURS go, unsent ones stay', { timeout: 12_000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f, { RETENTION_HOURS: '0.0004' }); // 1.44 s
  for (let i = 0; i < 2; i++) await stubJob(c, s.url + uniq('/static'));
  await until('4 rows sent', () => f.inserted.attempts.length === 2 && f.inserted.jobs.length === 2, 8000);
  f.set('500', /insertAll$/);
  await stubJob(c, s.url + uniq('/static'));
  await until('the sent rows to be deleted', () => outbox(c.hub.dataDir).every((r) => !r.sent_at), 6000);
  assert.equal(outbox(c.hub.dataDir).length, 2, 'the unsent rows stay');
  f.set(null);
  await until('the kept rows to arrive', () => f.inserted.attempts.length === 3 && f.inserted.jobs.length === 3, 2 * FLUSH_MS + 700);
});

test('slice 06 exam jobs are logged too: lane and client `exam`, apart from real jobs', { timeout: 15_000 }, async () => {
  const f = await fake();
  const s = await site();
  const c = await hub(f, { EXAM_OFF: '' }); // the exam runs: a stub worker sits it (test/helpers/exam.ts)
  await passExam(c, c.workerKey);
  const sub = await (await c.submit(spec(s.url + uniq('/static')))).json(); // one real job beside it (same version as the exam stub: no new exam)
  const { rest } = await claimStub(c, c.workerKey, 'v1');
  assert.equal(rest[0]?.job.id, sub.id);
  assert.equal((await c.result(rest[0].attempt_id)).applied, true);
  await until('exam and job rows', () => f.rows('jobs').some((j) => j.lane === 'bulk') && f.rows('attempts').some((x) => x.lane === 'bulk') && f.rows('jobs').filter((j) => j.lane === 'exam').length >= 4, 5000);
  const exam = f.rows('attempts').filter((a) => a.lane === 'exam');
  const examJobs = f.rows('jobs').filter((j) => j.lane === 'exam');
  assert.ok(exam.length >= 4 && exam.length === examJobs.length, `${exam.length} exam attempts, ${examJobs.length} exam jobs`);
  for (const r of [...exam, ...examJobs]) assert.deepEqual([r.client, r.worker ?? 'w1', r.outcome], ['exam', 'w1', 'ok']);
  assert.ok(exam.every((a) => a.n === 1 && a.exit === 'direct'));
  const real = f.rows('attempts').filter((a) => a.lane === 'bulk');
  assert.deepEqual(real.map((a) => a.client), ['ducky']);
  // the Grafana queries leave the exam out (lane != 'exam'), except the per-lane queue wait
  const sql = readFileSync(join(ROOT, 'docs/bq-queries.sql'), 'utf8').replace(/--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean);
  assert.deepEqual(sql.map((q) => q.includes("lane != 'exam'")), [true, true, true, false]);
});

test('AC-08.10 docs/bq-queries.sql: the 4 queries use only columns of the schemas', () => {
  const sql = readFileSync(join(ROOT, 'docs/bq-queries.sql'), 'utf8');
  const statements = sql.replace(/--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean);
  assert.equal(statements.length, 4);
  const WORDS = new Set('select from where group by order as and or not is null interval day date count countif safe_divide approx_quantiles offset desc asc timestamp_sub current_timestamp timestamp limit having case when then else end between in'.split(' '));
  const want = [
    ['jobs', 'site', 'outcome'],
    ['attempts', 'worker', 'total_ms'],
    ['attempts', 'exit_ip', 'blocked'],
    ['attempts', 'lane', 'queue_ms'],
  ];
  statements.forEach((st, i) => {
    const tables = [...st.matchAll(/`a-v-dev\.scraperhub\.(\w+)`/g)].map((m) => m[1]);
    assert.deepEqual(tables, [want[i][0]], `query ${i + 1} reads ${tables}`);
    const columns = new Set<string>(TABLES[tables[0] as keyof typeof TABLES].fields.map((f) => f.name));
    const bare = st.replace(/`[^`]*`/g, '').replace(/'[^']*'/g, '');
    const aliases = new Set([...bare.matchAll(/\bAS\s+(\w+)/gi)].map((m) => m[1].toLowerCase()));
    const unknown = [...bare.matchAll(/\b[a-z_][a-z0-9_]*\b/gi)].map((m) => m[0].toLowerCase()).filter((w) => !WORDS.has(w) && !aliases.has(w) && !columns.has(w));
    assert.deepEqual(unknown, [], `query ${i + 1} uses names that are no column of ${tables[0]}`);
    assert.ok(st.includes('ts >='), `query ${i + 1} filters on the partition column`);
    for (const w of want[i].slice(1)) assert.ok(st.includes(w), `query ${i + 1} should use ${w}`);
  });
});

// Needs Arthur's go: this run creates the dataset a-v-dev.scraperhub (EU) with the tables attempts, jobs and fleet, and streams ~40 rows into it.
test('AC-08.11 LIVE: a 20-job run reaches BigQuery within 2 minutes and the 4 queries run', { skip: process.env.LIVE !== '1', timeout: 240_000 }, async () => {
  const { call } = await import('../src/hub/bq/client.js');
  const cfg = { project: 'a-v-dev', dataset: 'scraperhub', location: 'EU', api: 'https://bigquery.googleapis.com/bigquery/v2', tokenUrl: '', flushMs: 5000, timeoutMs: 10_000 };
  const s = await site();
  const startedAt = new Date().toISOString();
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1', BQ_PROJECT: cfg.project, BQ_DATASET: cfg.dataset, BQ_LOCATION: cfg.location, BQ_FLUSH_MS: '5000', GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? '' });
  hubs.push(c.hub);
  const w = await addWorker(c, 'wa', 'http://127.0.0.1:1/', { SLOTS: '4' });
  workers.push(w);
  c.dead = () => w.exited();
  const ids = await Promise.all(Array.from({ length: 20 }, async () => (await (await c.submit(spec(s.url + uniq('/static')))).json()).id));
  for (const id of ids) await c.wait(id, 30_000);
  const query = async (sql: string) => {
    const r = await call(cfg, 'POST', `/projects/${cfg.project}/queries`, { query: sql, useLegacySql: false, location: cfg.location });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    return r.body as { rows?: unknown[]; totalRows?: string };
  };
  await until('20 attempts in BigQuery', async () => Number(((await query(`SELECT COUNT(*) AS c FROM \`a-v-dev.scraperhub.attempts\` WHERE ts >= TIMESTAMP('${startedAt}') AND url LIKE '${s.url}%'`)) as any).rows?.[0]?.f?.[0]?.v) >= 20, 120_000, c.dead);
  const sql = readFileSync(join(ROOT, 'docs/bq-queries.sql'), 'utf8').replace(/--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean);
  for (const q of sql) await query(q);
});
