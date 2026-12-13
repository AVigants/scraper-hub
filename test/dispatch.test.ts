import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { waitMs } from '../src/hub/controllers.js';
import { setup, sleep, type Ctx } from './helpers/api.js';
import { key, rmDir, startHub, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { MARKER, startSite, type Site } from './fixtures/site.js';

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

const site = async (): Promise<Site> => {
  const s = await startSite();
  closers.push(s.close);
  return s;
};
// Hub (127.0.0.x allowed) with raw-claim helpers; CLAIM_HOLD_MS short unless a test is about the hold.
async function hub(env: Record<string, string> = {}): Promise<Ctx> {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1,localhost', CLAIM_HOLD_MS: '200', ...env });
  hubs.push(c.hub);
  return c;
}
async function stack(slots: number, hubEnv: Record<string, string> = {}) {
  const c = await hub(hubEnv);
  workers.push(await startWorker(c.hub.url, c.workerKey, { WORKER_NAME: 'w1', SLOTS: String(slots), SSRF_ALLOW_HOSTS: '127.0.0.1' }));
  return c;
}
const spec = (url: string, extra: object = {}) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url, ...extra });
const run = async (c: Ctx, s: object) => {
  const res = await c.submit(s);
  assert.equal(res.status, 202, await res.clone().text());
  return c.wait((await res.json()).id);
};
// A batch in chunks of 1000; returns the ticket ids in submission order.
async function submitMany(c: Ctx, items: object[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < items.length; i += 1000) {
    const res = await c.submit({ jobs: items.slice(i, i + 1000) });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.rejected.length, 0, JSON.stringify(body.rejected.slice(0, 2)));
    ids.push(...body.tickets.map((t: any) => t.id));
  }
  return ids;
}
const hosts = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `127.0.0.${from + i}`);

test('AC-03.4 200 bulk jobs on a busy worker (SLOTS=2): a later priority job takes the next free slot, ahead of every remaining bulk job', async () => {
  const s = await site();
  const c = await stack(2);
  await run(c, spec(s.url + uniq('/static'))); // warm-up
  const bulk = await (await c.submit({ jobs: Array.from({ length: 200 }, (_, i) => spec(`${s.url}/slow?ms=1000&i=${i}`)) })).json();
  assert.equal(bulk.tickets.length, 200);
  await sleep(400); // both slots are on bulk jobs now
  const t0 = Date.now();
  const p = await (await c.submit(spec(s.url + uniq('/static'), { priority: 'priority' }))).json();
  const done = await c.wait(p.id, 5000);
  const took = Date.now() - t0;
  assert.equal(done.status, 'done');
  assert.ok(took < 1500, `priority job took ${took} ms`);
  const counts = (await (await c.batch(bulk.batch_id)).json()).counts;
  assert.ok(counts.queued >= 196, `bulk jobs started ahead of the priority job: ${JSON.stringify(counts)}`);
  await c.delBatch(bulk.batch_id);
});

test('AC-03.9 one worker with SLOTS=1 runs a site\'s bulk jobs in submission order', async () => {
  const s = await site();
  const c = await stack(1);
  await run(c, spec(s.url + uniq('/static'))); // warm-up
  const { batch_id } = await (await c.submit({ jobs: Array.from({ length: 12 }, (_, i) => spec(`${s.url}/static?o=${i}`)) })).json();
  const end = Date.now() + 15_000;
  while ((await (await c.batch(batch_id)).json()).counts.done < 12) {
    assert.ok(Date.now() < end, 'batch did not finish');
    await sleep(50);
  }
  assert.deepEqual(s.requests.filter((r) => r.includes('/static?o=')), Array.from({ length: 12 }, (_, i) => `GET /static?o=${i}`));
});

test('AC-03.7 ?wait: a 1 s job answers 200 with the result, a 20 s job 202 after the wait; GET behaves the same; batches and bad values → 400', async () => {
  const s = await site();
  const c = await stack(2);
  await run(c, spec(s.url + uniq('/static'))); // warm-up
  const post = (qs: string, body: object) => fetch(`${c.hub.url}/v1/jobs${qs}`, { method: 'POST', headers: { authorization: `Bearer ${c.clientKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (id: string, qs: string) => fetch(`${c.hub.url}/v1/jobs/${id}${qs}`, { headers: { authorization: `Bearer ${c.clientKey}` } });

  let t0 = Date.now();
  const fast = await post('?wait=10', spec(`${s.url}/slow?ms=1000&k=fast`));
  let took = Date.now() - t0;
  assert.equal(fast.status, 200);
  assert.ok(took >= 900 && took < 3000, `${took} ms`);
  const fastBody = await fast.json();
  assert.equal(fastBody.status, 'done');
  assert.equal(fastBody.result.outcome, 'ok');
  assert.ok(fastBody.result.html.includes(MARKER));

  t0 = Date.now();
  const slow = await post('?wait=2', spec(`${s.url}/slow?ms=20000&k=slow`));
  took = Date.now() - t0;
  assert.equal(slow.status, 202);
  assert.ok(took >= 1800 && took < 3500, `${took} ms`);
  const slowBody = await slow.json();
  assert.ok(['queued', 'running'].includes(slowBody.status), slowBody.status);

  t0 = Date.now();
  const again = await get(slowBody.id, '?wait=1');
  took = Date.now() - t0;
  assert.equal(again.status, 202);
  assert.ok(took >= 900 && took < 2500, `${took} ms`);
  assert.equal((await get(slowBody.id, '')).status, 200, 'no ?wait: the plain status answer');
  t0 = Date.now();
  assert.equal((await get(fastBody.id, '?wait=30')).status, 200);
  assert.ok(Date.now() - t0 < 500, 'a finished job answers at once');

  // GET ?wait on a job that finishes while held
  const mid = await (await c.submit(spec(`${s.url}/slow?ms=1000&k=mid`))).json();
  t0 = Date.now();
  const held = await get(mid.id, '?wait=10');
  assert.equal(held.status, 200);
  assert.equal((await held.json()).status, 'done');
  assert.ok(Date.now() - t0 < 4000);

  assert.equal((await post('?wait=5', { jobs: [spec(s.url + uniq('/static'))] })).status, 400, '?wait with a batch');
  for (const bad of ['abc', '-1', '']) assert.equal((await post(`?wait=${bad}`, spec(s.url + uniq('/static')))).status, 400, `wait=${bad}`);
  assert.equal((await get(fastBody.id, '?wait=abc')).status, 400);
  assert.equal(waitMs('500'), 90_000, 'clamped to 90 s');
  assert.equal(waitMs('2.5'), 2500);
  assert.equal(waitMs(undefined), undefined);
});

test('AC-03.6 a held claim: returns empty at CLAIM_HOLD_MS, gets a job within 200 ms of its submit, honours hold_ms; a hung-up worker takes nothing', async () => {
  const c = await hub({ CLAIM_HOLD_MS: '3000' });
  const claimBody = { free: 1, labels: ['http'], version: 't' };
  let t0 = Date.now();
  assert.deepEqual((await c.claim(1)).jobs, []);
  let took = Date.now() - t0;
  assert.ok(took >= 2800 && took < 4500, `held ${took} ms`);

  const held = c.claim(1);
  await sleep(500);
  const sent = Date.now();
  const { id } = await (await c.submit({ engine: 'http', url: 'http://127.0.0.1/held?n=1' })).json();
  const got = await held;
  assert.equal(got.jobs[0].job.id, id);
  assert.ok(Date.now() - sent < 200, `job reached the held claim after ${Date.now() - sent} ms`);
  await c.result(got.jobs[0].attempt_id);

  for (const [hold_ms, lo, hi] of [[300, 250, 1200], [0, 0, 400]]) {
    t0 = Date.now();
    assert.equal((await c.post('/v1/worker/claim', { ...claimBody, hold_ms })).status, 200);
    took = Date.now() - t0;
    assert.ok(took >= lo && took < hi, `hold_ms=${hold_ms} took ${took} ms`);
  }

  // w1 hangs up while its claim is held; the next job must go to w2, not to a dead connection
  const w2 = key(c.hub.dataDir, 'worker', 'w2').key!;
  const ac = new AbortController();
  const dead = fetch(c.hub.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${c.workerKey}`, 'content-type': 'application/json' }, body: JSON.stringify(claimBody), signal: ac.signal }).catch(() => 'aborted');
  await sleep(200);
  ac.abort();
  assert.equal(await dead, 'aborted');
  await sleep(200);
  const mine = await (await c.submit({ engine: 'http', url: 'http://127.0.0.1/held?n=2' })).json();
  const taken = await (await c.post('/v1/worker/claim', claimBody, { key: w2 })).json();
  assert.equal(taken.jobs[0]?.job.id, mine.id, 'the job was still queued for w2');
  const job = await (await c.get(mine.id)).json();
  assert.equal(job.attempts.length, 1);
  assert.equal(job.attempts[0].worker, 'w2');
});

test('long-poll under a trickle: one job every 700 ms, none arrives late (no lost wake-up)', async () => {
  const c = await hub({ CLAIM_HOLD_MS: '3000' });
  const got = new Map<string, number>();
  let go = true;
  const loop = (async () => {
    while (go) {
      const r = await c.claim(1).catch(() => ({ jobs: [] }));
      for (const j of r.jobs ?? []) (got.set(j.job.id, Date.now()), await c.result(j.attempt_id));
    }
  })();
  await sleep(300);
  const sent = new Map<string, number>();
  for (let i = 0; i < 10; i++) {
    const t = Date.now();
    const { id } = await (await c.submit({ engine: 'http', url: `http://127.0.0.1/trickle?n=${++n}` })).json();
    sent.set(id, t);
    await sleep(700);
  }
  go = false;
  await loop;
  assert.equal(got.size, 10);
  for (const [id, t] of sent) assert.ok(got.get(id)! - t < 250, `job ${id} arrived ${got.get(id)! - t} ms after its submit`);
});

test('AC-03.6 stopping the hub releases held claims with an error (503), not a hang', async () => {
  const c = await hub({ CLAIM_HOLD_MS: '20000' });
  const held = c.post('/v1/worker/claim', { free: 1, labels: ['http'], version: 't' });
  await sleep(400);
  const t0 = Date.now();
  const stopped = c.hub.stop();
  const res = await held.catch(() => null);
  await stopped;
  assert.ok(Date.now() - t0 < 5000, 'no hang');
  assert.equal(res?.status, 503);
});

test('AC-03.8 5000 bulk jobs no worker can take (requires nope) do not delay 10 jobs of another site', async () => {
  const c = await hub({ SSRF_ALLOW_HOSTS: '127.0.0.2,127.0.0.3' });
  await submitMany(c, Array.from({ length: 5000 }, (_, i) => spec(`http://127.0.0.2/a?i=${i}`, { requires: ['nope'] })));
  const b = await submitMany(c, Array.from({ length: 10 }, (_, i) => spec(`http://127.0.0.3/b?i=${i}`)));
  const t0 = Date.now();
  const claim = await c.claim(10);
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(claim.jobs.map((j) => j.job.id), b);
  // a worker that does have the label gets site A's jobs, oldest first
  const a = await c.claim(3, ['http', 'nope']);
  assert.equal(a.jobs.length, 3);
  assert.ok(a.jobs.every((j) => j.job.spec.url.startsWith('http://127.0.0.2/a?i=')));
});

test('AC-03.8 benchmark: with 50,000 queued jobs a claim answers in < 50 ms at p95', { timeout: 300_000 }, async () => {
  const sites = hosts(1, 50);
  const c = await hub({ SSRF_ALLOW_HOSTS: sites.join(',') });
  for (let i = 0; i < 50; i++) await submitMany(c, Array.from({ length: 1000 }, (_, j) => spec(`http://${sites[i]}/p?i=${j}`)));
  const times: number[] = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    const r = await c.claim(4);
    times.push(performance.now() - t0);
    assert.equal(r.jobs.length, 4);
  }
  times.sort((x, y) => x - y);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`claim p95 ${p95.toFixed(1)} ms, max ${times[times.length - 1].toFixed(1)} ms with 50,000 queued`);
  assert.ok(p95 < 50, `p95 ${p95} ms`);
});

test('AC-03.11 restart with 10,000 queued jobs across lanes and sites: rebuilt in < 5 s, same order', { timeout: 120_000 }, async () => {
  const sites = hosts(1, 20);
  const c = await hub({ SSRF_ALLOW_HOSTS: sites.join(','), PRIORITY_CAP_TOTAL: '1000' });
  const big = key(c.hub.dataDir, 'client', 'big', '--priority-cap', '1000').key!;
  const items = Array.from({ length: 10_000 }, (_, i) => spec(`http://${sites[i % 20]}/p?i=${i}`, i % 100 === 7 ? { priority: 'priority' } : {}));
  const ids: string[] = [];
  for (let i = 0; i < items.length; i += 1000) {
    const res = await c.submit({ jobs: items.slice(i, i + 1000) }, big);
    ids.push(...(await res.json()).tickets.map((t: any) => t.id));
  }
  assert.equal(ids.length, 10_000);
  const prio = ids.filter((_, i) => i % 100 === 7);
  const rest = ids.filter((_, i) => i % 100 !== 7);
  assert.equal(prio.length, 100);
  // lane order, then the oldest job first: every priority job in submission order, then the bulk ones
  const want = [...prio, ...rest].slice(0, 192);

  await c.hub.stop();
  const t0 = Date.now();
  const h2 = await startHub(c.hub.dataDir, { SSRF_ALLOW_HOSTS: sites.join(','), CLAIM_HOLD_MS: '200', PRIORITY_CAP_TOTAL: '1000' });
  hubs.push(h2);
  const booted = Date.now() - t0;
  assert.ok(booted < 5000, `rebuilt in ${booted} ms`);
  const claimed: string[] = [];
  for (let i = 0; i < 3; i++) {
    const res = await fetch(h2.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${c.workerKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ free: 64, labels: ['http'], version: 't' }) });
    claimed.push(...(await res.json()).jobs.map((j: any) => j.job.id));
  }
  assert.deepEqual(claimed, want);
});
