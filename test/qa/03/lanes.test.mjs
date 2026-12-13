// QA slice 03: AC-03.4 priority lane, AC-03.5 caps, AC-03.9 order, AC-03.10 deadlines.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, mkKey, api, spec, uniq, sleep, cleanup } from './harness.mjs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from './harness.mjs';

let hub, site, A, worker;
before(async () => {
  site = await startSite();
  hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  A = api(hub.url, mkKey(hub, 'client', 'alpha'));
});
after(async () => {
  await worker?.stop();
  await hub?.stop();
  await site?.close();
  cleanup();
});

const until = async (fn, ms = 10000, step = 30) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await sleep(step);
  }
};
const prioJob = (extra = {}) => spec(uniq(site.url + '/static'), { priority: 'priority', ...extra });

test('AC-03.4 a priority job submitted behind 200 bulk jobs starts on the next free slot, ahead of every remaining bulk job', async () => {
  worker = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 2, name: 'w' });
  const r = await A.submit({ jobs: Array.from({ length: 200 }, () => spec(uniq(site.url + '/slow?ms=1000'))) });
  assert.equal(r.json.tickets.length, 200);
  await until(() => site.hits('/slow?ms=1000') >= 2);
  let t0 = Date.now();
  const p = await A.submit(spec(uniq(site.url + '/slow?ms=1000&p=1'), { priority: 'priority' }));
  assert.equal(p.status, 202, p.text);
  // The clock starts when the priority job is queued AND a slot is free: the first bulk job finishing (>= 1000 ms after it
  // started, however slow the machine is) is what frees one. Measuring from the submit made the test depend on that duration.
  await until(async () => (await A.call('GET', `/v1/batches/${r.json.batch_id}`)).json.counts.done >= 1, 8000, 20);
  t0 = Math.max(t0, Date.now());
  const j = await A.until(p.json.id, ['done', 'failed'], 8000);
  const startedAt = site.starts.find((s) => s.path.includes('p=1')).t;
  assert.ok(startedAt - t0 < 1500, `priority job started ${startedAt - t0} ms after a slot freed (limit 1500)`);
  assert.equal(j.status, 'done');
  assert.equal(j.lane, 'priority');
  // ahead of every remaining bulk job: only the two bulk jobs running at submit time started before it
  const order = site.starts.map((s) => (s.path.includes('p=1') ? 'P' : 'b'));
  assert.equal(order.indexOf('P'), 2, order.slice(0, 6).join(''));
  await A.call('DELETE', `/v1/batches/${r.json.batch_id}`);
  await until(async () => (await A.call('GET', `/v1/batches/${r.json.batch_id}`)).json.counts.running === 0, 5000);
  await worker.stop();
});

test('AC-03.5 caps: 6th queued/running priority job for one client → 429 priority_full with retry_after; cap frees when jobs finish; --priority-cap sets it', async () => {
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  let w;
  try {
    const C = api(hub2.url, mkKey(hub2, 'client', 'c'));
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const r = await C.submit(prioJob());
      assert.equal(r.status, 202, r.text);
      ids.push(r.json.id);
    }
    const six = await C.submit(prioJob());
    assert.equal(six.status, 429, six.text);
    assert.equal(six.json.error, 'priority_full');
    assert.ok(Number.isFinite(six.json.retry_after) && six.json.retry_after > 0, six.text);
    // bulk is not capped
    assert.equal((await C.submit(spec(uniq(site.url + '/static')))).status, 202);
    // cancel one → a slot frees
    assert.equal((await C.del(ids[0])).status, 200);
    assert.equal((await C.submit(prioJob())).status, 202);
    assert.equal((await C.submit(prioJob())).status, 429);
    // running ones count too: run them with a worker, then done ones no longer count
    w = startWorker({ hubUrl: hub2.url, key: mkKey(hub2, 'worker', 'w'), slots: 8, name: 'w' });
    await until(async () => (await C.get(ids[1])).json.status === 'done', 8000);
    for (const id of ids.slice(1)) await C.until(id, ['done']);
    await sleep(300);
    // AC-06.5: jobs no online worker can run fail at submit; a worker that holds `nope` and is busy (free 0) keeps this one queued
    await api(hub2.url, mkKey(hub2, 'worker', 'holder')).call('POST', '/v1/worker/claim', { free: 0, labels: ['http', 'nope'], version: 'qa', hold_ms: 0 });
    // all finished: 5 fit again
    for (let i = 0; i < 5; i++) assert.equal((await C.submit(prioJob({ requires: ['nope'] }))).status, 202, 'cap freed after done');
    assert.equal((await C.submit(prioJob({ requires: ['nope'] }))).status, 429);
    // a second client has its own count
    const D = api(hub2.url, mkKey(hub2, 'client', 'd'));
    assert.equal((await D.submit(prioJob({ requires: ['nope'] }))).status, 202);
    // running counts: slow jobs running on the worker
    const E = api(hub2.url, mkKey(hub2, 'client', 'e', ['--priority-cap', '2']));
    const e1 = await E.submit(prioJob({ url: uniq(site.url + '/slow?ms=2500') }));
    const e2 = await E.submit(spec(uniq(site.url + '/slow?ms=2000'), { priority: 'priority' }));
    const e3 = await E.submit(prioJob());
    assert.deepEqual([e1.status, e2.status, e3.status], [202, 202, 429], 'cap 2 from --priority-cap');
    await until(async () => (await E.get(e2.json.id)).json.status === 'running', 5000);
    assert.equal((await E.submit(prioJob())).status, 429, 'a running priority job still counts');
    // key list shows the cap
    const list = spawnSync('node', [join(ROOT, 'dist/src/hub/key-cli.js'), 'list'], { env: { ...process.env, DATA_DIR: hub2.dataDir }, encoding: 'utf8' });
    assert.match(list.stdout, /e\s+priority_cap=2/);
  } finally {
    await w?.stop();
    await hub2.stop();
  }
});

test('AC-03.5 total cap (PRIORITY_CAP_TOTAL, default 20) holds across clients', async () => {
  const hub3 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } }); // default total 20
  try {
    const clients = [1, 2, 3, 4, 5].map((i) => api(hub3.url, mkKey(hub3, 'client', `c${i}`)));
    let accepted = 0;
    for (const c of clients.slice(0, 4)) for (let i = 0; i < 5; i++) { const r = await c.submit(prioJob()); assert.equal(r.status, 202, r.text); accepted++; }
    assert.equal(accepted, 20);
    const over = await clients[4].submit(prioJob());
    assert.equal(over.status, 429, over.text);
    assert.equal(over.json.error, 'priority_full');
    assert.ok(over.json.retry_after > 0);
    // batch item over the total cap is rejected, bulk item accepted
    const b = await clients[4].submit({ jobs: [prioJob(), spec(uniq(site.url + '/static'))] });
    assert.equal(b.status, 202);
    assert.deepEqual(b.json.rejected.map((x) => x.index), [0]);
    assert.equal(b.json.tickets.length, 1);
  } finally {
    await hub3.stop();
  }
  const hub4 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', PRIORITY_CAP_TOTAL: '3' } });
  try {
    const a = api(hub4.url, mkKey(hub4, 'client', 'a', ['--priority-cap', '10']));
    for (let i = 0; i < 3; i++) assert.equal((await a.submit(prioJob())).status, 202);
    assert.equal((await a.submit(prioJob())).status, 429);
  } finally {
    await hub4.stop();
  }
});

test('AC-03.9 one worker with SLOTS=1 runs one site\'s bulk jobs in submission order', async () => {
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  let w;
  try {
    const C = api(hub2.url, mkKey(hub2, 'client', 'c'));
    const tag = 'ord';
    const mk = (i) => spec(`${site.url}/static?${tag}=${String(i).padStart(3, '0')}`);
    // mix single submits and batches; no worker yet so all are queued before the first starts
    const sent = [];
    for (let i = 0; i < 5; i++) { const r = await C.submit(mk(i)); sent.push(r.json.id); }
    const b1 = await C.submit({ jobs: Array.from({ length: 30 }, (_, i) => mk(5 + i)) });
    const b2 = await C.submit({ jobs: Array.from({ length: 30 }, (_, i) => mk(35 + i)) });
    for (const b of [b1, b2]) sent.push(...b.json.tickets.map((t) => t.id));
    w = startWorker({ hubUrl: hub2.url, key: mkKey(hub2, 'worker', 'w'), slots: 1, name: 'w' });
    await C.until(sent[sent.length - 1], ['done'], 30000);
    const seen = site.requests.filter((r) => r.includes(`${tag}=`)).map((r) => r.match(/ord=(\d+)/)[1]);
    assert.deepEqual(seen, Array.from({ length: 65 }, (_, i) => String(i).padStart(3, '0')), 'fixture saw the requests in submission order');
  } finally {
    await w?.stop();
    await hub2.stop();
  }
});

test('AC-03.10 deadlines: unreachable priority job with deadline_s 2 fails with `deadline` within ~3 s; defaults 48 h bulk / 300 s priority', async () => {
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  try {
    const C = api(hub2.url, mkKey(hub2, 'client', 'c'));
    const t0 = Date.now();
    const r = await C.submit(prioJob({ requires: ['nope'], deadline_s: 2 }));
    assert.equal(r.status, 202, r.text);
    const j = await C.until(r.json.id, ['failed', 'done', 'cancelled'], 6000);
    const took = Date.now() - t0;
    assert.equal(j.status, 'failed');
    assert.equal(j.error.class, 'deadline');
    assert.ok(took >= 1800 && took < 3600, `failed after ${took} ms`);
    assert.equal(j.result, null);
    // defaults
    const bulk = await C.submit(spec(uniq(site.url + '/static'), { requires: ['nope'] }));
    const bj = (await C.get(bulk.json.id)).json;
    assert.equal(Date.parse(bj.deadline_at) - Date.parse(bj.created_at), 48 * 3600 * 1000);
    const pr = await C.submit(prioJob({ requires: ['nope'] }));
    const pj = (await C.get(pr.json.id)).json;
    assert.equal(Date.parse(pj.deadline_at) - Date.parse(pj.created_at), 300 * 1000);
    const custom = await C.submit(spec(uniq(site.url + '/static'), { requires: ['nope'], deadline_s: 7200 }));
    const cj = (await C.get(custom.json.id)).json;
    assert.equal(Date.parse(cj.deadline_at) - Date.parse(cj.created_at), 7200 * 1000);
    // ?wait is released by the deadline and answers 200 with the failure
    const t1 = Date.now();
    const w = await C.call('POST', '/v1/jobs?wait=20', prioJob({ requires: ['nope'], deadline_s: 2 }));
    assert.equal(w.status, 200, w.text);
    assert.equal(w.json.status, 'failed');
    assert.equal(w.json.error.class, 'deadline');
    assert.ok(Date.now() - t1 < 4500);
    // a batch item: counts follow
    const b = await C.submit({ jobs: [spec(uniq(site.url + '/static'), { requires: ['nope'], deadline_s: 1 }), spec(uniq(site.url + '/static'), { requires: ['nope'] })] });
    await sleep(2600);
    const c = (await C.call('GET', `/v1/batches/${b.json.batch_id}`)).json.counts;
    assert.equal(c.failed, 1);
    assert.equal(c.queued, 1);
  } finally {
    await hub2.stop();
  }
});

test('a queued job whose deadline passed while the hub was down fails at boot', async () => {
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  const key = mkKey(hub2, 'client', 'c');
  const r = await api(hub2.url, key).submit(spec(uniq(site.url + '/static'), { requires: ['nope'], deadline_s: 2 }));
  await hub2.stop();
  await sleep(2500);
  const hub3 = await startHub({ dataDir: hub2.dataDir, env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  try {
    const j = await api(hub3.url, key).until(r.json.id, ['failed'], 4000);
    assert.equal(j.error.class, 'deadline');
  } finally {
    await hub3.stop();
  }
});

test('concurrent priority submits cannot overshoot the caps (50 parallel, cap 5; two clients, total 6)', async () => {
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', PRIORITY_CAP_TOTAL: '6' } });
  try {
    const C = api(hub2.url, mkKey(hub2, 'client', 'c'));
    const rs = await Promise.all(Array.from({ length: 50 }, () => C.submit(prioJob())));
    const codes = rs.map((r) => r.status);
    assert.equal(codes.filter((c) => c === 202).length, 5, codes.join());
    assert.equal(codes.filter((c) => c === 429).length, 45);
    const D = api(hub2.url, mkKey(hub2, 'client', 'd'));
    const E = api(hub2.url, mkKey(hub2, 'client', 'e'));
    const rs2 = await Promise.all([...Array.from({ length: 10 }, () => D.submit(prioJob())), ...Array.from({ length: 10 }, () => E.submit(prioJob()))]);
    assert.equal(rs2.filter((r) => r.status === 202).length, 1, 'total 6 minus the 5 already held');
    // batches racing the cap
    const rb = await Promise.all(Array.from({ length: 10 }, () => D.submit({ jobs: Array.from({ length: 5 }, () => prioJob()) })));
    const acc = rb.reduce((n, r) => n + r.json.tickets.length, 0);
    assert.equal(acc, 0, 'the total is full: nothing from the batches');
  } finally {
    await hub2.stop();
  }
});
