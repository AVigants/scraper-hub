// AC-04.2 .. AC-04.5 and the max_age_s:0 trap, against a real hub and worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { stack, spec, sleep } from './harness.mjs';

test('AC-04.2 identical submit within max_age_s is born done, cached, same result, no new attempt', async (t) => {
  const { site, api } = await stack(t);
  const u = `${site.url}/count?k=c2`;
  const a = await api.until((await api.submit(spec(u))).json.id);
  assert.equal(a.status, 'done');
  assert.equal(a.cached, false);
  assert.equal(a.attempts.length, 1);
  await sleep(1200);
  const r = await api.submit(spec(u));
  assert.equal(r.status, 202);
  assert.equal(r.json.status, 'done', 'the ticket answer itself says done');
  const b = (await api.get(r.json.id)).json;
  assert.equal(b.status, 'done');
  assert.equal(b.cached, true);
  assert.ok(Number.isInteger(b.age_s) || typeof b.age_s === 'number');
  assert.ok(b.age_s >= 1 && b.age_s < 10, 'age_s ' + b.age_s);
  assert.notEqual(b.id, a.id);
  assert.deepEqual(b.result, a.result);
  assert.equal(b.attempts.length, 0, 'no new attempt');
  assert.equal(site.hits('/count?k=c2'), 1);
  // with ?wait it answers 200 at once
  const t0 = Date.now();
  const w = await api.call('POST', '/v1/jobs?wait=10', spec(u));
  assert.equal(w.status, 200);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(w.json.cached, true);
  assert.equal(w.json.result.html, a.result.html);
  // fresh scrape reports cached:false / age_s 0
  assert.equal(a.age_s, 0);
  // a batch also reads the cache
  const bt = await api.call('POST', '/v1/jobs', { jobs: [spec(u), spec(u, { tags: { x: '1' } })] });
  assert.equal(bt.status, 202);
  assert.deepEqual(bt.json.tickets.map((x) => x.status), ['done', 'done']);
  assert.equal(site.hits('/count?k=c2'), 1);
});

test('AC-04.3 max_age_s:0 scrapes again and stores; max_age_s:1 against a 2 s old result misses', async (t) => {
  const { site, api } = await stack(t);
  const u = `${site.url}/count?k=c3`;
  const a = await api.until((await api.submit(spec(u))).json.id);
  assert.ok(a.result.html.includes('count-c3-1'));
  const z = await api.until((await api.submit(spec(u, { max_age_s: 0 }))).json.id);
  assert.equal(z.cached, false);
  assert.ok(z.result.html.includes('count-c3-2'));
  assert.equal(site.hits('/count?k=c3'), 2);
  const d = (await api.get((await api.submit(spec(u))).json.id)).json;
  assert.equal(d.cached, true);
  assert.ok(d.result.html.includes('count-c3-2'), 'the default submit hits the NEW result');
  await sleep(2100);
  const m = await api.until((await api.submit(spec(u, { max_age_s: 1 }))).json.id);
  assert.equal(m.cached, false, 'a 2 s old result misses at max_age_s 1');
  assert.ok(m.result.html.includes('count-c3-3'));
  assert.equal(site.hits('/count?k=c3'), 3);
});

test('AC-04.4 age is per entry: hit at T+2, miss at T+4, the miss result is served for its own 3 s; default stores 86400', async (t) => {
  const { site, api, hub } = await stack(t);
  const u = `${site.url}/count?k=c4`;
  const first = await api.until((await api.submit(spec(u, { max_age_s: 3 }))).json.id);
  const T = Date.now();
  assert.equal(first.cached, false);
  await sleep(Math.max(0, T + 2000 - Date.now()));
  const hit = (await api.get((await api.submit(spec(u, { max_age_s: 3 }))).json.id)).json;
  assert.equal(hit.cached, true, 'served at T+2');
  assert.ok(hit.result.html.includes('count-c4-1'));
  await sleep(Math.max(0, T + 4000 - Date.now()));
  const miss = await api.until((await api.submit(spec(u, { max_age_s: 3 }))).json.id);
  const T2 = Date.now();
  assert.equal(miss.cached, false, 'missed at T+4');
  assert.ok(miss.result.html.includes('count-c4-2'));
  // the miss's own result is served for its own 3 s
  const again = (await api.get((await api.submit(spec(u, { max_age_s: 3 }))).json.id)).json;
  assert.equal(again.cached, true);
  assert.ok(again.result.html.includes('count-c4-2'));
  await sleep(Math.max(0, T2 + 4000 - Date.now()));
  const m2 = await api.until((await api.submit(spec(u, { max_age_s: 3 }))).json.id);
  assert.equal(m2.cached, false);
  // per entry: a longer max_age_s on the same (old) result still reads it; an old entry is not "expired" for others
  const long = (await api.get((await api.submit(spec(u))).json.id)).json;
  assert.equal(long.cached, true, 'default max_age_s serves the newest result');
  assert.ok(long.result.html.includes('count-c4-3'));
  // age_s grows
  await sleep(1100);
  const old = (await api.get((await api.submit(spec(u))).json.id)).json;
  assert.ok(old.age_s >= 1, 'age_s ' + old.age_s);
  // stored default 86400: a 1 s old entry from the default is served at max_age_s 86400 and refused only by a small one
  const u2 = `${site.url}/count?k=c4b`;
  const dj = await api.until((await api.submit(spec(u2))).json.id);
  const db = new DatabaseSync(join(hub.dataDir, 'hub.db'), { readOnly: true });
  try { assert.equal(JSON.parse(db.prepare('SELECT spec FROM jobs WHERE id = ?').get(dj.id).spec).max_age_s, 86400); } finally { db.close(); }
  await sleep(1100);
  assert.equal((await api.until((await api.submit(spec(u2, { max_age_s: 1 }))).json.id)).cached, false);
});

test('AC-04.5 failures are never cached; an accepted 404 is', async (t) => {
  const { site, api } = await stack(t);
  const run = async (path, extra = {}) => api.until((await api.submit(spec(site.url + path, extra))).json.id);
  // http_4xx
  const a1 = await run('/status/404?k=1');
  assert.equal(a1.status, 'failed');
  const a2 = await run('/status/404?k=1');
  assert.equal(a2.cached, false);
  assert.equal(site.hits('/status/404?k=1'), 2);
  // http_5xx
  await run('/status/500?k=1'); await run('/status/500?k=1');
  assert.equal(site.hits('/status/500?k=1'), 2);
  // blocked
  const b1 = await run('/challenge?status=403&k=1');
  assert.equal(b1.status, 'failed');
  assert.equal(b1.error.class, 'blocked');
  const b2 = await run('/challenge?status=403&k=1');
  assert.equal(b2.cached, false);
  assert.equal(site.hits('/challenge?status=403&k=1'), 2);
  // timeout
  const t1 = await run('/slow?ms=1500&k=1', { wait: { timeout_ms: 200 } });
  assert.equal(t1.error?.class, 'timeout', JSON.stringify(t1));
  const t2 = await run('/slow?ms=1500&k=1', { wait: { timeout_ms: 200 } });
  assert.equal(t2.cached, false);
  assert.equal(site.hits('/slow?ms=1500&k=1'), 2);
  // accepted 404 → ok, cached
  const c1 = await run('/status/404?k=acc', { accept_status: [404] });
  assert.equal(c1.status, 'done');
  assert.equal(c1.result.http_status, 404);
  const r = await api.submit(spec(site.url + '/status/404?k=acc', { accept_status: [404] }));
  const c2 = (await api.get(r.json.id)).json;
  assert.equal(c2.cached, true);
  assert.equal(c2.result.http_status, 404);
  assert.equal(site.hits('/status/404?k=acc'), 1);
  // the same URL with the default accept_status is a different identity: it fails, and does not use the accepted one
  const c3 = await run('/status/404?k=acc');
  assert.equal(c3.status, 'failed');
  assert.equal(c3.cached, false);
});

test('trap: max_age_s:0 never deletes the old result; a failed refresh keeps it, a good one replaces it', async (t) => {
  const { site, api } = await stack(t);
  const u = `${site.url}/flip?k=trap`;
  const good = await api.until((await api.submit(spec(u))).json.id);
  assert.equal(good.status, 'done');
  assert.ok(good.result.html.includes('flip-good-trap'));
  const bad = await api.until((await api.submit(spec(u, { max_age_s: 0 }))).json.id);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.cached, false);
  // the old good capture is still there and still served
  const again = (await api.get((await api.submit(spec(u))).json.id)).json;
  assert.equal(again.cached, true, 'the good result survived the failed refresh');
  assert.ok(again.result.html.includes('flip-good-trap'));
  // the earlier ticket still shows its result
  assert.ok((await api.get(good.id)).json.result.html.includes('flip-good-trap'));
  assert.equal(site.hits('/flip?k=trap'), 2);
});

test('cache is shared across clients but each ticket is private', async (t) => {
  const { site, apis } = await stack(t, { clients: ['a', 'b'] });
  const u = `${site.url}/count?k=xc`;
  const a = await apis.a.until((await apis.a.submit(spec(u))).json.id);
  const rb = await apis.b.submit(spec(u));
  const b = (await apis.b.get(rb.json.id)).json;
  assert.equal(b.cached, true);
  assert.equal((await apis.a.get(rb.json.id)).status, 404);
  assert.equal((await apis.b.get(a.id)).status, 404);
  assert.equal(site.hits('/count?k=xc'), 1);
});
