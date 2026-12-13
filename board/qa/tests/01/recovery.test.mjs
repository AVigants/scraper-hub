// QA slice 01: AC-01.6 (lease recovery), AC-01.9 (fault proxy), AC-01.12 (worker SSRF re-check), AC-01.13 (hub restart). Real processes only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, startProxy, mkKey, api, spec, uniq, sleep, cleanup, MARKER } from './harness.mjs';

after(() => cleanup());
const ALLOW = '127.0.0.1';

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout waiting for ' + label);
    await sleep(40);
  }
}

test('AC-01.6 SIGKILL the worker mid-job (LEASE_MS=2000): queued again within ~2 s, a second worker completes it, attempts lost → ok', async () => {
  const site = await startSite();
  const hub = await startHub({ env: { LEASE_MS: '2000', SSRF_ALLOW_HOSTS: ALLOW } });
  const C = api(hub.url, mkKey(hub, 'client', 'c'));
  const k1 = mkKey(hub, 'worker', 'w1');
  const k2 = mkKey(hub, 'worker', 'w2');
  let w1, w2;
  try {
    // warm-up so later timings start from a working pipeline
    w1 = startWorker({ hubUrl: hub.url, key: k1, name: 'w1', slots: 1 });
    const warm = await C.submit(spec(uniq(site.url + '/static')));
    await C.until(warm.json.id);

    const id = (await C.submit(spec(uniq(site.url + '/slow?ms=30000&key=k6')))).json.id;
    await waitFor(() => site.hits('/slow?ms=30000&key=k6') >= 1, 10000, 'fixture to see the slow hit');
    assert.equal((await C.get(id)).json.status, 'running');
    await w1.stop(); // SIGKILL
    const tKill = Date.now();
    const q = await C.until(id, ['queued'], 8000);
    const took = Date.now() - tKill;
    assert.ok(took < 5000, `queued again ${took} ms after kill (lease 2000)`);
    assert.deepEqual(q.attempts.map((a) => a.outcome), ['lost']);
    assert.equal(q.attempts[0].worker, 'w1');
    assert.equal(q.result, null);

    w2 = startWorker({ hubUrl: hub.url, key: k2, name: 'w2', slots: 1 });
    const j = await C.until(id, ['done', 'failed'], 15000);
    assert.equal(j.status, 'done');
    assert.equal(j.result.outcome, 'ok');
    assert.equal(j.result.worker, 'w2');
    assert.deepEqual(j.attempts.map((a) => a.outcome), ['lost', 'ok']);
    assert.deepEqual(j.attempts.map((a) => a.n), [1, 2]);
  } finally {
    await w1?.stop(); await w2?.stop(); await hub.stop(); await site.close();
  }
});

test('AC-01.6 a live worker keeps its lease past LEASE_MS by renewing (long job is not re-dispatched)', async () => {
  const site = await startSite();
  const hub = await startHub({ env: { LEASE_MS: '1500', SSRF_ALLOW_HOSTS: ALLOW } });
  const C = api(hub.url, mkKey(hub, 'client', 'c'));
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w1'), name: 'w1', slots: 1 });
  try {
    const id = (await C.submit(spec(uniq(site.url + '/slow?ms=5000')))).json.id;
    const j = await C.until(id, ['done', 'failed'], 15000);
    assert.equal(j.status, 'done');
    assert.equal(j.attempts.length, 1, 'renewed lease, so no second attempt: ' + JSON.stringify(j.attempts));
    assert.equal(site.hits('/slow?ms=5000'), 1);
  } finally { await w.stop(); await hub.stop(); await site.close(); }
});

for (const [label, faults] of [['two replies lost before the hub saw them', ['drop', 'drop']], ['first reply lost AFTER the hub applied it, then a drop', ['after', 'drop']]]) {
  test(`AC-01.9 fault proxy answers 502 to the first two result POSTs (${label}): same attempt_id, one ok attempt, done`, async () => {
    const site = await startSite();
    const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: ALLOW } });
    const C = api(hub.url, mkKey(hub, 'client', 'c'));
    const proxy = await startProxy(() => hub.url, faults);
    const w = startWorker({ hubUrl: proxy.url, key: mkKey(hub, 'worker', 'w1'), name: 'w1', slots: 1 });
    try {
      const id = (await C.submit(spec(uniq(site.url + '/big'), { wait: { timeout_ms: 30000 } }))).json.id; // big body: the case that broke behind Cloudflare
      const j = await C.until(id, ['done', 'failed'], 30000);
      assert.equal(j.status, 'done');
      assert.equal(j.result.outcome, 'ok');
      await waitFor(() => proxy.resultPosts.length >= 3, 8000, 'the worker to retry the result POST');
      assert.ok(proxy.resultPosts.length >= 3, `proxy saw ${proxy.resultPosts.length} result POSTs`);
      assert.equal(new Set(proxy.resultPosts).size, 1, 'every retry carries the same attempt_id');
      assert.equal(site.hits('/big'), 1, 'page fetched once, only the POST was retried');
      const fin = (await C.get(id)).json; // after all retries landed
      assert.equal(fin.status, 'done');
      assert.equal(fin.attempts.length, 1);
      assert.equal(fin.attempts.filter((a) => a.outcome === 'ok').length, 1);
    } finally { await w.stop(); await proxy.close(); await hub.stop(); await site.close(); }
  });
}

test('AC-01.9 worker survives the hub being down for a while and posts the result when it returns (no duplicate)', async () => {
  const site = await startSite();
  const dataDir = (await import('./harness.mjs')).tmp();
  let hub = await startHub({ dataDir, env: { SSRF_ALLOW_HOSTS: ALLOW, LEASE_MS: '20000' } });
  const C = () => api(hub.url, ckey);
  const ckey = mkKey(hub, 'client', 'c');
  const wkey = mkKey(hub, 'worker', 'w1');
  let target = hub.url;
  const proxy = await startProxy(() => target);
  const w = startWorker({ hubUrl: proxy.url, key: wkey, name: 'w1', slots: 1 });
  try {
    const id = (await C().submit(spec(uniq(site.url + '/slow?ms=2500')))).json.id;
    await waitFor(() => site.hits('/slow?ms=2500') >= 1, 10000, 'fixture hit');
    await hub.stop(); // hub dies while the page loads; the worker finishes and cannot post
    await sleep(3500);
    hub = await startHub({ dataDir, env: { SSRF_ALLOW_HOSTS: ALLOW, LEASE_MS: '20000' } });
    target = hub.url;
    const j = await waitFor(async () => { const g = (await C().get(id)).json; return g.status === 'done' ? g : null; }, 20000, 'job done after hub came back');
    assert.equal(j.result.outcome, 'ok');
    assert.equal(j.attempts.length, 1);
    assert.equal(site.hits('/slow?ms=2500'), 1);
  } finally { await w.stop(); await proxy.close(); await hub.stop(); await site.close(); }
});

test('AC-01.10 cancel race: a job cancelled while a worker claims in parallel ends either cancelled-never-run or 409', async () => {
  const site = await startSite();
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: ALLOW } });
  const C = api(hub.url, mkKey(hub, 'client', 'c'));
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w1'), name: 'w1', slots: 4 });
  try {
    await C.until((await C.submit(spec(uniq(site.url + '/static')))).json.id); // warm-up
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push((await C.submit(spec(`${site.url}/static?race=${i}`))).json.id);
    const dels = await Promise.all(ids.map((id) => C.del(id)));
    for (let i = 0; i < ids.length; i++) {
      assert.ok([200, 409].includes(dels[i].status), String(dels[i].status));
      const j = await C.until(ids[i], ['done', 'failed', 'cancelled']);
      if (dels[i].status === 200) {
        assert.equal(j.status, 'cancelled');
        assert.equal(site.requests.filter((r) => r === `GET /static?race=${i}`).length, 0, `cancelled job ${i} was fetched`);
        assert.equal(j.attempts.length, 0);
      } else {
        assert.equal(j.status, 'done', 'a job that refused the cancel runs to completion');
      }
    }
  } finally { await w.stop(); await hub.stop(); await site.close(); }
});

test('AC-01.12 worker SSRF re-check: localhost passes the hub, the worker refuses; fixture sees nothing; no retry', async () => {
  const site = await startSite();
  const hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1,localhost' } });
  const C = api(hub.url, mkKey(hub, 'client', 'c'));
  const w = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'w1'), name: 'w1', slots: 1, allow: '127.0.0.1' });
  try {
    // positive control: a 127.0.0.1 url passes both
    const ok = await C.until((await C.submit(spec(uniq(site.url + '/static')))).json.id);
    assert.equal(ok.status, 'done');
    const before = site.requests.length;

    const r = await C.submit({ url: `http://localhost:${site.port}/static`, engine: 'http', pacing: { gap_ms: [0, 0] } }); // default retry on purpose
    assert.equal(r.status, 202, r.text);
    const j = await C.until(r.json.id);
    assert.equal(j.status, 'failed');
    assert.equal(j.result.outcome, 'refused');
    assert.equal(j.error.class, 'refused');
    assert.equal(j.attempts.length, 1, 'refused is final, no retry');
    await sleep(1500);
    assert.equal((await C.get(r.json.id)).json.attempts.length, 1);
    assert.equal(site.requests.length, before, 'fixture saw no request for the localhost job');

    // redirect into private space: refused on the hop, and nothing is fetched there
    const red = await C.until((await C.submit(spec(uniq(`${site.url}/redirect-to?to=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`)))).json.id);
    assert.equal(red.status, 'failed');
    assert.equal(red.result.outcome, 'refused');
    const red2 = await C.until((await C.submit(spec(uniq(`${site.url}/redirect-to?to=${encodeURIComponent('http://10.1.2.3:9/')}`)))).json.id);
    assert.equal(red2.result.outcome, 'refused');
  } finally { await w.stop(); await hub.stop(); await site.close(); }
});

test('AC-01.13 hub SIGKILLed with one queued + one running job: after restart the queued one dispatches, the running one returns after its lease; nothing lost', async () => {
  const site = await startSite();
  const dataDir = (await import('./harness.mjs')).tmp();
  const env = { LEASE_MS: '2000', SSRF_ALLOW_HOSTS: ALLOW };
  let hub = await startHub({ dataDir, env });
  const ckey = mkKey(hub, 'client', 'c');
  const wkey = mkKey(hub, 'worker', 'w1');
  const w1 = startWorker({ hubUrl: hub.url, key: wkey, name: 'w1', slots: 1 });
  let w2;
  try {
    let C = api(hub.url, ckey);
    const running = (await C.submit(spec(uniq(site.url + '/slow?ms=30000&key=k13')))).json.id;
    await waitFor(() => site.hits('/slow?ms=30000&key=k13') >= 1, 10000, 'running job to reach the fixture');
    const queued = (await C.submit(spec(uniq(site.url + '/static?which=queued')))).json.id; // 1 slot is busy: stays queued
    await sleep(300);
    assert.equal((await C.get(running)).json.status, 'running');
    assert.equal((await C.get(queued)).json.status, 'queued');

    await hub.stop(); // SIGKILL
    await w1.stop();
    await sleep(2500); // longer than the lease: the restart sees an expired one

    hub = await startHub({ dataDir, env });
    C = api(hub.url, ckey);
    w2 = startWorker({ hubUrl: hub.url, key: wkey, name: 'w1b', slots: 1 });
    const [jq, jr] = await Promise.all([C.until(queued, ['done', 'failed'], 20000), C.until(running, ['done', 'failed'], 20000)]);
    assert.equal(jq.status, 'done');
    assert.equal(jq.attempts.length, 1);
    assert.equal(jr.status, 'done');
    assert.deepEqual(jr.attempts.map((a) => a.outcome), ['lost', 'ok']);
    assert.equal(site.requests.filter((r) => r.includes('which=queued')).length, 1);
    // old keys still work after restart (keys survive in the db)
    assert.equal((await C.get(queued)).status, 200);
  } finally { await w1.stop(); await w2?.stop(); await hub.stop(); await site.close(); }
});

test('AC-01.13 hub restarted while a worker survives: the job ends done once, with at most a lost + ok attempt pair', async () => {
  const site = await startSite();
  const dataDir = (await import('./harness.mjs')).tmp();
  const env = { LEASE_MS: '2000', SSRF_ALLOW_HOSTS: ALLOW };
  let hub = await startHub({ dataDir, env });
  const ckey = mkKey(hub, 'client', 'c');
  const wkey = mkKey(hub, 'worker', 'w1');
  let target = hub.url;
  const proxy = await startProxy(() => target);
  const w = startWorker({ hubUrl: proxy.url, key: wkey, name: 'w1', slots: 1 });
  try {
    const id = (await api(hub.url, ckey).submit(spec(uniq(site.url + '/slow?ms=3000&key=k13b')))).json.id;
    await waitFor(() => site.hits('key=k13b') >= 1, 10000, 'fixture hit');
    await hub.stop();
    await sleep(500);
    hub = await startHub({ dataDir, env });
    target = hub.url;
    const j = await waitFor(async () => { const g = (await api(hub.url, ckey).get(id)).json; return ['done', 'failed'].includes(g.status) ? g : null; }, 25000, 'job to finish');
    assert.equal(j.status, 'done');
    const outcomes = j.attempts.map((a) => a.outcome);
    assert.ok(outcomes.length >= 1 && outcomes.length <= 2, outcomes.join());
    assert.equal(outcomes.at(-1), 'ok');
    assert.equal(outcomes.filter((o) => o === 'ok').length, 1);
  } finally { await w.stop(); await proxy.close(); await hub.stop(); await site.close(); }
});
