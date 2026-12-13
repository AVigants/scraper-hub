// QA slice 03: AC-03.6 long-poll claim, AC-03.7 ?wait, trap: long-poll under a trickle loses no wake-up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, mkKey, api, spec, uniq, sleep, cleanup } from './harness.mjs';

let site;
before(async () => { site = await startSite(); });
after(async () => { await site?.close(); cleanup(); });

const claimBody = (extra = {}) => ({ free: 1, labels: ['http'], version: 'qa', ...extra });
const claimAt = async (W, body = claimBody()) => {
  const t0 = Date.now();
  const r = await W.call('POST', '/v1/worker/claim', body);
  return { ...r, ms: Date.now() - t0 };
};
const until = async (fn, ms = 10000, step = 20) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await sleep(step);
  }
};

test('AC-03.6 idle claim is held until CLAIM_HOLD_MS and returns empty; a job submitted meanwhile reaches the claim within 200 ms', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '3000' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const W = api(hub.url, mkKey(hub, 'worker', 'w'));
    const e = await claimAt(W);
    assert.equal(e.status, 200, e.text);
    assert.deepEqual(e.json.jobs, []);
    assert.ok(e.ms >= 2800 && e.ms < 3600, `empty claim held ${e.ms} ms (CLAIM_HOLD_MS=3000)`);
    // hold_ms from the worker shortens the hold; the hub's value is the ceiling
    const short = await claimAt(W, claimBody({ hold_ms: 400 }));
    assert.ok(short.ms >= 300 && short.ms < 1200, `hold_ms=400 → ${short.ms}`);
    const long = await claimAt(W, claimBody({ hold_ms: 60000 }));
    assert.ok(long.ms >= 2800 && long.ms < 3600, `hold_ms above CLAIM_HOLD_MS is capped: ${long.ms}`);
    const zero = await claimAt(W, claimBody({ hold_ms: 0 }));
    assert.ok(zero.ms < 300, `hold_ms=0 answers at once: ${zero.ms}`);
    // free: 0 never holds
    const none = await claimAt(W, claimBody({ free: 0 }));
    assert.ok(none.ms < 300);

    // a job submitted while the claim is held
    for (let round = 0; round < 3; round++) {
      const held = claimAt(W);
      await sleep(600);
      const t0 = Date.now();
      const s = await C.submit(spec(uniq(site.url + '/static')));
      const got = await held;
      const latency = Date.now() - t0;
      assert.equal(got.json.jobs.length, 1, got.text);
      assert.equal(got.json.jobs[0].job.id, s.json.id);
      assert.ok(latency < 200, `round ${round}: job reached the held claim ${latency} ms after submit`);
      assert.ok(got.json.jobs[0].job.spec.url, 'spec travels with the job');
      await W.call('POST', '/v1/worker/result', { attempt_id: got.json.jobs[0].attempt_id, outcome: 'ok', http_status: 200, final_url: site.url, scraped_at: new Date().toISOString(), html: 'x' });
    }
    // a batch wakes the held claim and hands out up to `free` jobs
    const held = claimAt(W, claimBody({ free: 3 }));
    await sleep(300);
    await C.submit({ jobs: Array.from({ length: 8 }, () => spec(uniq(site.url + '/static'))) });
    const got = await held;
    assert.equal(got.json.jobs.length, 3);
  } finally {
    await hub.stop();
  }
});

test('AC-03.6 a worker that hangs up loses its held claim: a job submitted later is not handed to the dead connection', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '5000' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const key = mkKey(hub, 'worker', 'w');
    const W = api(hub.url, key);
    const ac = new AbortController();
    const dead = fetch(hub.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(claimBody()), signal: ac.signal }).catch((e) => e);
    await sleep(400);
    ac.abort();
    await dead;
    await sleep(200);
    const s = await C.submit(spec(uniq(site.url + '/static')));
    const got = await claimAt(W);
    assert.equal(got.json.jobs.length, 1, 'the next claim gets the job (it was not lost to the hung-up claim)');
    assert.equal(got.json.jobs[0].job.id, s.json.id);
    assert.equal((await C.get(s.json.id)).json.status, 'running');
  } finally {
    await hub.stop();
  }
});

test('AC-03.6 stopping the hub releases held claims at once with an error, not a hang', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '20000' } });
  const W = api(hub.url, mkKey(hub, 'worker', 'w'));
  const claims = [claimAt(W).catch((e) => ({ err: e })), claimAt(W).catch((e) => ({ err: e })), claimAt(W).catch((e) => ({ err: e }))];
  await sleep(500);
  const t0 = Date.now();
  const exited = new Promise((r) => hub.child.once('exit', (code, sig) => r({ code, sig, at: Date.now() })));
  hub.child.kill('SIGTERM');
  const res = await Promise.all(claims);
  const took = Date.now() - t0;
  for (const r of res) assert.ok(r.err || r.status >= 500, `held claim got ${JSON.stringify(r.json ?? r.err?.message)}`);
  assert.ok(took < 3000, `held claims released ${took} ms after SIGTERM`);
  const ex = await Promise.race([exited, sleep(5000).then(() => null)]);
  assert.ok(ex, 'hub exits after SIGTERM');
  assert.ok(ex.at - t0 < 5000);
});

test('AC-03.6 a real idle worker gets a new job within ~200 ms (end to end)', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '5000' } });
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 1, name: 'w', env: { POLL_MS: '2000' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const warm = await C.submit(spec(uniq(site.url + '/static'))); // warm-up
    await C.until(warm.json.id, ['done'], 10000);
    await sleep(2600); // worker is idle and holding a claim now (POLL_MS 2 s: a poll-only worker would need up to 2 s)
    const lat = [];
    for (let i = 0; i < 2; i++) {
      const u = uniq(site.url + '/static');
      const t0 = Date.now();
      const s = await C.submit(spec(u));
      await until(() => site.requests.some((r) => r.endsWith(u.slice(site.url.length))), 3000, 5);
      lat.push(Date.now() - t0);
      await C.until(s.json.id, ['done'], 5000);
      await sleep(2600);
    }
    assert.ok(Math.max(...lat) < 400, `submit → fixture hit latencies ${lat}`);
  } finally {
    await w.stop();
    await hub.stop();
  }
});

test('trap: long-poll under a trickle (one job every 700 ms) loses no wake-up', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '4000' } });
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 2, name: 'w' });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const warm = await C.submit(spec(uniq(site.url + '/static')));
    await C.until(warm.json.id, ['done'], 10000);
    const lat = [];
    const ids = [];
    for (let i = 0; i < 14; i++) {
      const u = uniq(site.url + '/static');
      const t0 = Date.now();
      const s = await C.submit(spec(u));
      ids.push(s.json.id);
      await until(() => site.requests.some((r) => r.endsWith(u.slice(site.url.length))), 3000, 5);
      lat.push(Date.now() - t0);
      await sleep(700);
    }
    assert.ok(Math.max(...lat) < 500, `trickle latencies ${lat}`);
    for (const id of ids) await C.until(id, ['done'], 5000);
  } finally {
    await w.stop();
    await hub.stop();
  }
});

test('trap: manual claim loop under a trickle gets every job without a gap (raw HTTP claims, 700 ms apart)', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '1000' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const W = api(hub.url, mkKey(hub, 'worker', 'w'));
    let stop = false;
    const got = [];
    const loop = (async () => {
      while (!stop) {
        const r = await W.call('POST', '/v1/worker/claim', claimBody());
        for (const j of r.json.jobs) got.push({ id: j.job.id, at: Date.now() });
      }
    })();
    await sleep(300);
    const sent = [];
    for (let i = 0; i < 12; i++) {
      const t0 = Date.now();
      const s = await C.submit(spec(uniq(site.url + '/static')));
      sent.push({ id: s.json.id, at: t0 });
      await sleep(700);
    }
    await sleep(500);
    stop = true;
    await loop;
    assert.equal(got.length, 12);
    for (const s of sent) {
      const g = got.find((x) => x.id === s.id);
      assert.ok(g && g.at - s.at < 250, `job ${s.id} delivered in ${g ? g.at - s.at : 'never'} ms`);
    }
  } finally {
    await hub.stop();
  }
});

test('AC-03.7 ?wait: 1 s job → 200 with result after ~1 s; 20 s job ?wait=2 → 202 after ~2 s; GET ?wait the same; errors', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '500' } });
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w'), slots: 3, name: 'w' });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const warm = await C.submit(spec(uniq(site.url + '/static')));
    await C.until(warm.json.id, ['done'], 10000);

    let t0 = Date.now();
    const a = await C.call('POST', '/v1/jobs?wait=10', spec(uniq(site.url + '/slow?ms=1000')));
    let ms = Date.now() - t0;
    assert.equal(a.status, 200, a.text);
    assert.ok(ms >= 900 && ms < 2500, `1 s job answered in ${ms} ms`);
    assert.equal(a.json.status, 'done');
    assert.equal(a.json.result.outcome, 'ok');
    assert.equal(a.json.result.http_status, 200);
    assert.match(a.json.result.html, /QA-MARKER/);
    assert.equal(a.json.spec.engine, 'http');

    t0 = Date.now();
    const slowUrl = uniq(site.url + '/slow?ms=20000');
    const b = await C.call('POST', '/v1/jobs?wait=2', spec(slowUrl));
    ms = Date.now() - t0;
    assert.equal(b.status, 202, b.text);
    assert.ok(ms >= 1900 && ms < 3500, `?wait=2 answered after ${ms} ms`);
    assert.ok(['queued', 'running'].includes(b.json.status));
    assert.ok(b.json.id);

    // GET ?wait on the still-running job → 202 after ~2 s
    t0 = Date.now();
    const g1 = await C.call('GET', `/v1/jobs/${b.json.id}?wait=2`);
    ms = Date.now() - t0;
    assert.equal(g1.status, 202);
    assert.equal(g1.json.status, 'running');
    assert.ok(ms >= 1900 && ms < 3500, `GET ?wait=2 ${ms} ms`);
    // GET ?wait on a job that finishes meanwhile → 200 at ~finish time
    const c = await C.submit(spec(uniq(site.url + '/slow?ms=1200')));
    t0 = Date.now();
    const g2 = await C.call('GET', `/v1/jobs/${c.json.id}?wait=10`);
    ms = Date.now() - t0;
    assert.equal(g2.status, 200);
    assert.equal(g2.json.status, 'done');
    assert.ok(ms < 2500, `GET ?wait released at completion: ${ms}`);
    // already final: immediate
    t0 = Date.now();
    const g3 = await C.call('GET', `/v1/jobs/${c.json.id}?wait=30`);
    assert.equal(g3.status, 200);
    assert.ok(Date.now() - t0 < 300);
    // wait=0: no wait
    t0 = Date.now();
    const g4 = await C.call('GET', `/v1/jobs/${b.json.id}?wait=0`);
    assert.equal(g4.status, 202);
    assert.ok(Date.now() - t0 < 300);
    // AC-06.5: jobs no online worker can run fail at submit; a worker that holds `nope` and is busy (free 0) keeps this one queued
    await api(hub.url, mkKey(hub, 'worker', 'holder')).call('POST', '/v1/worker/claim', { free: 0, labels: ['http', 'nope'], version: 'qa', hold_ms: 0 });
    // cancel while waiting releases the waiter
    const q = await C.submit(spec(uniq(site.url + '/static'), { requires: ['nope'] }));
    const waiting = C.call('GET', `/v1/jobs/${q.json.id}?wait=20`);
    await sleep(300);
    t0 = Date.now();
    await C.del(q.json.id);
    const rel = await waiting;
    assert.equal(rel.status, 200);
    assert.equal(rel.json.status, 'cancelled');
    assert.ok(Date.now() - t0 < 500);
    // errors
    const batch = await C.call('POST', '/v1/jobs?wait=5', { jobs: [spec(uniq(site.url + '/static'))] });
    assert.equal(batch.status, 400, batch.text);
    for (const bad of ['abc', '-1', '', 'NaN', 'Infinity']) {
      const r = await C.call('GET', `/v1/jobs/${b.json.id}?wait=${bad}`);
      assert.equal(r.status, 400, `wait=${JSON.stringify(bad)} → ${r.status}`);
    }
    assert.equal((await C.call('POST', '/v1/jobs?wait=abc', spec(uniq(site.url + '/static')))).status, 400);
    t0 = Date.now();
    assert.equal((await C.call('GET', '/v1/jobs/01ARZ3NDEKTSV4RRFFQ69G5FAV?wait=30')).status, 404);
    assert.ok(Date.now() - t0 < 300);
    // invalid job + wait → 400 at once
    assert.equal((await C.call('POST', '/v1/jobs?wait=5', { url: 'x' })).status, 400);
  } finally {
    await w.stop();
    await hub.stop();
  }
});

test('AC-03.7 wait=500 is clamped to 90 s (QA_LONG=1: waits the full 90 s)', { skip: !process.env.QA_LONG }, async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  try {
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const t0 = Date.now();
    const r = await C.call('POST', '/v1/jobs?wait=500', spec(uniq(site.url + '/static'), { requires: ['nope'] }));
    const ms = Date.now() - t0;
    assert.equal(r.status, 202);
    assert.ok(ms >= 89000 && ms < 93000, `answered after ${ms} ms`);
  } finally {
    await hub.stop();
  }
});

test('stopping the hub also releases pending ?wait requests and the hub exits promptly', async () => {
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '20000' } });
  const C = api(hub.url, mkKey(hub, 'client', 'c'));
  const W = api(hub.url, mkKey(hub, 'worker', 'w'));
  const pend = C.call('POST', '/v1/jobs?wait=60', spec(uniq(site.url + '/static'), { requires: ['nope'] })).catch((e) => ({ err: e }));
  const held = claimAt(W).catch((e) => ({ err: e }));
  await sleep(500);
  const t0 = Date.now();
  const exited = new Promise((r) => hub.child.once('exit', () => r(Date.now())));
  hub.child.kill('SIGTERM');
  await Promise.all([pend, held]);
  const at = await Promise.race([exited, sleep(6000).then(() => null)]);
  assert.ok(at, 'hub exited');
  assert.ok(at - t0 < 4000, `exit took ${at - t0} ms`);
});
