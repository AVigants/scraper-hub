// AC-08.1 (off = silent), AC-08.2 (rows and fields), AC-08.3 (dataset + tables, idempotent boot)
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, outbox, sleep, spec, startFake, startSite, stack, uniq, until } from './harness.mjs';

test.after(cleanup);

test('AC-08.1 BQ_PROJECT unset: outbox empty, no request to the fake, scraping works', { timeout: 30_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ env: { BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, BQ_DATASET: 'x', BQ_LOCATION: 'EU', BQ_FLUSH_MS: '100', FLEET_EVERY_MS: '200', GOOGLE_APPLICATION_CREDENTIALS: f.saKeyFile } });
  t.after(() => s.stop());
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await s.c.submit(spec(site.url + uniq('/ok')))).json.id);
  for (const id of ids) assert.equal((await s.c.until(id, undefined, 10_000, s.dead)).status, 'done');
  await sleep(1500); // several flush and fleet ticks
  assert.equal(f.requests.length, 0, 'BQ API got requests');
  assert.equal(f.tokenReqs.length, 0, 'token endpoint got requests');
  assert.equal(outbox(s.hub.dataDir).length, 0, 'outbox not empty');
});

test('AC-08.2 / AC-08.3 five tickets: 5 attempts + 5 jobs rows, fields match; tables partitioned + clustered; second boot creates nothing', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, slots: 1, env: { BQ_FLUSH_MS: '300' } });
  t.after(() => s.stop());
  await until('worker online + dataset created', () => f.created.has('ds:qads'), 8000, s.dead);
  const mk = (path, extra = {}) => spec(site.url + path, extra);
  const done = async (r) => (await s.c.until(r.json.id, undefined, 15_000, s.dead));
  const pa = uniq('/ok');
  const a = await s.c.submit(mk(pa, { tags: { proj: 'ducky' }, client_ref: 'a' }));
  const A = await done(a);
  const bs = await s.c.submit(mk(uniq('/ok')));
  const b = await done(bs);
  const cs = await s.c.submit(mk(uniq('/flaky?key=' + Date.now()), { retry: { count: 1 } }));
  const c = await done(cs);
  const ds = await s.c.submit(mk(uniq('/ok?size=5000'), { request: { headers: { 'x-secret-hdr': 'HDRSECRET123' }, cookies: [{ name: 'sid', value: 'COOKIESECRET456', domain: '127.0.0.2', path: '/' }] }, tags: { k: 'v' } }));
  const d = await done(ds);
  // the repeat of `a` -> cache
  const e = await s.c.submit(mk(pa, { tags: { proj: 'ducky' } }));
  const E = await done(e);
  const lastDone = Date.now();
  assert.deepEqual([A.status, b.status, c.status, d.status, E.status], ['done', 'done', 'done', 'done', 'done']);
  const attempts = await until('5 attempts rows', () => f.rows('attempts').length >= 5 && f.rows('attempts'), 5000, s.dead).catch((e) => {
    throw new Error(e.message + ' ' + JSON.stringify({ att: f.rows('attempts').length, jobs: f.rows('jobs').length, ob: outbox(s.hub.dataDir).map((r) => [r.tbl, r.sent_at, r.failed]) }));
  });
  const jobs = await until('5 jobs rows', () => f.rows('jobs').length >= 5 && f.rows('jobs'), 5000, s.dead);
  assert.ok(Date.now() - lastDone < 5000);
  await sleep(800);
  assert.equal(f.rows('attempts').length, 5, JSON.stringify(f.rows('attempts').map((r) => [r.job, r.n, r.outcome])));
  assert.equal(f.rows('jobs').length, 5);
  assert.equal(new Set(f.ids('attempts')).size, 5);
  assert.equal(new Set(f.ids('jobs')).size, 5);
  assert.ok(f.inserts.every((i) => i.skipInvalidRows === true));

  // --- jobs rows
  const J = (id) => jobs.find((r) => r.ticket === id);
  const ids = [a, bs, cs, ds, e].map((x) => x.json.id);
  assert.deepEqual(new Set(jobs.map((r) => r.ticket)), new Set(ids));
  for (const r of jobs) {
    assert.equal(r.client, 'qa');
    assert.equal(r.lane, 'bulk');
    assert.equal(r.site, '127.0.0.2');
    assert.equal(r.outcome, 'ok');
    assert.ok(Number.isFinite(Date.parse(r.ts)), 'ts ' + r.ts);
    assert.ok(Number.isInteger(r.ms) && r.ms >= 0, 'ms ' + r.ms);
  }
  assert.equal(J(e.json.id).cached, true);
  assert.equal(J(e.json.id).attempts, 0);
  for (const x of [a, bs, cs, ds]) assert.equal(J(x.json.id).cached, false);
  assert.equal(J(a.json.id).attempts, 1);
  assert.equal(J(cs.json.id).attempts, 2, 'the retried job has 2 attempts');
  assert.deepEqual(JSON.parse(J(ds.json.id).tags), { k: 'v' });
  assert.deepEqual(JSON.parse(J(a.json.id).tags), { proj: 'ducky' });

  // --- attempts rows
  const forJob = (id) => attempts.filter((r) => r.job === id).sort((x, y) => x.n - y.n);
  assert.equal(attempts.some((r) => r.job === e.json.id), false, 'cached ticket has no attempt row');
  const cc = forJob(cs.json.id);
  assert.equal(cc.length, 2);
  assert.deepEqual(cc.map((r) => r.n), [1, 2]);
  assert.equal(cc[0].http_status, 503);
  assert.notEqual(cc[0].outcome, 'ok');
  assert.ok(cc[0].error, 'failed attempt carries its error');
  assert.equal(cc[1].http_status, 200);
  assert.equal(cc[1].outcome, 'ok');
  for (const r of attempts) {
    assert.equal(r.client, 'qa');
    assert.equal(r.lane, 'bulk');
    assert.equal(r.site, '127.0.0.2');
    assert.match(r.url, /^http:\/\/127\.0\.0\.2:\d+\//);
    assert.equal(r.worker, 'w1');
    assert.equal(r.exit, 'direct');
    assert.equal(r.engine, 'http');
    assert.equal(r.worker_sha, 'qa08sha');
    for (const k of ['queue_ms', 'nav_ms', 'total_ms']) assert.ok(Number.isFinite(r[k]) && r[k] >= 0, `${k} ${r[k]}`);
    assert.ok(r.total_ms >= r.nav_ms);
    assert.ok(r.bytes > 0, 'bytes ' + r.bytes);
    assert.ok(Number.isFinite(Date.parse(r.ts)));
    assert.ok('exit_ip' in r || r.exit_ip === undefined);
  }
  const dd = forJob(ds.json.id)[0];
  assert.ok(dd.bytes >= 5000, 'bytes of the 5 KB page: ' + dd.bytes);
  assert.deepEqual(JSON.parse(dd.tags), { k: 'v' });

  // --- nothing secret leaves the machine
  const wire = JSON.stringify([f.stored, f.requests.map((r) => r.body)]);
  for (const bad of ['HDRSECRET123', 'COOKIESECRET456', 'x-secret-hdr', 'sid']) assert.ok(!wire.includes(bad), `exported rows contain ${bad}`);
  const cols = Object.fromEntries(Object.entries(f.tables).map(([k, v]) => [k, v.schema.fields.map((x) => x.name)]));
  for (const tbl of ['attempts', 'jobs']) for (const r of f.rows(tbl)) for (const k of Object.keys(r)) assert.ok(cols[tbl].includes(k), `${tbl} row has a key ${k} that is not a column`);
  const ob = JSON.stringify(outbox(s.hub.dataDir));
  for (const bad of ['HDRSECRET123', 'COOKIESECRET456']) assert.ok(!ob.includes(bad), `outbox contains ${bad}`);
  assert.ok(!s.hub.out().includes('COOKIESECRET456'));

  // --- AC-08.3: dataset + tables
  assert.equal(f.dataset.datasetReference.projectId, 'qa-proj');
  assert.equal(f.dataset.location, 'EU');
  assert.deepEqual(Object.keys(f.tables).sort(), ['attempts', 'fleet', 'jobs']);
  const want = { attempts: ['site', 'worker'], jobs: ['client', 'site'], fleet: ['worker'] };
  for (const [name, tb] of Object.entries(f.tables)) {
    assert.deepEqual(tb.timePartitioning, { type: 'DAY', field: 'ts' }, name);
    assert.deepEqual(tb.clustering.fields, want[name], name);
    assert.ok(tb.schema.fields.some((x) => x.name === 'ts' && x.type === 'TIMESTAMP'), name + ' ts');
  }
  // blueprint columns present
  const need = {
    attempts: ['job', 'n', 'client', 'lane', 'site', 'url', 'worker', 'exit', 'exit_ip', 'engine', 'headless', 'outcome', 'http_status', 'error', 'queue_ms', 'nav_ms', 'challenge_ms', 'script_ms', 'total_ms', 'bytes', 'worker_sha', 'tags'],
    jobs: ['batch', 'client', 'lane', 'site', 'outcome', 'cached', 'attempts', 'worker_errors', 'ms', 'tags'],
    fleet: ['kind', 'worker', 'version', 'slots', 'busy', 'browsers', 'rss_bytes', 'chromium', 'queued_priority', 'queued_bulk', 'oldest_queued_s', 'workers_online'],
  };
  for (const [tb, cs] of Object.entries(need)) for (const c of cs) assert.ok(cols[tb].includes(c), `${tb}.${c} missing`);

  // --- second boot: nothing new created, nothing resent
  const createdBefore = new Set(f.created);
  const insertsBefore = f.inserts.length;
  const reqBefore = f.requests.length;
  await s.workers[0].stop();
  await s.hub.stop();
  const { startHub } = await import('./harness.mjs');
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: f.env({ BQ_FLUSH_MS: '300' }) });
  t.after(() => hub2.stop());
  await until('second boot posted its create requests', () => f.requests.slice(reqBefore).filter((r) => r.method === 'POST' && /\/(datasets|tables)$/.test(r.path)).length >= 4, 6000);
  await sleep(900);
  assert.deepEqual(new Set(f.created), createdBefore);
  assert.equal(f.inserts.length, insertsBefore, 'sent rows were sent again after a restart');
  assert.equal(f.rows('attempts').length, 5);
  assert.equal(f.rows('jobs').length, 5);
});
