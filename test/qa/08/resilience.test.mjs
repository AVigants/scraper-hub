// AC-08.4 (down/hang then recover, same insertIds), AC-08.5 (rejected row), AC-08.7 (hung BQ doesn't slow dispatch), AC-08.8 (kill + restart), retention
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, mkKey, outbox, sleep, spec, startFake, startHub, startSite, stack, uniq, until } from './harness.mjs';

test.after(cleanup);

const FLUSH = 300;
const runJobs = async (s, site, n, extra = {}) => {
  const ids = [];
  for (let i = 0; i < n; i++) ids.push((await s.c.submit(spec(site.url + uniq('/ok'), extra))).json.id);
  for (const id of ids) assert.equal((await s.c.until(id, undefined, 15_000, s.dead)).status, 'done');
  return ids;
};
const count = (f, tbl) => f.rows(tbl).length;

test('AC-08.4 500 for several flushes: rows wait, then arrive once with the same insertIds', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 2, env: { BQ_FLUSH_MS: String(FLUSH) } });
  t.after(() => s.stop());
  await until('dataset', () => f.created.has('ds:qads'), 8000, s.dead);
  f.mode = 'err500';
  await runJobs(s, site, 6);
  await until('3+ failed flush ticks with rows', () => f.inserts.filter((i) => i.mode === 'err500' && i.table === 'attempts').length >= 3, 6000, s.dead);
  assert.equal(f.stored.length, 0);
  const waiting = outbox(s.hub.dataDir, 'sent_at IS NULL');
  assert.ok(waiting.length >= 12, `${waiting.length} rows wait`);
  assert.ok(waiting.every((r) => r.failed === 0), 'a transient error must not mark rows failed');
  const t0 = Date.now();
  f.mode = 'ok';
  await until('all rows arrived', () => count(f, 'attempts') >= 6 && count(f, 'jobs') >= 6, 2 * FLUSH + 1500, s.dead);
  const took = Date.now() - t0;
  assert.ok(took <= 2 * FLUSH + 500, `rows arrived ${took} ms after recovery (2 flush intervals = ${2 * FLUSH})`);
  await sleep(2 * FLUSH + 200);
  assert.equal(count(f, 'attempts'), 6);
  assert.equal(count(f, 'jobs'), 6);
  // insertIds: unique, equal to the outbox ids, and the failed requests carried the very same ids
  const all = outbox(s.hub.dataDir);
  for (const tbl of ['attempts', 'jobs']) {
    const ids = f.ids(tbl);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...ids].sort(), all.filter((r) => r.tbl === tbl).map((r) => String(r.id)).sort());
    const failedIds = new Set(f.inserts.filter((i) => i.mode === 'err500' && i.table === tbl).flatMap((i) => i.rows.map((r) => r.insertId)));
    if (tbl === 'attempts') assert.deepEqual([...failedIds].sort(), [...ids].sort(), 'retries reuse the same insertIds');
    for (const id of failedIds) assert.ok(ids.includes(id));
  }
  assert.ok(all.filter((r) => r.tbl !== 'fleet').every((r) => r.sent_at), 'every row marked sent');
  // sent rows are never sent again
  const n = f.inserts.length;
  await sleep(3 * FLUSH);
  assert.equal(f.inserts.filter((i) => i.rows.length).length, n);
});

test('AC-08.4 a hung BigQuery (request deadline) then recovery: every row arrives once', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 2, env: { BQ_FLUSH_MS: String(FLUSH), BQ_TIMEOUT_MS: '600' } });
  t.after(() => s.stop());
  await until('dataset', () => f.created.has('ds:qads'), 8000, s.dead);
  f.mode = 'hang';
  await runJobs(s, site, 4);
  await until('a hung insert', () => f.hung.length >= 2, 8000, s.dead);
  await sleep(2 * FLUSH);
  assert.equal(f.stored.length, 0);
  f.mode = 'ok';
  await until('rows arrive', () => count(f, 'attempts') >= 4 && count(f, 'jobs') >= 4, 3000, s.dead);
  await sleep(1200);
  assert.equal(count(f, 'attempts'), 4);
  assert.equal(count(f, 'jobs'), 4);
  for (const tbl of ['attempts', 'jobs']) assert.equal(new Set(f.ids(tbl)).size, 4);
  assert.ok(f.hung.every((h) => h.closedAt), 'every hung request was given up by the hub');
});

test('AC-08.5 a rejected row is marked failed with the error, the rest of its batch is sent, later flushes go on', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 2, env: { BQ_FLUSH_MS: String(FLUSH) } });
  t.after(() => s.stop());
  await until('dataset', () => f.created.has('ds:qads'), 8000, s.dead);
  f.mode = 'err500';
  await runJobs(s, site, 4);
  await until('rows wait', () => outbox(s.hub.dataDir, "sent_at IS NULL AND tbl = 'attempts'").length >= 4 && outbox(s.hub.dataDir, "sent_at IS NULL AND tbl = 'jobs'").length >= 4, 5000, s.dead);
  const att = outbox(s.hub.dataDir, "tbl = 'attempts'");
  const second = att[1];
  let first = true;
  f.mode = ({ table }) => (first && table === 'attempts' ? ((first = false), 'reject2') : 'ok');
  const t0 = Date.now();
  await until('the batch is accounted for', () => outbox(s.hub.dataDir, "tbl = 'attempts' AND (sent_at IS NOT NULL OR failed = 1)").length === att.length, 3000, s.dead);
  assert.ok(Date.now() - t0 <= FLUSH + 800, `took ${Date.now() - t0} ms`);
  const now = outbox(s.hub.dataDir, "tbl = 'attempts'");
  const bad = now.filter((r) => r.failed === 1);
  assert.deepEqual(bad.map((r) => r.id), [second.id]);
  assert.match(bad[0].error, /invalid: field x/);
  assert.equal(bad[0].sent_at, null);
  assert.ok(now.filter((r) => r.id !== second.id).every((r) => r.sent_at && r.failed === 0));
  assert.equal(count(f, 'attempts'), 3);
  assert.ok(!f.ids('attempts').includes(String(second.id)));
  // later flushes go on
  await runJobs(s, site, 2);
  await until('later rows', () => count(f, 'attempts') >= 5 && count(f, 'jobs') >= 6, 3000, s.dead);
  await sleep(3 * FLUSH);
  // the failed row is not sent again
  assert.ok(!f.inserts.flatMap((i, k) => (k > 0 && i.mode === 'ok' && i.table === 'attempts' ? i.rows : [])).some((r) => r.insertId === String(second.id)));
  assert.equal(outbox(s.hub.dataDir, "tbl = 'attempts' AND failed = 1").length, 1);
});

test('AC-08.8 hub killed with unsent rows: they are sent within 2 flush intervals of the restart, same insertIds', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 2, env: { BQ_FLUSH_MS: String(FLUSH) } });
  t.after(() => s.stop());
  await until('dataset', () => f.created.has('ds:qads'), 8000, s.dead);
  f.mode = 'err500';
  await runJobs(s, site, 5);
  await until('rows wait', () => outbox(s.hub.dataDir, "sent_at IS NULL AND tbl = 'jobs'").length >= 5 && outbox(s.hub.dataDir, "sent_at IS NULL AND tbl = 'attempts'").length >= 5, 5000, s.dead);
  const waiting = outbox(s.hub.dataDir, 'sent_at IS NULL').filter((r) => r.tbl !== 'fleet');
  await s.workers[0].stop();
  await s.hub.kill();
  f.mode = 'ok';
  const t0 = Date.now();
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: f.env({ BQ_FLUSH_MS: String(FLUSH) }) });
  t.after(() => hub2.stop());
  await until('rows arrive', () => count(f, 'attempts') >= 5 && count(f, 'jobs') >= 5, 2 * FLUSH + 1500);
  assert.ok(Date.now() - t0 <= 2 * FLUSH + 1200, `${Date.now() - t0} ms after the restart began`);
  await sleep(2 * FLUSH);
  for (const tbl of ['attempts', 'jobs']) {
    const ids = f.ids(tbl).sort();
    assert.equal(ids.length, 5);
    assert.deepEqual(ids, waiting.filter((r) => r.tbl === tbl).map((r) => String(r.id)).sort());
  }
  // no extra rows created by the restart itself (a restart re-queues nothing here)
  assert.equal(outbox(hub2.dataDir).filter((r) => r.tbl !== 'fleet').length, waiting.length);
});

test('AC-08.7 a BigQuery that hangs does not slow dispatch; every request has its own deadline <= 10 s', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  f.mode = 'hang';
  // default BQ_TIMEOUT_MS (unset): the deadline is the product's own
  const s = await stack({ fake: f, slots: 4, env: { BQ_FLUSH_MS: '200', FLEET_EVERY_MS: '300' } });
  t.after(() => s.stop());
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push((await s.c.submit(spec(site.url + uniq('/ok?size=2000')))).json.id);
  for (const id of ids) assert.equal((await s.c.until(id, undefined, 15_000, s.dead)).status, 'done');
  const took = Date.now() - t0;
  assert.ok(took < 15_000, `20 jobs took ${took} ms`);
  // claim latency under a hung BQ, with a stub worker
  const key = mkKey(s.hub.dataDir, 'worker', 'stub');
  const post = async (path, body) => {
    const t1 = performance.now();
    const r = await fetch(s.hub.url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    const ms = performance.now() - t1;
    return { status: r.status, json: await r.json().catch(() => ({})), ms };
  };
  const exits = [{ name: 'direct', pool: 'direct', country: null, public_ip: '127.0.0.9' }];
  const n = 40;
  const cids = [];
  for (let i = 0; i < n; i++) cids.push((await s.c.submit(spec(site.url + uniq('/ok')))).json.id);
  // let the real worker stay out of it: it is slots 4 and polling; just count whatever the stub gets
  const claimMs = [];
  const mine = [];
  for (let i = 0; i < 25 && mine.length < 8; i++) {
    const c = await post('/v1/worker/claim', { free: 1, labels: ['http'], exits, version: 'stub', hold_ms: 0, stats: { slots: 1, browsers: 0, rss_bytes: 1, chromium: 0, sha: 'x' } });
    assert.equal(c.status, 200);
    claimMs.push(c.ms);
    for (const j of c.json.jobs ?? []) mine.push(j);
  }
  claimMs.sort((a, b) => a - b);
  const p95 = claimMs[Math.floor(claimMs.length * 0.95) - 1] ?? claimMs.at(-1);
  assert.ok(p95 < 50, `claim p95 ${p95} ms (${claimMs.map((x) => x.toFixed(0))})`);
  for (const j of mine) {
    const r = await post('/v1/worker/result', { attempt_id: j.attempt_id, outcome: 'ok', http_status: 200, final_url: 'http://127.0.0.2/x', scraped_at: new Date().toISOString(), error: null });
    assert.equal(r.status, 200);
    assert.ok(r.ms < 100, `result took ${r.ms} ms`);
  }
  for (const id of cids) assert.equal((await s.c.until(id, undefined, 15_000, s.dead)).status, 'done');
  // each hung request is given up by the hub within 10 s (+ slack)
  await until('a hung request closed by the hub', () => f.hung.some((h) => h.closedAt), 12_000, s.dead);
  const closed = f.hung.filter((h) => h.closedAt);
  for (const h of closed) assert.ok(h.closedAt - h.at <= 10_500, `hung request lasted ${h.closedAt - h.at} ms`);
  assert.ok(closed.some((h) => h.closedAt - h.at >= 9_000), 'the default deadline is about 10 s');
  // a hung request never blocks the hub from stopping
  const t2 = Date.now();
  await s.workers[0].stop();
  await s.hub.stop();
  assert.ok(Date.now() - t2 < 5000, `hub stop took ${Date.now() - t2} ms`);
});

test('retention: sent and failed outbox rows older than RETENTION_HOURS go, unsent rows stay', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 2, env: { BQ_FLUSH_MS: String(FLUSH), RETENTION_HOURS: '0.0008' } }); // 2.9 s
  t.after(() => s.stop());
  await until('dataset', () => f.created.has('ds:qads'), 8000, s.dead);
  await runJobs(s, site, 3);
  await until('sent', () => count(f, 'jobs') >= 3, 3000, s.dead);
  await until('sent rows deleted by retention', () => outbox(s.hub.dataDir, 'sent_at IS NOT NULL').length === 0, 20_000, s.dead);
  f.mode = 'err500';
  await runJobs(s, site, 2);
  await sleep(6000); // > 2 retention periods
  const left = outbox(s.hub.dataDir, 'sent_at IS NULL').filter((r) => r.tbl !== 'fleet');
  assert.ok(left.length >= 4, `unsent rows kept: ${left.length}`);
  f.mode = 'ok';
  await until('late rows still arrive', () => count(f, 'jobs') >= 5, 3000, s.dead);
});
