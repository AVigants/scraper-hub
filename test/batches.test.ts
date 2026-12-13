import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setup, sleep, type Ctx } from './helpers/api.js';
import { key, rmDir, tempDir, type Hub } from './helpers/hub.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const job = (extra: object = {}, host = '127.0.0.1'): any => ({ url: `http://${host}/p?n=${++n}`, engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...extra });
// Raw claims and results by hand, so no fetch ever happens; a short hold keeps empty claims quick.
const make = async (extra: Record<string, string> = {}): Promise<Ctx> => {
  const ctx = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200', ...extra });
  hubs.push(ctx.hub);
  return ctx;
};
const ISO_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  dirs.forEach(rmDir);
});

test('AC-03.1 1000 items with 3 invalid: 997 tickets aligned by index, 3 rejected with reasons; 1001 → 400', async () => {
  const c = await make();
  const bad = new Map<number, string>([
    [5, 'url'], // not http
    [500, ''], // unknown field
    [999, 'script'], // http engine with a script
  ]);
  const jobs: any[] = Array.from({ length: 1000 }, (_, i) => job({ client_ref: `r${i}` }));
  jobs[5] = { url: 'ftp://127.0.0.1/x', engine: 'http' };
  jobs[500] = { ...job(), surprise: true };
  jobs[999] = { ...job(), script: '1' };
  const res = await c.submit({ jobs });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.match(body.batch_id, ISO_ID);
  assert.equal(body.tickets.length, 997);
  assert.deepEqual(body.rejected.map((r: any) => r.index), [5, 500, 999]);
  for (const r of body.rejected) assert.ok(String(r.error).startsWith(bad.get(r.index)!) && r.error.length > 3, JSON.stringify(r));
  const indexes = body.tickets.map((t: any) => t.index);
  assert.deepEqual(indexes, jobs.map((_, i) => i).filter((i) => !bad.has(i)));
  assert.equal(new Set(body.tickets.map((t: any) => t.id)).size, 997);
  for (const t of body.tickets) (assert.match(t.id, ISO_ID), assert.equal(t.status, 'queued'));
  // aligned: ticket i is the job submitted as item i
  for (const i of [0, 4, 6, 499, 501, 998]) {
    const got = await (await c.get(body.tickets.find((t: any) => t.index === i).id)).json();
    assert.equal(got.spec.url, jobs[i].url);
    assert.equal(got.batch_id, body.batch_id);
  }
  const over = await c.submit({ jobs: Array.from({ length: 1001 }, () => job()) });
  assert.equal(over.status, 400);
  assert.equal((await c.submit({ jobs: [] })).status, 400);
  assert.equal((await c.submit({ jobs: 'x' })).status, 400);
  assert.equal((await c.submit({ jobs: [job()], extra: 1 })).status, 400);
  // all items rejected: still a batch, nothing queued
  const none = await (await c.submit({ jobs: [{ url: 'nope' }] })).json();
  assert.equal(none.tickets.length, 0);
  assert.equal(none.rejected.length, 1);
  assert.equal((await (await c.batch(none.batch_id)).json()).total, 0);
});

test('AC-03.2 batch counts; ?results pages every done job once in id order, also while jobs finish', async () => {
  const c = await make();
  const { batch_id, tickets } = await (await c.submit({ jobs: Array.from({ length: 30 }, () => job()) })).json();
  const ids: string[] = tickets.map((t: any) => t.id);
  const finish = async (k: number) => {
    const claim = await c.claim(k);
    for (const j of claim.jobs) await c.result(j.attempt_id);
    return claim.jobs.map((j) => j.job.id);
  };
  const first = await finish(12);
  assert.deepEqual(first, ids.slice(0, 12));
  const counts = await (await c.batch(batch_id)).json();
  assert.deepEqual(counts.counts, { queued: 18, running: 0, done: 12, failed: 0, cancelled: 0 });
  assert.equal(counts.total, 30);
  assert.equal(counts.jobs, undefined);

  // walk the done jobs 5 at a time; 6 more finish between pages
  const seen: string[] = [];
  let after = '';
  for (let page = 0; ; page++) {
    const body = await (await c.batch(batch_id, `?results=1&status=done&limit=5${after ? `&after=${after}` : ''}`)).json();
    for (const j of body.jobs) (assert.equal(j.status, 'done'), assert.equal(j.result.outcome, 'ok'), assert.equal(j.batch_id, batch_id));
    seen.push(...body.jobs.map((j: any) => j.id));
    if (page === 0) await finish(6);
    if (!body.next) break;
    after = body.next;
  }
  assert.equal(new Set(seen).size, seen.length, 'no job twice');
  assert.deepEqual(seen, [...seen].sort(), 'stable id order');
  assert.deepEqual(seen, ids.slice(0, 18), 'jobs that finished before the walk reached them are included, nothing skipped');
  // everything, any status, in one page; the cursor ends with null
  const all = await (await c.batch(batch_id, '?results=1&limit=500')).json();
  assert.deepEqual(all.jobs.map((j: any) => j.id), ids);
  assert.equal(all.next, null);
  assert.equal((await (await c.batch(batch_id, '?results=1&status=queued&limit=500')).json()).jobs.length, 12);
  for (const q of ['?results=1&limit=501', '?results=1&limit=0', '?results=1&limit=x', '?results=1&status=nope', '?results=1&after=zzz']) assert.equal((await c.batch(batch_id, q)).status, 400, q);
});

test('batches belong to their client: another key gets 404, a bad id 404', async () => {
  const c = await make();
  const { batch_id } = await (await c.submit({ jobs: [job()] })).json();
  const other = key(c.hub.dataDir, 'client', 'other').key!;
  assert.equal((await c.batch(batch_id, '', other)).status, 404);
  assert.equal((await c.delBatch(batch_id, other)).status, 404);
  assert.equal((await c.batch('nope')).status, 404);
  assert.equal((await c.batch(batch_id, '', 'bad')).status, 401);
});

test('AC-03.3 batch cancel: queued → cancelled, running finish normally, cancelled never dispatched; a cancelled head is skipped', async () => {
  const c = await make();
  const { batch_id, tickets } = await (await c.submit({ jobs: Array.from({ length: 10 }, () => job()) })).json();
  const ids: string[] = tickets.map((t: any) => t.id);
  const running = await c.claim(2);
  assert.deepEqual(running.jobs.map((j) => j.job.id), ids.slice(0, 2));
  const cancelled = await (await c.delBatch(batch_id)).json();
  assert.equal(cancelled.cancelled, 8);
  assert.deepEqual(cancelled.counts, { queued: 0, running: 2, done: 0, failed: 0, cancelled: 8 });
  assert.equal((await c.get(ids[5]).then((r) => r.json())).status, 'cancelled');
  assert.deepEqual((await c.claim(5)).jobs, [], 'cancelled jobs are never dispatched');
  for (const j of running.jobs) assert.deepEqual(await c.result(j.attempt_id), { applied: true });
  assert.deepEqual((await (await c.batch(batch_id)).json()).counts, { queued: 0, running: 0, done: 2, failed: 0, cancelled: 8 });
  assert.deepEqual((await (await c.delBatch(batch_id)).json()).cancelled, 0);

  // single cancel of the head of a queue: the next job is dispatched, the cancelled one never
  const a = await (await c.submit(job())).json();
  const b = await (await c.submit(job())).json();
  assert.equal((await c.del(a.id)).status, 200);
  const got = await c.claim(5);
  assert.deepEqual(got.jobs.map((j) => j.job.id), [b.id]);
});

test('an expired lease puts the job back at its place (oldest first), not at the tail', async () => {
  const c = await make({ LEASE_MS: '600' });
  const a = await (await c.submit(job())).json();
  const b = await (await c.submit(job())).json();
  assert.equal((await c.claim(1)).jobs[0].job.id, a.id);
  await c.waitFor(a.id, (j) => j.status === 'queued', 5000);
  assert.equal((await c.claim(1)).jobs[0].job.id, a.id, 'a is older than b');
  assert.equal((await c.claim(1)).jobs[0].job.id, b.id);
});

test('AC-03.5 priority caps: 6th job of a client → 429 priority_full; the total cap holds across clients; --priority-cap sets a cap', async () => {
  const c = await make({ PRIORITY_CAP_TOTAL: '12' });
  const prio = () => job({ priority: 'priority' });
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await c.submit(prio());
    assert.equal(r.status, 202);
    ids.push((await r.json()).id);
  }
  const full = await c.submit(prio());
  assert.equal(full.status, 429);
  const body = await full.json();
  assert.equal(body.error, 'priority_full');
  assert.equal(typeof body.retry_after, 'number');
  assert.equal((await c.submit(job())).status, 202, 'bulk is not capped');
  // a running priority job still counts; a finished one frees the slot
  const claim = await c.claim(1);
  assert.equal(claim.jobs[0].job.id, ids[0]);
  assert.equal((await c.submit(prio())).status, 429);
  await c.result(claim.jobs[0].attempt_id);
  assert.equal((await c.submit(prio())).status, 202);
  assert.equal((await c.submit(prio())).status, 429);
  // a cancelled one frees it too
  assert.equal((await c.del(ids[1])).status, 200);
  assert.equal((await c.submit(prio())).status, 202);
  // a batch: items over the cap are rejected by index, the rest accepted
  assert.equal((await c.del(ids[2])).status, 200);
  const batch = await (await c.submit({ jobs: [prio(), prio(), job()] })).json();
  assert.deepEqual(batch.tickets.map((t: any) => t.index), [0, 2]);
  assert.deepEqual(batch.rejected, [{ index: 1, error: 'priority_full' }]);

  // cap set by the CLI; a second client takes the rest of the total (12 - 5 = 7)
  const k = key(c.hub.dataDir, 'client', 'big', '--priority-cap', '10');
  assert.equal(k.status, 0);
  assert.match(key(c.hub.dataDir, 'list').stdout, /big\tpriority_cap=10/);
  const submitAs = (k2: string) => c.submit(prio(), k2);
  const used = 5; // the default client holds 5: ids[3], ids[4], the two accepted singles, one from the batch
  for (let i = 0; i < 12 - used; i++) assert.equal((await submitAs(k.key!)).status, 202, `big #${i}`);
  const total = await submitAs(k.key!);
  assert.equal(total.status, 429, 'total cap of 12');
  assert.equal((await total.json()).error, 'priority_full');
  const small = key(c.hub.dataDir, 'client', 'small', '--priority-cap', '2').key!;
  assert.equal((await submitAs(small)).status, 429, 'the total cap holds for any client');
});

test('AC-03.10 a priority job nobody can take with deadline_s 2 fails with deadline within ~3 s; deadline_at defaults', async () => {
  const c = await make();
  const t0 = Date.now();
  const { id } = await (await c.submit(job({ priority: 'priority', requires: ['nope'], deadline_s: 2 }))).json();
  const failed = await c.waitFor(id, (j) => j.status === 'failed', 6000);
  const took = Date.now() - t0;
  assert.ok(took >= 1800 && took < 4000, `took ${took} ms`);
  assert.equal(failed.error.class, 'deadline');
  assert.equal(failed.result, null);
  assert.deepEqual((await c.claim(1, ['http', 'nope'])).jobs, [], 'a failed job is gone from the queue');

  const bulk = await (await c.get((await (await c.submit(job())).json()).id)).json();
  assert.equal(Date.parse(bulk.deadline_at) - Date.parse(bulk.created_at), 48 * 3600 * 1000);
  const prio = await (await c.get((await (await c.submit(job({ priority: 'priority' }))).json()).id)).json();
  assert.equal(Date.parse(prio.deadline_at) - Date.parse(prio.created_at), 300 * 1000);
  const db = new DatabaseSync(join(c.hub.dataDir, 'hub.db'), { readOnly: true });
  assert.equal((db.prepare('SELECT deadline_at FROM jobs WHERE id = ?').get(bulk.id) as any).deadline_at, bulk.deadline_at);
  db.close();
  await sleep(0);
});
