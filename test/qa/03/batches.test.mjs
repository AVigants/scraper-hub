// QA slice 03: AC-03.1 .. AC-03.3 batches (black-box: real hub + worker from dist/, own fixture site).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, mkKey, api, spec, uniq, sleep, cleanup } from './harness.mjs';

let hub, site, A, B, worker;
before(async () => {
  site = await startSite();
  hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  A = api(hub.url, mkKey(hub, 'client', 'alpha', ['--priority-cap', '3']));
  B = api(hub.url, mkKey(hub, 'client', 'beta'));
});
after(async () => {
  await worker?.stop();
  await hub?.stop();
  await site?.close();
  cleanup();
});

const item = (path = '/static') => spec(uniq(site.url + path));
const finalCounts = (c) => c.done + c.failed + c.cancelled;

test('AC-03.1 1000 items with 3 invalid: 202, 997 tickets aligned by index, 3 rejected with reasons; 1001 items → 400', async () => {
  const jobs = Array.from({ length: 1000 }, () => item());
  jobs[3] = { ...jobs[3], engine: 'warp' };
  jobs[500] = { engine: 'http', retry: { count: 0 } }; // no url
  jobs[999] = spec('http://10.0.0.1/secret'); // SSRF
  const r = await A.submit({ jobs });
  assert.equal(r.status, 202, r.text);
  assert.match(r.json.batch_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(r.json.tickets.length, 997);
  assert.equal(r.json.rejected.length, 3);
  assert.deepEqual(r.json.rejected.map((x) => x.index).sort((a, b) => a - b), [3, 500, 999]);
  for (const x of r.json.rejected) assert.ok(typeof x.error === 'string' && x.error.length > 3, JSON.stringify(x));
  // alignment: ticket.index → original position, strictly ascending, ids unique, ids ascend with index (submission order)
  const idx = r.json.tickets.map((t) => t.index);
  assert.deepEqual(idx, [...Array(1000).keys()].filter((i) => ![3, 500, 999].includes(i)));
  assert.equal(new Set(r.json.tickets.map((t) => t.id)).size, 997);
  for (const t of r.json.tickets) assert.equal(t.status, 'queued');
  const ids = r.json.tickets.map((t) => t.id);
  assert.deepEqual([...ids].sort(), ids, 'ids ascend with index');
  // the ticket id answers on GET /v1/jobs/:id and belongs to the batch
  const j = await A.get(r.json.tickets[10].id);
  assert.equal(j.json.batch_id, r.json.batch_id);
  assert.equal(j.json.status, 'queued');
  assert.equal(j.json.spec.url, jobs[r.json.tickets[10].index].url);
  const b = await A.call('GET', `/v1/batches/${r.json.batch_id}`);
  assert.equal(b.status, 200);
  assert.equal(b.json.counts.queued, 997);
  await A.call('DELETE', `/v1/batches/${r.json.batch_id}`);

  const over = await A.submit({ jobs: Array.from({ length: 1001 }, () => item()) });
  assert.equal(over.status, 400, over.text);
  const empty = await A.submit({ jobs: [] });
  assert.equal(empty.status, 400);
  assert.equal((await A.submit({ jobs: 'x' })).status, 400);
  assert.equal((await A.submit({ jobs: [item()], extra: 1 })).status, 400);
  // everything invalid: still 202 with all rejected, nothing accepted
  const allBad = await A.submit({ jobs: [{ url: 5 }, { nope: 1 }] });
  assert.equal(allBad.status, 202, allBad.text);
  assert.equal(allBad.json.tickets.length, 0);
  assert.equal(allBad.json.rejected.length, 2);
});

test('AC-03.1 priority items over the client cap are rejected by index (priority_full), the rest accepted', async () => {
  const jobs = [1, 2, 3, 4, 5].map(() => ({ ...item(), priority: 'priority' }));
  jobs.push(item());
  const r = await A.submit({ jobs }); // alpha cap = 3
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.tickets.filter((t) => t.index < 5).length, 3);
  assert.deepEqual(r.json.rejected.map((x) => x.index), [3, 4]);
  assert.ok(r.json.rejected.every((x) => /priority_full/.test(x.error)));
  assert.ok(r.json.tickets.some((t) => t.index === 5), 'the bulk item is accepted');
  await A.call('DELETE', `/v1/batches/${r.json.batch_id}`);
});

test('AC-03.2 counts are right; ?results paging returns every job once in a stable id order while jobs finish', async () => {
  worker = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 4, name: 'w' });
  const N = 60;
  const r = await A.submit({ jobs: Array.from({ length: N }, (_, i) => item(i % 10 === 0 ? '/status/404' : '/slow?ms=300')) });
  assert.equal(r.json.tickets.length, N);
  const bid = r.json.batch_id;
  const sent = r.json.tickets.map((t) => t.id);

  // page through while jobs are still finishing (unfiltered: a job never moves, so none is skipped or repeated)
  const seen = [];
  let after_ = null;
  let sawRunningOrQueued = false;
  for (let pages = 0; pages < 100; pages++) {
    const q = `/v1/batches/${bid}?results=1&limit=7${after_ ? `&after=${after_}` : ''}`;
    const p = await A.call('GET', q);
    assert.equal(p.status, 200, p.text);
    const ids = p.json.jobs.map((j) => j.id);
    assert.ok(ids.length <= 7);
    assert.deepEqual([...ids].sort(), ids);
    if (seen.length && ids.length) assert.ok(ids[0] > seen[seen.length - 1], 'cursor moves forward only');
    for (const j of p.json.jobs) if (['queued', 'running'].includes(j.status)) sawRunningOrQueued = true;
    seen.push(...ids);
    const c = p.json.counts;
    assert.equal(Object.values(c).reduce((a, b) => a + b, 0), N, 'counts add up to the total');
    assert.equal(p.json.total, N);
    if (!p.json.next) break;
    after_ = p.json.next;
    await sleep(60);
  }
  assert.deepEqual(seen, sent, 'every job exactly once, in id order');
  assert.ok(sawRunningOrQueued, 'the test really paged while jobs were unfinished');

  // wait for all to finish
  const end = Date.now() + 20000;
  let c;
  while (Date.now() < end) {
    c = (await A.call('GET', `/v1/batches/${bid}`)).json.counts;
    if (c.queued + c.running === 0) break;
    await sleep(100);
  }
  assert.equal(c.done, 54, JSON.stringify(c));
  assert.equal(c.failed, 6, JSON.stringify(c));
  assert.equal(c.queued + c.running + c.cancelled, 0);

  // status filter + small limit: done jobs exactly once, in order; failed likewise; limit 500 ok, 501 → 400
  const pageAll = async (status, limit) => {
    const out = [];
    let a = null;
    for (;;) {
      const p = await A.call('GET', `/v1/batches/${bid}?results=1&status=${status}&limit=${limit}${a ? `&after=${a}` : ''}`);
      assert.equal(p.status, 200, p.text);
      for (const j of p.json.jobs) assert.equal(j.status, status);
      out.push(...p.json.jobs);
      if (!p.json.next) return out;
      a = p.json.next;
    }
  };
  const done = await pageAll('done', 10);
  assert.equal(done.length, 54);
  assert.equal(new Set(done.map((j) => j.id)).size, 54);
  assert.deepEqual(done.map((j) => j.id), [...done.map((j) => j.id)].sort());
  assert.ok(done.every((j) => j.result && j.result.outcome === 'ok' && j.result.http_status === 200), 'jobs carry their results');
  const failed = await pageAll('failed', 4);
  assert.equal(failed.length, 6);
  assert.ok(failed.every((j) => j.error), 'failed jobs carry an error');
  assert.equal((await A.call('GET', `/v1/batches/${bid}?results=1&limit=501`)).status, 400);
  assert.equal((await A.call('GET', `/v1/batches/${bid}?results=1&limit=0`)).status, 400);
  assert.equal((await A.call('GET', `/v1/batches/${bid}?results=1&status=bogus`)).status, 400);
  assert.equal((await A.call('GET', `/v1/batches/${bid}?results=1&limit=500`)).json.jobs.length, 60);
  // same paging twice = identical (stable)
  const again = await pageAll('done', 25);
  assert.deepEqual(again.map((j) => j.id), done.map((j) => j.id));
});

test('batches belong to their client: another key gets 404; a malformed id 404', async () => {
  const r = await A.submit({ jobs: [item('/static')] });
  assert.equal((await B.call('GET', `/v1/batches/${r.json.batch_id}`)).status, 404);
  assert.equal((await B.call('DELETE', `/v1/batches/${r.json.batch_id}`)).status, 404);
  assert.equal((await A.call('GET', '/v1/batches/nope')).status, 404);
  assert.equal((await A.call('GET', '/v1/batches/01ARZ3NDEKTSV4RRFFQ69G5FAV')).status, 404);
});

test('AC-03.3 batch cancel: queued → cancelled, running finish normally, counts follow', async () => {
  await worker.stop();
  worker = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w2'), slots: 2, name: 'w2' });
  
  const N = 30; // own key per job: the fixture only slows the first hit of a key
  const r = await A.submit({ jobs: Array.from({ length: N }, (_, i) => item(`/slow?ms=1500&key=cx${i}`)) });
  const bid = r.json.batch_id;
  // wait until 2 are running
  const end = Date.now() + 10000;
  let c;
  while (Date.now() < end) {
    c = (await A.call('GET', `/v1/batches/${bid}`)).json.counts;
    if (c.running === 2) break;
    await sleep(30);
  }
  assert.equal(c.running, 2, JSON.stringify(c));
  const d = await A.call('DELETE', `/v1/batches/${bid}`);
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.cancelled, N - 2, d.text);
  assert.equal(d.json.counts.cancelled, N - 2);
  assert.equal((await A.call('GET', `/v1/batches/${bid}`)).json.counts.cancelled, N - 2);
  // running ones finish normally
  const end2 = Date.now() + 10000;
  while (Date.now() < end2) {
    c = (await A.call('GET', `/v1/batches/${bid}`)).json.counts;
    if (c.running === 0) break;
    await sleep(50);
  }
  assert.deepEqual({ done: c.done, cancelled: c.cancelled, queued: c.queued, running: c.running }, { done: 2, cancelled: N - 2, queued: 0, running: 0 });
  // cancelled jobs were never dispatched; their ticket reads cancelled
  await sleep(600);
  assert.equal(site.requests.filter((x) => x.startsWith('GET /slow?ms=1500&key=cx')).length, 2);
  const cj = r.json.tickets[N - 1].id;
  const got = await A.get(cj);
  assert.equal(got.json.status, 'cancelled');
  assert.equal(got.json.error.class, 'cancelled');
  // idempotent
  const d2 = await A.call('DELETE', `/v1/batches/${bid}`);
  assert.equal(d2.status, 200);
  assert.equal(d2.json.cancelled, 0);
});
