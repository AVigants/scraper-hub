// QA slice 05: AC-05.2 .. AC-05.5, AC-05.9 (real hub + real workers, pacing measured at the fixture).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, startEcho, spec, uniq, sleep, gaps, workersUp } from './harness.mjs';

const gapOpts = (ms) => ({ pacing: { gap_ms: [ms, ms] } });
const doneAll = (api, ids, ms) => Promise.all(ids.map((id) => api.until(id, ['done', 'failed'], ms)));

// warm-up: one finished job so later timings don't include worker boot
async function warm(s, n = 1) {
  const j = await s.api.submit(spec(uniq(s.site.url + '/static?warm=' + n)));
  await s.api.until(j.json.id, ['done'], 8000);
}

test('AC-05.2 one worker SLOTS=4: site A starts >= 1000 ms apart, never 2 in flight, site B alongside, 6 jobs within 8 s', { timeout: 19000 }, async (t) => {
  const s = await stack(t, { sites: 2 });
  const [A, B] = s.sites;
  const echo = await startEcho({ default: '203.0.113.1' });
  t.after(() => echo.close());
  s.startWorker({ slots: 4, ipUrl: echo.url('x') });
  await workersUp(s.api, 1);
  await warm(s);
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await s.api.submit(spec(uniq(A.url + '/static?a=' + i + '&ms=20'), gapOpts(1000)))).json.id);
  const bIds = [];
  for (let i = 0; i < 3; i++) bIds.push((await s.api.submit(spec(uniq(B.url + '/static?b=' + i), gapOpts(0)))).json.id);
  await doneAll(s.api, bIds, 3000);
  assert.ok(Date.now() - t0 < 2500, `B jobs took ${Date.now() - t0} ms: they must run alongside A's gap`);
  await doneAll(s.api, ids, 8000);
  const total = Date.now() - t0;
  assert.ok(total < 8000, `6 jobs took ${total} ms`);
  const at = A.times('a=').slice(-6);
  assert.equal(at.length, 6);
  for (const g of gaps(at)) assert.ok(g >= 850, `A starts ${g} ms apart (< 850): ${gaps(at)}`);
  assert.equal(A.maxInflight, 1);
});

test('AC-05.2b max_parallel 1 by default: a slow job holds the slot even with gap 0 (never 2 in flight)', { timeout: 9000 }, async (t) => {
  const s = await stack(t, { sites: 1 });
  s.startWorker({ slots: 4 });
  await sleep(500);
  await warm(s);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await s.api.submit(spec(uniq(s.site.url + '/static?hold=' + i + '&ms=500'), gapOpts(0)))).json.id);
  const t0 = Date.now();
  await doneAll(s.api, ids, 8000);
  assert.equal(s.site.maxInflight, 1);
  assert.ok(Date.now() - t0 >= 1400, 'three 500 ms jobs on one IP must run one after the other');
});

test('AC-05.3 two IPs: A starts alternate between them, each IP keeps its own gap, 6 jobs within 5 s', { timeout: 13000 }, async (t) => {
  const s = await stack(t, { sites: 1 });
  const echo = await startEcho({ w1: '203.0.113.1', w2: '203.0.113.2' });
  t.after(() => echo.close());
  s.startWorker({ name: 'w1', slots: 2, ipUrl: echo.url('w1') });
  s.startWorker({ name: 'w2', slots: 2, ipUrl: echo.url('w2') });
  await workersUp(s.api, 2);
  await warm(s);
  await sleep(1100); // the warm-up's gap on one IP is over
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await s.api.submit(spec(uniq(s.site.url + '/static?c=' + i + '&ms=20'), gapOpts(1000)))).json.id);
  const js = await doneAll(s.api, ids, 5000);
  const total = Date.now() - t0;
  assert.ok(total < 5000, `6 jobs took ${total} ms`);
  const ips = js.map((j) => j.attempts[0].exit_ip);
  const by = Object.groupBy(js.map((j, i) => ({ ip: ips[i], i })), (x) => x.ip);
  assert.equal(Object.keys(by).length, 2, `both IPs must run jobs: ${ips}`);
  const times = s.site.times('c=');
  // map job index -> fixture time via the n= query
  const timeOf = (i) => s.site.starts.find((x) => x.path.includes('c=' + i + '&')).t;
  for (const ip of Object.keys(by)) {
    const ts = by[ip].map((x) => timeOf(x.i)).sort((a, b) => a - b);
    for (const g of gaps(ts)) assert.ok(g >= 850, `IP ${ip} starts ${g} ms apart`);
    assert.equal(ts.length, 3, `each IP takes 3 of 6: ${ips}`);
  }
  assert.ok(times.length === 6);
});

test('AC-05.4 two workers sharing one IP: no two A starts within the gap, 4 jobs within 6 s', { timeout: 16000 }, async (t) => {
  const s = await stack(t, { sites: 1 });
  const echo = await startEcho({ default: '203.0.113.9' });
  t.after(() => echo.close());
  s.startWorker({ name: 'w1', slots: 2, ipUrl: echo.url('x') });
  s.startWorker({ name: 'w2', slots: 2, ipUrl: echo.url('x') });
  await workersUp(s.api, 2);
  await warm(s);
  await sleep(1100);
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await s.api.submit(spec(uniq(s.site.url + '/static?d=' + i + '&ms=20'), gapOpts(1000)))).json.id);
  const js = await doneAll(s.api, ids, 6000);
  assert.ok(Date.now() - t0 < 6000);
  const at = s.site.times('d=');
  assert.equal(at.length, 4);
  for (const g of gaps(at)) assert.ok(g >= 850, `starts ${g} ms apart: ${gaps(at)}`);
  const f = (await s.api.fleet()).json;
  assert.equal(new Set(f.workers.flatMap((w) => w.exits.map((e) => e.public_ip))).size, 1);
  assert.ok(js.every((j) => j.attempts[0].exit_ip === '203.0.113.9'));
});

test('AC-05.5 host rule: gap_floor_ms beats a smaller job gap, max_parallel 2 lets 2 run per IP, DELETE restores the defaults', { timeout: 38000 }, async (t) => {
  const s = await stack(t, { sites: 1 });
  s.startWorker({ slots: 4 });
  await sleep(500);
  await warm(s);
  const host = '127.0.0.1';
  // validation + reading
  assert.equal((await s.api.call('PUT', `/v1/hosts/${host}`, { gap_floor_ms: -1 })).status, 400);
  const g0 = await s.api.call('GET', `/v1/hosts/${host}`);
  assert.equal(g0.json.custom, false);
  assert.equal(g0.json.max_parallel, 1);
  // floor 3000 vs gap [1000, 2000]
  const p = await s.api.call('PUT', `/v1/hosts/${host}`, { gap_floor_ms: 3000, note: 'qa' });
  assert.equal(p.status, 200);
  assert.equal(p.json.gap_floor_ms, 3000);
  await sleep(100);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await s.api.submit(spec(uniq(s.site.url + '/static?f=' + i), { pacing: { gap_ms: [1000, 2000] } }))).json.id);
  await doneAll(s.api, ids, 12000);
  const at = s.site.times('f=');
  for (const g of gaps(at)) assert.ok(g >= 2850, `with floor 3000 starts were ${g} ms apart`);
  // max_parallel 2
  await s.api.call('PUT', `/v1/hosts/${host}`, { gap_floor_ms: 0, max_parallel: 2 });
  s.site.maxInflight = 0;
  const ids2 = [];
  for (let i = 0; i < 4; i++) ids2.push((await s.api.submit(spec(uniq(s.site.url + '/static?m=' + i + '&ms=600'), gapOpts(0)))).json.id);
  await doneAll(s.api, ids2, 8000);
  assert.equal(s.site.maxInflight, 2, `max_parallel 2 -> maxInflight ${s.site.maxInflight}`);
  // DELETE restores
  const d = await s.api.call('DELETE', `/v1/hosts/${host}`);
  assert.equal(d.status, 200);
  assert.equal(d.json.custom, false);
  assert.equal((await s.api.call('GET', `/v1/hosts/${host}`)).json.max_parallel, 1);
  s.site.maxInflight = 0;
  const ids3 = [];
  for (let i = 0; i < 3; i++) ids3.push((await s.api.submit(spec(uniq(s.site.url + '/static?r=' + i + '&ms=300'), gapOpts(0)))).json.id);
  await doneAll(s.api, ids3, 8000);
  assert.equal(s.site.maxInflight, 1, 'defaults back: one in flight');
});

test('AC-05.9 a priority job for a site in its gap starts when the gap ends (+-100 ms), before bulk jobs of that site', { timeout: 13000 }, async (t) => {
  const s = await stack(t, { sites: 1 });
  s.startWorker({ slots: 4 });
  await sleep(500);
  await warm(s);
  await sleep(1100);
  const j0 = await s.api.submit(spec(uniq(s.site.url + '/static?first=1'), gapOpts(1500)));
  await s.api.until(j0.json.id, ['done'], 5000);
  const t0 = s.site.times('first=1')[0];
  const bulk = [];
  for (let i = 0; i < 3; i++) bulk.push((await s.api.submit(spec(uniq(s.site.url + '/static?bulk=' + i), gapOpts(0)))).json.id);
  const pr = await s.api.submit(spec(uniq(s.site.url + '/static?prio=1'), { priority: 'priority', ...gapOpts(0) }));
  assert.equal(pr.status, 202, pr.text);
  await doneAll(s.api, [pr.json.id, ...bulk], 8000);
  const tp = s.site.times('prio=1')[0];
  assert.ok(Math.abs(tp - (t0 + 1500)) <= 100, `priority started ${tp - t0} ms after the first start (want 1500 +-100)`);
  for (const b of s.site.times('bulk=')) assert.ok(b > tp, 'bulk job started before the priority job');
});
