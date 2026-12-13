// Edge cases around dedup: failed executions, batches over the priority cap, scale (boot rebuild, mass cancel), restart with running executions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, spec, sleep, startHub, startWorker, api as mkApi } from './harness.mjs';

const waitAll = (api, list, ms) => Promise.all(list.map((id) => api.until(id, undefined, ms)));

test('a failed execution fails every joined ticket with the same error, is not cached, and the next submit runs again', async (t) => {
  const { site, api, startWorker: sw } = await stack(t, { worker: false });
  const u = `${site.url}/status/404?k=fail`;
  const tk = [];
  for (let i = 0; i < 4; i++) tk.push((await api.submit(spec(u))).json.id);
  sw();
  const js = await waitAll(api, tk);
  for (const j of js) { assert.equal(j.status, 'failed'); assert.equal(j.error.class, 'http_4xx'); assert.equal(j.result?.outcome, 'http_4xx'); assert.equal(j.cached, false); }
  assert.equal(site.hits('/status/404?k=fail'), 1);
  const next = await api.until((await api.submit(spec(u))).json.id);
  assert.equal(next.status, 'failed');
  assert.equal(next.cached, false);
  assert.equal(site.hits('/status/404?k=fail'), 2);
});

test('a batch of identical priority items counts every ticket in the cap: items past the cap are rejected', async (t) => {
  const { site, api } = await stack(t, { worker: false, caps: { a: ['--priority-cap', '3'] } });
  const u = `${site.url}/count?k=bp`;
  const r = await api.call('POST', '/v1/jobs', { jobs: Array.from({ length: 6 }, () => spec(u, { priority: 'priority' })) });
  assert.equal(r.status, 202);
  assert.equal(r.json.tickets.length, 3);
  assert.equal(r.json.rejected.length, 3);
  assert.ok(r.json.rejected.every((x) => x.error === 'priority_full'));
});

test('a cached answer does not use up the priority cap', async (t) => {
  const { site, api } = await stack(t, { caps: { a: ['--priority-cap', '1'] } });
  const u = `${site.url}/count?k=pc`;
  await api.until((await api.submit(spec(u))).json.id);
  for (let i = 0; i < 4; i++) {
    const r = await api.submit(spec(u, { priority: 'priority' }));
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.status, 'done');
  }
});

test('hub killed while an execution with joined tickets is RUNNING: the worker result lands after restart or the lease requeues; nothing doubled', async (t) => {
  const s = await stack(t, { hubEnv: { LEASE_MS: '2000' }, worker: false });
  const { site, api } = s;
  const u = `${site.url}/slow?ms=1500&k=hk`;
  s.startWorker();
  const tk = [(await api.submit(spec(u))).json.id];
  await api.until(tk[0], ['running']);
  for (let i = 0; i < 3; i++) tk.push((await api.submit(spec(u))).json.id);
  await s.hub.stop();
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: { LEASE_MS: '2000', SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  t.after(() => hub2.stop());
  // workers know the old hub URL (random port): start a worker pointing at the new one
  const w = startWorker({ hubUrl: hub2.url, key: s.wkey, name: 'w2' });
  t.after(() => w.stop());
  const api2 = mkApi(hub2.url, s.keys.a);
  const js = await waitAll(api2, tk, 25000);
  for (const j of js) assert.equal(j.status, 'done', JSON.stringify(j));
  assert.equal(new Set(js.map((j) => j.result.html)).size, 1);
  assert.ok(site.hits('/slow?ms=1500&k=hk') <= 2, 'at most the lost run and one retry');
});

test('scale: 3000 identical queued tickets: boot rebuild is quick, one scrape, all done', async (t) => {
  const s = await stack(t, { worker: false });
  const { site, api } = s;
  const u = `${site.url}/count?k=scale`;
  const t0 = Date.now();
  const all = [];
  for (let b = 0; b < 3; b++) {
    const r = await api.call('POST', '/v1/jobs', { jobs: Array.from({ length: 1000 }, () => spec(u)) });
    assert.equal(r.status, 202);
    all.push(...r.json.tickets.map((x) => x.id));
  }
  const submitMs = Date.now() - t0;
  assert.ok(submitMs < 30000, `3000 submits took ${submitMs} ms`);
  await s.hub.stop();
  const t1 = Date.now();
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  t.after(() => hub2.stop());
  const bootMs = Date.now() - t1;
  assert.ok(bootMs < 5000, `boot with 3000 joined tickets took ${bootMs} ms`);
  const api2 = mkApi(hub2.url, s.keys.a);
  const w = startWorker({ hubUrl: hub2.url, key: s.wkey });
  t.after(() => w.stop());
  const last = await api2.until(all[2999], undefined, 30000);
  assert.equal(last.status, 'done');
  const first = await api2.until(all[0], undefined, 30000);
  assert.equal(first.status, 'done');
  assert.equal(site.hits('/count?k=scale'), 1);
  const mid = (await api2.get(all[1500])).json;
  assert.equal(mid.status, 'done');
  assert.equal(mid.result.html, first.result.html);
});

test('scale: cancelling 1000 queued identical tickets one by one (always a leader first) stays fast', async (t) => {
  const { site, api, startWorker: sw } = await stack(t, { worker: false });
  const u = `${site.url}/count?k=scalecancel`;
  const r = await api.call('POST', '/v1/jobs', { jobs: Array.from({ length: 1000 }, () => spec(u)) });
  const ids = r.json.tickets.map((x) => x.id);
  const t0 = Date.now();
  const c = await api.call('DELETE', `/v1/batches/${r.json.batch_id}`);
  assert.equal(c.json.cancelled, 1000);
  const ms = Date.now() - t0;
  assert.ok(ms < 20000, `batch cancel of 1000 identical took ${ms} ms`);
  // single cancels, oldest (leader) first, on a fresh set
  const r2 = await api.call('POST', '/v1/jobs', { jobs: Array.from({ length: 300 }, () => spec(u + '2')) });
  const t1 = Date.now();
  for (const x of r2.json.tickets) assert.equal((await api.del(x.id)).status, 200);
  assert.ok(Date.now() - t1 < 20000, `300 single cancels took ${Date.now() - t1} ms`);
  sw();
  const ctl = await api.until((await api.submit(spec(`${site.url}/count?k=ctl`))).json.id);
  assert.equal(ctl.status, 'done');
  await sleep(300);
  assert.equal(site.requests.filter((q) => q.includes('scalecancel')).length, 0);
  void ids;
});
