import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setup, sleep, type Ctx } from './helpers/api.js';
import { claimStub, passExam, sitExam, workerOf } from './helpers/exam.js';
import { fleetOf, fleetWhen } from './helpers/fleet.js';
import { key, rmDir, startHub, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { startSite, type Site } from './fixtures/site.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const closers: (() => Promise<void>)[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const uniq = (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`;
const HOSTS = '127.0.0.1,127.0.0.2,127.0.0.3';

after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGTERM')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

// A hub with the exam on (the helpers turn it off by default, for the tests of earlier slices).
async function hub(env: Record<string, string> = {}): Promise<Ctx> {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: HOSTS, EXAM_OFF: '', CLAIM_HOLD_MS: '500', ...env });
  hubs.push(c.hub);
  return c;
}
// A real worker without a browser (CHROME_PATH points nowhere): its exam can earn `http` only, and fails the browser tests at once.
async function httpWorker(c: Ctx, name: string, env: Record<string, string> = {}) {
  const w = await startWorker(c.hub.url, name === 'w1' ? c.workerKey : key(c.hub.dataDir, 'worker', name).key!, { WORKER_NAME: name, CHROME_PATH: '/nonexistent', SSRF_ALLOW_HOSTS: HOSTS, ...env });
  workers.push(w);
  c.dead = () => w.exited();
  return w;
}
const site = async (): Promise<Site> => {
  const s = await startSite();
  closers.push(s.close);
  return s;
};
const wk = (f: any, name: string) => f.workers.find((w: any) => w.name === name);
const graded = (c: Ctx, name: string, ms: number) => fleetWhen(c, (f) => wk(f, name)?.exam_at && !wk(f, name).examining, ms, c.dead);
const job = (extra: object) => ({ retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
const submit = async (c: Ctx, spec: object) => {
  const res = await c.submit(job(spec));
  assert.equal(res.status, 202, await res.clone().text());
  return res.json() as Promise<{ id: string; status: string; error?: { class: string; message: string } }>;
};
const newStub = (c: Ctx, name: string) => key(c.hub.dataDir, 'worker', name).key!;
const sql = (c: Ctx, q: string) => {
  const db = new DatabaseSync(join(c.hub.dataDir, 'hub.db'), { readOnly: true });
  try {
    return db.prepare(q).all() as any[];
  } finally {
    db.close();
  }
};
const ALL = ['browser', 'headful', 'http'];

test('AC-06.1 a fresh worker gets only exam jobs until graded; an http-only worker is graded within 5 s and the fleet shows its labels and exam time', { timeout: 20_000 }, async () => {
  // by hand: a normal job is waiting, the first claim still gets only the exam
  const c = await hub();
  const s = await site();
  const queued = await submit(c, { url: s.url + uniq('/static'), engine: 'http' });
  const k = newStub(c, 'stub');
  const first = await claimStub(c, k);
  assert.equal(first.exam.length, 8, 'the whole exam goes out in one claim, beyond the 1 free slot');
  assert.deepEqual(first.rest, [], 'nothing but exam jobs before the exam is graded');
  assert.ok(first.exam.every((j) => j.exam_origin === new URL(j.job.spec.url).origin && j.job.spec.max_age_s === 0 && j.job.spec.retry.count === 0));
  assert.deepEqual((await claimStub(c, k)).exam.length + (await claimStub(c, k)).rest.length, 0, 'asking again hands out nothing while the exam runs');
  let w = await workerOf(c, 'stub');
  assert.deepEqual([w.labels, w.exam_at, w.examining], [[], null, true]);
  assert.equal((await (await c.get(queued.id)).json()).status, 'queued');

  await sitExam(c, k, first.exam);
  w = await workerOf(c, 'stub');
  assert.deepEqual(w.labels, ALL);
  assert.match(w.exam_at, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal(w.examining, false);
  const next = await claimStub(c, k);
  assert.equal(next.rest.length, 1);
  assert.equal(next.rest[0].job.id, queued.id, 'graded: normal jobs flow');

  // a real http-only worker: its first claim to its labels in under 5 s
  const c2 = await hub();
  const t0 = Date.now();
  await httpWorker(c2, 'w1');
  const f = await graded(c2, 'w1', 5000);
  assert.deepEqual(wk(f, 'w1').labels, ['http']);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('AC-06.2 every exam has fresh nonces: an old exam\'s answers fail a new one, old pages are gone, exam jobs are never cached', { timeout: 28_000 }, async () => {
  const c = await hub();
  const k = newStub(c, 'stub');
  const one = await claimStub(c, k, 'v1');
  const old = await sitExam(c, k, one.exam);
  const oldUrl = one.exam[0].job.spec.url;
  assert.deepEqual((await workerOf(c, 'stub')).labels, ALL);
  assert.equal((await fetch(oldUrl)).status, 404, 'a finished exam\'s pages are not served');
  assert.equal((await submit(c, { url: oldUrl, engine: 'http' })).status, 'queued', 'a normal job at an exam URL is new work: a cache hit would be done at once');

  // a new version = a new exam; answering it with the first exam's html fails (the nonces differ)
  const two = await claimStub(c, k, 'v2');
  assert.equal(two.exam.length, 8);
  assert.notEqual(two.exam[0].job.spec.url.split('/')[4], oldUrl.split('/')[4], 'a new token per exam');
  await sitExam(c, k, two.exam, old);
  assert.deepEqual((await workerOf(c, 'stub')).labels, [], 'replayed answers earn nothing');

  // never cached: no result row carries an identity, and a normal job at an exam URL is a new job
  assert.deepEqual(sql(c, 'SELECT id FROM results WHERE identity IS NOT NULL'), []);
  const specs = sql(c, "SELECT spec FROM jobs WHERE lane = 'exam'");
  assert.ok(specs.length >= 16 && specs.every((r) => JSON.parse(r.spec).max_age_s === 0));
});

test('AC-06.3 a worker whose browser cannot start earns only http within 10 s; browser jobs never reach it, http jobs do within 5 s', { timeout: 10_000 }, async () => {
  const c = await hub();
  const s = await site();
  const t0 = Date.now();
  await httpWorker(c, 'w1');
  const f = await graded(c, 'w1', 10_000);
  assert.deepEqual(wk(f, 'w1').labels, ['http']);
  assert.ok(Date.now() - t0 < 10_000);
  const t1 = Date.now();
  const http = await submit(c, { url: s.url + uniq('/static'), engine: 'http' });
  assert.equal((await c.wait(http.id, 5000)).status, 'done');
  assert.ok(Date.now() - t1 < 5000);
  for (const spec of [{ engine: 'browser' }, { engine: 'browser', browser: { headless: true } }]) {
    const b = await submit(c, { url: s.url + uniq('/static'), ...spec });
    assert.equal(b.status, 'failed');
    assert.equal(b.error?.class, 'no_capable_worker');
  }
  assert.equal(s.requests.length, 1, 'only the http job reached the site');
});

test('AC-06.5 a browser job with only an http-only worker online fails no_capable_worker at once; with a capable worker online but busy it stays queued', { timeout: 16_000 }, async () => {
  const c = await hub();
  const s = await site();
  await httpWorker(c, 'w1');
  await graded(c, 'w1', 5000);
  const t0 = Date.now();
  const res = await submit(c, { url: s.url + uniq('/static'), engine: 'browser' });
  assert.equal(res.status, 'failed');
  assert.equal(res.error?.class, 'no_capable_worker');
  const got = await (await c.get(res.id)).json();
  assert.equal(got.error.class, 'no_capable_worker');
  assert.ok(Date.now() - t0 < 1000);
  // a batch says the same per ticket
  const batch = await (await c.submit({ jobs: [job({ url: s.url + uniq('/static'), engine: 'browser' }), job({ url: s.url + uniq('/static'), engine: 'http' })] })).json();
  assert.deepEqual(batch.tickets.map((t: any) => [t.status, t.error?.class]), [['failed', 'no_capable_worker'], ['queued', undefined]]);

  // a capable worker (the stub) is online but has not asked for work: the browser job waits for it
  const k = newStub(c, 'stub');
  await passExam(c, k);
  const waiting = await submit(c, { url: s.url + uniq('/static'), engine: 'browser' });
  assert.equal(waiting.status, 'queued');
  const claimed = await claimStub(c, k, 'v1', 1);
  assert.equal(claimed.rest[0]?.job.id, waiting.id, 'and the capable worker takes it');
});

test('AC-06.7 5 network failures in a row across 3 sites make the worker sit the exam again within 5 s; 5 on two sites do not', { timeout: 14_000 }, async () => {
  const c = await hub();
  await httpWorker(c, 'w1');
  const first = wk(await graded(c, 'w1', 5000), 'w1').exam_at;
  const dead = (host: string) => ({ url: `http://${host}:1/${uniq('x')}`, engine: 'http' });
  const run = async (hosts: string[]) => {
    for (const h of hosts) assert.equal((await c.wait((await submit(c, dead(h))).id, 5000)).result.outcome, 'network');
  };
  await run(['127.0.0.1', '127.0.0.2', '127.0.0.1', '127.0.0.2', '127.0.0.1']);
  await sleep(1500);
  assert.equal(wk(await fleetOf(c), 'w1').exam_at, first, 'two sites are one broken site, not a broken network');
  assert.equal(wk(await fleetOf(c), 'w1').examining, false);
  // an ok in between starts the count again
  const s = await site();
  assert.equal((await c.wait((await submit(c, { url: s.url + uniq('/static'), engine: 'http' })).id, 5000)).status, 'done');
  await run(['127.0.0.1', '127.0.0.2', '127.0.0.3', '127.0.0.1']);
  await sleep(1000);
  assert.equal(wk(await fleetOf(c), 'w1').exam_at, first, 'four in a row are not enough');
  await run(['127.0.0.2']);
  const t0 = Date.now();
  const f = await fleetWhen(c, (f) => wk(f, 'w1').exam_at !== first, 5000, c.dead);
  assert.deepEqual(wk(f, 'w1').labels, ['http']);
  assert.ok(Date.now() - t0 < 5000);
});

test('AC-06.8 a version-triggered re-exam keeps routing on the old labels until graded; a failed static exam leaves no labels and only exam jobs', { timeout: 60_000 }, async () => {
  const c = await hub({ EXAM_RETRY_MS: '700' });
  const s = await site();
  const k = newStub(c, 'stub');
  await passExam(c, k, 'v1');
  const queued = await submit(c, { url: s.url + uniq('/static'), engine: 'http' });
  const t0 = Date.now();
  const next = await claimStub(c, k, 'v2'); // a new version: the exam is owed
  assert.equal(next.exam.length, 8);
  assert.equal(next.rest[0]?.job.id, queued.id, 'a normal job in the same claim: the old labels still count');
  assert.deepEqual((await workerOf(c, 'stub')).labels, ALL);
  assert.equal((await workerOf(c, 'stub')).examining, true);
  await sitExam(c, k, next.exam);
  assert.equal((await workerOf(c, 'stub')).examining, false);
  assert.ok(Date.now() - t0 < 15_000);

  // a worker that fails `static` has no labels and gets exam jobs only (it sits the exam again)
  const bad = newStub(c, 'bad');
  const one = await claimStub(c, bad);
  await sitExam(c, bad, one.exam, new Map([['static', '<p>nothing</p>']]));
  const w = await workerOf(c, 'bad');
  assert.deepEqual([w.labels, w.examining], [[], false]);
  await submit(c, { url: s.url + uniq('/static'), engine: 'http' }); // waiting: `bad` must not get it
  let claim = await claimStub(c, bad);
  for (const end = Date.now() + 5000; !claim.exam.length && Date.now() < end; claim = await claimStub(c, bad)) await sleep(100);
  assert.equal(claim.exam.length, 8, 'a new exam within EXAM_RETRY_MS');
  assert.deepEqual(claim.rest, [], 'and nothing else');

  // a periodic re-exam on a real worker: labels stay put while it runs
  const c2 = await hub({ EXAM_EVERY_MS: '2500' });
  await httpWorker(c2, 'w1');
  const seen: string[] = [];
  let last = wk(await graded(c2, 'w1', 5000), 'w1').exam_at;
  const end = Date.now() + 9000;
  let regraded = 0;
  while (regraded < 2 && Date.now() < end) {
    const w1 = wk(await fleetOf(c2), 'w1');
    seen.push(JSON.stringify(w1.labels));
    if (w1.exam_at !== last) (last = w1.exam_at, regraded++);
    const gone = c2.dead?.();
    if (gone) throw new Error(gone);
    await sleep(50);
  }
  assert.equal(regraded, 2, 'graded again, twice, each within the time');
  assert.ok(seen.every((l) => l === '["http"]'), [...new Set(seen)].join(' '));
});

test('a browser_launch worker_error takes the browser labels away at once and sends the worker to the exam; the job is requeued for free', { timeout: 28_000 }, async () => {
  const c = await hub({ EXAM_RETRY_MS: '60000' });
  const s = await site();
  const k = newStub(c, 'stub');
  await passExam(c, k);
  const { id } = await submit(c, { url: s.url + uniq('/static'), engine: 'browser' });
  const got = (await claimStub(c, k)).rest[0];
  assert.equal(got.job.id, id);
  const t0 = Date.now();
  await c.post('/v1/worker/result', { attempt_id: got.attempt_id, outcome: 'worker_error', error: 'browser_launch: cannot launch the browser', scraped_at: new Date().toISOString() }, { key: k });
  const w = await workerOf(c, 'stub');
  assert.deepEqual(w.labels, ['http']);
  assert.equal(w.examining, true);
  assert.ok(Date.now() - t0 < 1000);
  const job1 = await (await c.get(id)).json();
  assert.equal(job1.status, 'queued', 'free re-run');
  await sitExam(c, k, (await claimStub(c, k)).exam);
  assert.deepEqual((await workerOf(c, 'stub')).labels, ALL, 'its browser works again: the re-exam gives the labels back');
});

test('AC-06.9 enrollment: the right token gets a key, a wrong one 401, no token 404; re-enrolling replaces the key; a worker enrolls itself once and keeps its key', { timeout: 15_000 }, async () => {
  const none = await hub();
  const post = (c: Ctx, token: string | undefined, body: unknown = { name: 'box' }) =>
    fetch(c.hub.url + '/v1/worker/enroll', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post(none, 'anything')).status, 404);
  assert.equal((await post(none, undefined)).status, 404);

  const c = await hub({ ENROLL_TOKEN: 'sesame' });
  assert.equal((await post(c, 'wrong')).status, 401);
  assert.equal((await post(c, undefined)).status, 401);
  assert.equal((await post(c, 'sesame', { name: 'bad name!' })).status, 400);
  const a = await (await post(c, 'sesame')).json();
  assert.match(a.key, /^shw_/);
  assert.equal(a.name, 'box');
  const claimWith = (k: string) => c.post('/v1/worker/claim', { free: 0, labels: [], version: 'v', hold_ms: 0 }, { key: k });
  assert.equal((await claimWith(a.key)).status, 200);
  const b = await (await post(c, 'sesame')).json();
  assert.notEqual(b.key, a.key);
  assert.equal((await claimWith(a.key)).status, 401, 'the old key is dead');
  assert.equal((await claimWith(b.key)).status, 200);
  assert.equal(sql(c, "SELECT name FROM workers WHERE name = 'box'").length, 1);
  assert.ok(sql(c, 'SELECT key_hash FROM workers').every((r) => /^[0-9a-f]{64}$/.test(r.key_hash)), 'only hashes are stored');

  // a worker process enrolls itself, saves the key in its DATA_DIR, and uses it again after a restart
  const data = dir();
  const env = { WORKER_NAME: 'self', CHROME_PATH: '/nonexistent', SSRF_ALLOW_HOSTS: HOSTS, ENROLL_TOKEN: 'sesame', DATA_DIR: data };
  let w = await startWorker(c.hub.url, '', env);
  workers.push(w);
  c.dead = () => w.exited();
  await graded(c, 'self', 5000);
  const saved = readFileSync(join(data, 'worker-key'), 'utf8').trim();
  assert.match(saved, /^shw_/);
  await w.kill('SIGTERM');
  const t0 = Date.now();
  w = await startWorker(c.hub.url, '', env);
  workers.push(w);
  c.dead = () => w.exited();
  await fleetWhen(c, (f) => wk(f, 'self')?.online && Date.parse(wk(f, 'self').last_seen) > t0, 5000, c.dead);
  assert.equal(readFileSync(join(data, 'worker-key'), 'utf8').trim(), saved, 'the same key');
  assert.equal((await claimWith(saved)).status, 200, 'the hub still knows it: it did not enroll again');
});

test('AC-06.10 the worker refuses a normal job at the hub\'s exam URL; exam jobs to it work', { timeout: 10_000 }, async () => {
  const c = await hub();
  await httpWorker(c, 'w1', { SSRF_ALLOW_HOSTS: '' }); // no allowed hosts at all: only the exam may reach 127.0.0.1
  const f = await graded(c, 'w1', 5000);
  assert.deepEqual(wk(f, 'w1').labels, ['http'], 'the exam page was fetched');
  const t0 = Date.now();
  const res = await submit(c, { url: `${c.hub.url}/exam/practice/static`, engine: 'http' });
  const done = await c.wait(res.id, 5000);
  assert.equal(done.result.outcome, 'refused');
  assert.ok(Date.now() - t0 < 5000);
});
