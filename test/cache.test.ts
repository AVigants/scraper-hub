import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { bind, setup, sleep, type Ctx } from './helpers/api.js';
import { key, rmDir, startHub, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { startSite, type Site } from './fixtures/site.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const sites: Site[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const url = (k = ++n) => `http://127.0.0.1/p?n=${k}`;
const job = (extra: object = {}, u = url()): any => ({ url: u, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
// Raw claims and results by hand; a short hold keeps empty claims quick.
const make = async (extra: Record<string, string> = {}): Promise<Ctx> => {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200', ...extra });
  hubs.push(c.hub);
  return c;
};
const sub = async (c: Ctx, spec: object, k?: string) => {
  const r = await c.submit(spec, k);
  assert.equal(r.status, 202, await r.clone().text());
  return r.json();
};
const get = async (c: Ctx, id: string, k?: string) => (await c.get(id, k)).json();
// claim one job and answer it
const answer = async (c: Ctx, extra: object = {}) => {
  const { jobs } = await c.claim(5);
  assert.equal(jobs.length, 1, `claimed ${jobs.length}`);
  await c.result(jobs[0].attempt_id, extra);
  return jobs[0];
};
const rows = (c: Ctx, sql: string, ...a: any[]) => {
  const db = new DatabaseSync(join(c.hub.dataDir, 'hub.db'), { readOnly: true });
  try {
    return db.prepare(sql).all(...a) as any[];
  } finally {
    db.close();
  }
};

after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGKILL')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(sites.map((s) => s.close()));
  dirs.forEach(rmDir);
});

test('AC-04.2 an identical submit within max_age_s is done at once, cached with age_s, the same result, no new attempt', async () => {
  const c = await make();
  const spec = job();
  const a = await sub(c, spec);
  await answer(c, { data: { v: 1 } });
  const first = await get(c, a.id);
  assert.equal(first.cached, false);
  await sleep(1100);
  const b = await sub(c, spec);
  assert.equal(b.status, 'done');
  const hit = await get(c, b.id);
  assert.equal(hit.status, 'done');
  assert.equal(hit.cached, true);
  assert.ok(hit.age_s >= 1 && hit.age_s < 5, `age_s ${hit.age_s}`);
  assert.deepEqual(hit.result, first.result);
  assert.deepEqual(hit.attempts, []);
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM attempts')[0].c, 1);
  assert.deepEqual((await c.claim(1)).jobs, []);
  assert.equal((await get(c, a.id)).cached, false);
});

test('AC-04.3 max_age_s 0 scrapes again and stores; max_age_s 1 misses a 2 s old result; only an ok result replaces (trap: no eviction)', async () => {
  const c = await make();
  const spec = job();
  await sub(c, spec);
  await answer(c, { data: { v: 'one' } });
  const bumped = await sub(c, { ...spec, max_age_s: 0 });
  assert.equal(bumped.status, 'queued');
  // a failed refresh must not take the old result away
  await answer(c, { outcome: 'timeout', http_status: null, final_url: null });
  const still = await sub(c, spec);
  assert.equal(still.status, 'done');
  assert.deepEqual((await get(c, still.id)).result.data, { v: 'one' });
  // a good refresh replaces it
  await sub(c, { ...spec, max_age_s: 0 });
  await answer(c, { data: { v: 'two' } });
  const next = await sub(c, spec);
  assert.equal(next.status, 'done');
  assert.deepEqual((await get(c, next.id)).result.data, { v: 'two' });
  await sleep(2000);
  assert.equal((await sub(c, { ...spec, max_age_s: 1 })).status, 'queued');
});

test('AC-04.4 age is per entry; a job without max_age_s stores 86400', async () => {
  const c = await make();
  const spec = job({ max_age_s: 3 });
  const dflt = (await sub(c, job())).id;
  assert.equal((await get(c, dflt)).spec.max_age_s, 86400);
  await c.del(dflt);
  await sub(c, spec);
  await answer(c, { data: { v: 'T' } });
  await sleep(2000);
  const mid = await sub(c, spec);
  assert.equal(mid.status, 'done');
  assert.deepEqual((await get(c, mid.id)).result.data, { v: 'T' });
  await sleep(2000); // T + 4
  const miss = await sub(c, spec);
  assert.equal(miss.status, 'queued');
  await answer(c, { data: { v: 'T4' } });
  await sleep(1500);
  const again = await sub(c, spec);
  assert.equal(again.status, 'done');
  assert.deepEqual((await get(c, again.id)).result.data, { v: 'T4' });
  await sleep(2000); // 3.5 s after T4
  assert.equal((await sub(c, spec)).status, 'queued');
});

test('AC-04.5 http_4xx, blocked and timeout are not cached; an accepted 404 is (real worker + fixture)', async () => {
  const c = await make();
  for (const outcome of ['http_4xx', 'blocked', 'timeout']) {
    const spec = job();
    await sub(c, spec);
    await answer(c, { outcome, http_status: outcome === 'http_4xx' ? 404 : null });
    const again = await sub(c, spec);
    assert.equal(again.status, 'queued', outcome);
    await answer(c, { outcome });
  }
  const s = await startSite();
  sites.push(s);
  const c2 = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(c2.hub);
  workers.push(await startWorker(c2.hub.url, c2.workerKey, { SSRF_ALLOW_HOSTS: '127.0.0.1' }));
  const spec = job({ accept_status: [404] }, `${s.url}/status/404`);
  const a = await c2.wait((await sub(c2, spec)).id);
  assert.equal(a.status, 'done');
  assert.equal(a.result.http_status, 404);
  const b = await sub(c2, spec);
  assert.equal(b.status, 'done');
  assert.equal((await get(c2, b.id)).cached, true);
  assert.equal(s.requests.length, 1);
  // the same URL without accepting 404 is another identity: it runs and fails
  const f = await c2.wait((await sub(c2, job({}, `${s.url}/status/404`))).id);
  assert.equal(f.status, 'failed');
  assert.equal(s.requests.length, 2);
});

test('AC-04.6 + AC-04.10 10 identical submits while queued: 10 tickets, 1 attempt, all done with the same result, across two clients', async () => {
  const c = await make();
  const other = bind(c.hub, c.hub.dataDir, { client: 'other', worker: 'w2' });
  const spec = job();
  const mine: string[] = [];
  const theirs: string[] = [];
  for (let i = 0; i < 10; i++) (i % 2 ? theirs : mine).push((await sub(i % 2 ? other : c, spec, i % 2 ? other.clientKey : c.clientKey)).id);
  assert.equal(new Set([...mine, ...theirs]).size, 10);
  const claimed = await c.claim(10);
  assert.equal(claimed.jobs.length, 1);
  assert.equal((await c.get(mine[1])).status, 200);
  assert.equal((await get(c, mine[1])).status, 'running', 'joined tickets show the execution running');
  await c.result(claimed.jobs[0].attempt_id, { data: { v: 7 } });
  const all = await Promise.all([...mine.map((id) => get(c, id)), ...theirs.map((id) => get(c, id, other.clientKey))]);
  for (const j of all) {
    assert.equal(j.status, 'done');
    assert.equal(j.cached, false);
    assert.deepEqual(j.result.data, { v: 7 });
    assert.equal(j.attempts.length, 1);
  }
  assert.equal(new Set(all.map((j) => j.result.scraped_at)).size, 1);
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM attempts')[0].c, 1);
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM results')[0].c, 1);
  // each client sees only its own tickets (404 for the other's, even though they share the execution)
  for (const id of theirs) assert.equal((await c.get(id)).status, 404);
  for (const id of mine) assert.equal((await other.get(id, other.clientKey)).status, 404);
  assert.equal((await other.get(theirs[0], other.clientKey)).status, 200);
  assert.equal((await c.del(theirs[0])).status, 404);
});

test('AC-04.6 a batch of identical items shares one execution; ?wait wakes joined tickets', async () => {
  const c = await make();
  const spec = job();
  const { tickets, batch_id } = await sub(c, { jobs: Array.from({ length: 6 }, () => spec) });
  assert.equal(tickets.length, 6);
  const waiting = fetch(`${c.hub.url}/v1/jobs/${tickets[5].id}?wait=20`, { headers: { authorization: `Bearer ${c.clientKey}` } });
  await answer(c);
  const w = await waiting;
  assert.equal(w.status, 200);
  assert.equal((await w.json()).status, 'done');
  assert.deepEqual((await (await c.batch(batch_id)).json()).counts, { queued: 0, running: 0, done: 6, failed: 0, cancelled: 0 });
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM attempts')[0].c, 1);
});

test('AC-04.6 a failed execution fails every joined ticket, and the next identical submit runs again', async () => {
  const c = await make();
  const spec = job();
  const ids = [(await sub(c, spec)).id, (await sub(c, spec)).id];
  await answer(c, { outcome: 'blocked', http_status: 403 });
  for (const id of ids) assert.equal((await get(c, id)).status, 'failed');
  assert.equal((await sub(c, spec)).status, 'queued');
});

test('AC-04.7 a priority submit identical to a queued bulk job moves it to the priority lane, and the cap counts it', async () => {
  const c = await make();
  const cap1 = key(c.hub.dataDir, 'client', 'cap1', '--priority-cap', '1').key!;
  const a = await sub(c, job());
  const b = await sub(c, job());
  const target = job();
  const t = await sub(c, target);
  const p = await sub(c, { ...target, priority: 'priority' }, cap1);
  assert.equal(p.status, 'queued');
  assert.equal((await get(c, p.id, cap1)).lane, 'priority');
  assert.equal((await c.submit(job({ priority: 'priority' }), cap1)).status, 429, 'cap 1 is used up by the joined ticket');
  const first = (await c.claim(1)).jobs[0];
  assert.equal(first.job.id, t.id, 'ahead of the older bulk jobs');
  assert.notEqual(first.job.id, a.id);
  await c.result(first.attempt_id);
  assert.equal((await get(c, p.id, cap1)).status, 'done');
  assert.equal((await c.submit(job({ priority: 'priority' }), cap1)).status, 202, 'done frees the cap');
  assert.deepEqual((await c.claim(5)).jobs.map((j) => j.job.id).filter((i) => i === a.id || i === b.id).length, 2);
});

test('AC-04.7 the priority lane survives a hub restart (joined tickets are not queued twice)', async () => {
  const d = dir();
  const env = { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200' };
  const h1 = await startHub(d, env);
  const c1 = bind(h1, d);
  await sub(c1, job());
  const target = job();
  const t = await sub(c1, target);
  await sub(c1, target);
  await sub(c1, { ...target, priority: 'priority' });
  process.kill(h1.pid, 'SIGKILL');
  await h1.stop();
  const h2 = await startHub(d, env);
  hubs.push(h2);
  const res = await fetch(h2.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${c1.workerKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ free: 10, labels: ['http'], version: 'x' }) });
  const claimed: { job: { id: string } }[] = (await res.json()).jobs;
  assert.equal(claimed[0].job.id, t.id);
  assert.equal(claimed.length, 2, 'the target once, the older bulk job once');
});

test('AC-04.8 cancelling 1 of 3 joined tickets leaves the others running; cancelling the leader hands the execution on', async () => {
  const c = await make();
  const spec = job();
  const [x, y, z] = [(await sub(c, spec)).id, (await sub(c, spec)).id, (await sub(c, spec)).id];
  assert.equal((await c.del(y)).status, 200);
  await answer(c);
  assert.equal((await get(c, x)).status, 'done');
  assert.equal((await get(c, y)).status, 'cancelled');
  assert.equal((await get(c, z)).status, 'done');

  const spec2 = job();
  const [p, q, r] = [(await sub(c, spec2)).id, (await sub(c, spec2)).id, (await sub(c, spec2)).id];
  assert.equal((await c.del(p)).status, 200); // the leader's own ticket
  const waiting = c.wait(r);
  await answer(c);
  assert.equal((await get(c, p)).status, 'cancelled');
  assert.equal((await get(c, q)).status, 'done');
  assert.equal((await waiting).status, 'done');
  assert.equal((await c.del(q)).status, 409, 'a finished ticket cannot be cancelled');
});

test('AC-04.8 cancelling all 3 cancels the execution: it is never dispatched, in any order; a batch cancel too', async () => {
  const c = await make();
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
    const spec = job();
    const ids = [(await sub(c, spec)).id, (await sub(c, spec)).id, (await sub(c, spec)).id];
    for (const i of order) assert.equal((await c.del(ids[i])).status, 200);
    for (const id of ids) assert.equal((await get(c, id)).status, 'cancelled');
    assert.deepEqual((await c.claim(5)).jobs, []);
  }
  const { batch_id, tickets } = await sub(c, { jobs: Array.from({ length: 4 }, () => job({}, 'http://127.0.0.1/same')) });
  const cancelled = await (await c.delBatch(batch_id)).json();
  assert.equal(cancelled.cancelled, 4);
  assert.equal(tickets.length, 4);
  assert.deepEqual((await c.claim(5)).jobs, []);
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM attempts')[0].c, 0);
});

test('AC-04.8 a joined ticket past its deadline fails alone; the execution runs for the others (leader too)', async () => {
  const c = await make();
  const spec = job();
  const a = (await sub(c, { ...spec, deadline_s: 1 })).id; // the leader
  const b = (await sub(c, spec)).id;
  await c.waitFor(a, (j) => j.status === 'failed', 5000);
  assert.equal((await get(c, a)).error.class, 'deadline');
  assert.equal((await get(c, b)).status, 'queued');
  const j = await answer(c);
  assert.equal(j.job.id, b, 'the execution moved to the joined ticket');
  assert.equal((await get(c, b)).status, 'done');
  assert.equal((await get(c, a)).status, 'failed');
});

test('AC-04.9 retention deletes old jobs, attempts, results and extras files, the cache cannot serve them; queued and running jobs stay', async () => {
  const c = await make({ RETENTION_HOURS: '0.0008' }); // 2.9 s
  const spec = job({ return: ['html'] });
  await sub(c, spec);
  await answer(c);
  const before = rows(c, 'SELECT extras_path FROM results')[0].extras_path;
  assert.ok(before && existsSync(join(c.hub.dataDir, before)));
  const running = (await sub(c, job())).id;
  const claimed = await c.claim(1);
  assert.equal(claimed.jobs[0].job.id, running);
  const queued = (await sub(c, job())).id;
  const t0 = Date.now();
  for (;;) {
    if (!rows(c, "SELECT 1 FROM jobs WHERE status = 'done'").length) break;
    assert.ok(Date.now() - t0 < 10_000, 'old rows were not deleted');
    await sleep(200);
  }
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM results')[0].c, 0);
  assert.equal(rows(c, 'SELECT COUNT(*) AS c FROM attempts WHERE job_id NOT IN (SELECT id FROM jobs)')[0].c, 0);
  assert.equal(existsSync(join(c.hub.dataDir, before)), false);
  assert.deepEqual(readdirSync(join(c.hub.dataDir, 'extras')), []);
  assert.deepEqual(rows(c, 'SELECT id, status FROM jobs ORDER BY id').map((r) => [r.id, r.status]), [[running, 'running'], [queued, 'queued']]);
  assert.equal((await sub(c, spec)).status, 'queued', 'the cache no longer serves it');
  await c.result(claimed.jobs[0].attempt_id);
  assert.equal((await get(c, claimed.jobs[0].job.id)).status, 'done');
});
