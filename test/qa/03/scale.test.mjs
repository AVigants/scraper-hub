// QA slice 03: AC-03.8 (no head-of-line blocking, claim latency with many queued), AC-03.11 (restart rebuild).
// 50,000-job benchmark per the spec.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, mkKey, api, spec, sleep, cleanup } from './harness.mjs';

after(() => cleanup());

const hosts = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}.${i + 1}`);
const claim = async (W, extra = {}) => {
  const t0 = performance.now();
  const r = await W.call('POST', '/v1/worker/claim', { free: 1, labels: ['http'], version: 'qa', hold_ms: 0, ...extra });
  return { ...r, ms: performance.now() - t0 };
};
const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1];

test('AC-03.8 5000 bulk jobs for site A that no worker can take do not delay 10 jobs for site B', async () => {
  const siteB = await startSite('127.0.0.2');
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2', CLAIM_HOLD_MS: '500' } });
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 2, name: 'w', allow: '127.0.0.1,127.0.0.2' });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const warm = await C.submit(spec(`${siteB.url}/static?warm=1`));
    await C.until(warm.json.id, ['done'], 10000);
    for (let b = 0; b < 5; b++) {
      const r = await C.submit({ jobs: Array.from({ length: 1000 }, (_, i) => spec(`http://127.0.0.1:9/x?n=${b * 1000 + i}`, { requires: ['nope'] })) });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.tickets.length, 1000);
    }
    const t0 = Date.now();
    const r = await C.submit({ jobs: Array.from({ length: 10 }, (_, i) => spec(`${siteB.url}/static?n=${i}`)) });
    const ids = r.json.tickets.map((t) => t.id);
    for (const id of ids) await C.until(id, ['done'], 5000);
    const took = Date.now() - t0;
    assert.ok(took < 3000, `10 site-B jobs done in ${took} ms behind 5000 undispatchable ones`);
    // the 5000 are still queued and the hub still answers fast
    const t1 = Date.now();
    assert.equal((await C.get(ids[0])).status, 200);
    assert.ok(Date.now() - t1 < 200);
  } finally {
    await w.stop();
    await hub.stop();
    await siteB.close();
  }
});

test('AC-03.8 claim stays fast with many jobs queued (p95 < 50 ms)', { timeout: 300000 }, async () => {
  const TOTAL = 50000;
  const SITES = 100;
  const hs = hosts('127.0.1', SITES);
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: hs.join(','), CLAIM_HOLD_MS: '500' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const W = api(hub.url, mkKey(hub, 'worker', 'w'));
    const per = TOTAL / SITES;
    for (let b = 0; b < TOTAL / 1000; b++) {
      const jobs = Array.from({ length: 1000 }, (_, i) => spec(`http://${hs[(b * 1000 + i) % SITES]}/p?n=${b * 1000 + i}`));
      const r = await C.submit({ jobs });
      assert.equal(r.json.tickets.length, 1000, r.text);
    }
    void per;
    const lat = [];
    for (let i = 0; i < 300; i++) {
      const c = await claim(W, { free: i % 3 === 0 ? 4 : 1 });
      assert.ok(c.json.jobs.length >= 1, c.text);
      lat.push(c.ms);
    }
    const p = p95(lat);
    console.log(`# claim latency over ${TOTAL} queued: p50 ${[...lat].sort((a, b) => a - b)[150].toFixed(1)} ms, p95 ${p.toFixed(1)} ms, max ${Math.max(...lat).toFixed(1)} ms`);
    assert.ok(p < 50, `claim p95 ${p.toFixed(1)} ms`);
  } finally {
    await hub.stop();
  }
});

test('AC-03.11 restart with 10,000 queued jobs across lanes and sites: queues rebuilt in the same order in < 5 s', { timeout: 300000 }, async () => {
  const SITES = 30;
  const hs = hosts('127.0.2', SITES);
  const allow = hs.join(',');
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: allow, PRIORITY_CAP_TOTAL: '100000' } });
  const ckey = mkKey(hub, 'client', 'c', ['--priority-cap', '100000']);
  const C = api(hub.url, ckey);
  const wkey = mkKey(hub, 'worker', 'w');
  const prio = [];
  const bulk = [];
  const nope = [];
  for (let b = 0; b < 10; b++) {
    const items = Array.from({ length: 1000 }, (_, i) => {
      const n = b * 1000 + i;
      const host = hs[(n * 7) % SITES];
      const lane = n % 3 === 0 ? 'priority' : 'bulk';
      const needs = n % 11 === 0 ? ['nope'] : [];
      return spec(`http://${host}/p?n=${n}`, { priority: lane, requires: needs, deadline_s: 100000 });
    });
    const r = await C.submit({ jobs: items });
    assert.equal(r.json.tickets.length, 1000, r.text);
    for (const t of r.json.tickets) {
      const n = b * 1000 + t.index;
      (n % 11 === 0 ? nope : n % 3 === 0 ? prio : bulk).push(t.id);
    }
  }
  assert.equal(prio.length + bulk.length + nope.length, 10000);
  await hub.stop(); // SIGKILL: no graceful anything
  const t0 = Date.now();
  const hub2 = await startHub({ dataDir: hub.dataDir, env: { SSRF_ALLOW_HOSTS: allow, PRIORITY_CAP_TOTAL: '100000' } });
  const boot = Date.now() - t0;
  try {
    console.log(`# restart with 10000 queued jobs: listening after ${boot} ms`);
    assert.ok(boot < 5000, `boot took ${boot} ms`);
    const C2 = api(hub2.url, ckey);
    const W = api(hub2.url, wkey);
    // drain: priority first (oldest first), then bulk (oldest first); the `nope` jobs are never handed to this worker
    const got = [];
    for (;;) {
      const c = await claim(W, { free: 64 });
      assert.equal(c.status, 200, c.text);
      if (!c.json.jobs.length) break;
      got.push(...c.json.jobs.map((j) => j.job.id));
    }
    assert.equal(got.length, prio.length + bulk.length);
    assert.deepEqual(got.slice(0, prio.length), prio, 'priority lane first, in submission order');
    assert.deepEqual(got.slice(prio.length), bulk, 'bulk lane next, in submission order');
    // the undispatchable ones are still queued
    assert.equal((await C2.get(nope[0])).json.status, 'queued');
  } finally {
    await hub2.stop();
  }
});

test('AC-03.11 order survives restart also for jobs in front of a re-queued lease and across several restarts', async () => {
  const s = await startSite();
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', LEASE_MS: '1000' } });
  const ckey = mkKey(hub, 'client', 'c');
  const wkey = mkKey(hub, 'worker', 'w');
  const C = api(hub.url, ckey);
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await C.submit(spec(`${s.url}/static?i=${i}`))).json.id);
  // one job claimed (running), then the hub dies: its lease runs out and it must re-take its place at the front
  const c1 = await claim(api(hub.url, wkey));
  assert.equal(c1.json.jobs[0].job.id, ids[0]);
  await hub.stop();
  await sleep(1300);
  let h = await startHub({ dataDir: hub.dataDir, env: { SSRF_ALLOW_HOSTS: '127.0.0.1', LEASE_MS: '1000' } });
  try {
    await sleep(500);
    await h.stop();
    h = await startHub({ dataDir: hub.dataDir, env: { SSRF_ALLOW_HOSTS: '127.0.0.1', LEASE_MS: '1000' } });
    const W = api(h.url, wkey);
    const got = [];
    for (;;) {
      const c = await claim(W, { free: 2 });
      if (!c.json.jobs.length) break;
      got.push(...c.json.jobs.map((j) => j.job.id));
    }
    assert.deepEqual(got, ids, 'the re-queued job is first again, then the rest in order');
  } finally {
    await h.stop();
    await s.close();
  }
});
