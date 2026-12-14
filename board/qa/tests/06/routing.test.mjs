// AC-06.1 (real workers), 06.3, 06.4, 06.5, 06.10: a real hub and real workers (one http-only, one with Chromium), the exam on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, spec, uniq, sleep, wOf } from './harness.mjs';

// the worker has sent its first claim: the fleet lists its exit
const firstClaim = (S, name, ms = 8000, proc) => S.api.fleetUntil((f) => wOf(f, name)?.online && wOf(f, name).exits.length, ms, S.alive(...(proc ? [proc] : [])));
const graded = (S, name, ms, proc) => S.api.fleetUntil((f) => wOf(f, name)?.exam_at && !wOf(f, name).examining, ms, S.alive(...(proc ? [proc] : [])));

test('AC-06.1/06.3/06.5/06.4/06.10 http-only worker, then a browser worker: labels, routing, no_capable_worker, 20 mixed jobs', { timeout: 47_000 }, async (t) => {
  const S = await stack(t, { hubEnv: { EXAM_RETRY_MS: '3000' } });
  const site = S.site;
  const job = (path, extra = {}) => spec(uniq(site.url + path), extra);
  const browserJob = (path, extra = {}) => job(path, { engine: 'browser', ...extra });

  // ---- the http-only worker (a browser that cannot start): only http, within 5 s of its first claim
  const h = S.startWorker({ name: 'h', env: { CHROME_PATH: '/nonexistent' } });
  await firstClaim(S, 'h', 8000, h);
  const tFirst = Date.now();
  const f1 = await graded(S, 'h', 10000, h);
  const dh = Date.now() - tFirst;
  console.log(`# http-only worker graded ${dh} ms after its first claim`);
  assert.deepEqual(wOf(f1, 'h').labels, ['http'], 'AC-06.3 only http');
  assert.ok(wOf(f1, 'h').exam_at, 'exam time shown');
  assert.ok(dh <= 5000, `AC-06.1 http-only graded within 5 s: ${dh}`);

  // AC-06.5: a browser job while only the http-only worker is online -> failed/no_capable_worker within 1 s
  const t0 = Date.now();
  const bspec = browserJob('/b');
  const bj = await S.api.submit(bspec);
  const bg = await S.api.get(bj.json.id);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(bg.json.status, 'failed', JSON.stringify(bg.json));
  assert.equal(bg.json.error?.class, 'no_capable_worker');
  assert.equal(bj.json.status, 'failed', 'already in the submit response');
  for (const x of [browserJob('/hf', { browser: { headless: false } }), job('/r', { requires: ['x'] })]) {
    const r = await S.api.submit(x);
    assert.equal(r.json.status, 'failed', JSON.stringify(x));
    assert.equal(r.json.error?.class, 'no_capable_worker');
  }
  // a batch: the unrunnable ticket carries the error, the runnable one is queued; ?wait= on a job born failed returns at once
  const bt = await S.api.call('POST', '/v1/jobs', { jobs: [job('/bt1'), job('/bt2', { requires: ['x'] })] });
  assert.equal(bt.status, 202, bt.text);
  assert.equal(bt.json.tickets[1].status, 'failed');
  assert.equal(bt.json.tickets[1].error?.class, 'no_capable_worker');
  assert.notEqual(bt.json.tickets[0].status, 'failed');
  const tw = Date.now();
  const w = await S.api.call('POST', '/v1/jobs?wait=10', job('/w1', { requires: ['x'] }));
  assert.ok(Date.now() - tw < 1500, 'wait on a failed-at-birth job returns at once');
  assert.ok(w.status === 200 || w.status === 202, String(w.status));
  assert.equal(w.json.status, 'failed');
  // AC-06.3: http jobs do reach it, done within 5 s
  const t1 = Date.now();
  const hj = await S.api.submit(job('/h'));
  const hd = await S.api.until(hj.json.id, ['done'], 5000, S.alive(h));
  assert.ok(Date.now() - t1 < 5000);
  assert.equal((await S.api.get(hj.json.id)).json.attempts[0].worker, 'h');
  // AC-06.10: a normal job to the hub's own exam URL is refused by the worker, within 5 s
  const t2 = Date.now();
  const ex = await S.api.submit(spec(`${S.hub.url}/exam/0123456789abcdef/static`));
  assert.equal(ex.status, 202, 'the hub (SSRF allow-list of the test) accepts it: ' + ex.text);
  const exd = await S.api.until(ex.json.id, ['done', 'failed'], 5000, S.alive(h));
  assert.ok(Date.now() - t2 < 5000);
  assert.equal(exd.result?.outcome ?? exd.error?.class, 'refused', JSON.stringify(exd).slice(0, 400));
  // ... while the same worker's exam (jobs to that very origin) passed: it holds `http`, proving exam jobs reach the hub

  // ---- the browser worker
  const b = S.startWorker({ name: 'b' });
  await firstClaim(S, 'b', 8000, b);
  const tb = Date.now();
  const fb = await graded(S, 'b', 15000, b);
  const db = Date.now() - tb;
  console.log(`# browser worker graded ${db} ms after its first claim`);
  assert.deepEqual(wOf(fb, 'b').labels, ['browser', 'headful', 'http'], 'AC-06.1 browser worker earns all three');
  assert.ok(db <= 15000, `graded within 15 s: ${db}`);
  // the same browser job that failed no_capable_worker earlier now runs (a failed-at-birth job is never joined or cached)
  const again = await S.api.submit(bspec);
  assert.equal(again.json.status, 'queued', JSON.stringify(again.json));
  const againDone = await S.api.until(again.json.id, ['done'], 10000, S.alive(b));
  assert.equal(againDone.cached, false);
  assert.equal(againDone.attempts.at(-1).worker, 'b');
  // the exam allowance is for exam jobs only, also in the browser: a normal browser job to the hub is refused
  const bx = await S.api.submit(spec(`${S.hub.url}/exam/0123456789abcdef/static`, { engine: 'browser' }));
  const bxd = await S.api.until(bx.json.id, ['done', 'failed'], 8000, S.alive(b));
  assert.equal(bxd.result?.outcome ?? bxd.error?.class, 'refused', JSON.stringify(bxd).slice(0, 400));
  assert.equal(bxd.attempts[0].worker, 'b');

  // AC-06.5: browser worker online but busy -> a browser job stays queued (not failed)
  const slow = await S.api.submit(browserJob('/slow?ms=4000'));
  await S.api.until(slow.json.id, ['running'], 8000, S.alive(b));
  const q = await S.api.submit(browserJob('/queued'));
  assert.equal(q.status, 202);
  assert.equal(q.json.status, 'queued');
  await sleep(1500);
  assert.equal((await S.api.get(q.json.id)).json.status, 'queued', 'stays queued while b is busy');
  assert.equal((await S.api.get(slow.json.id)).json.status, 'running');
  await S.api.until(slow.json.id, ['done'], 15000, S.alive(b));
  await S.api.until(q.json.id, ['done'], 15000, S.alive(b));

  // AC-06.4: 20 mixed jobs, two workers online
  const mix = [];
  for (let i = 0; i < 5; i++) mix.push({ kind: 'http', spec: job(`/m${i}`) });
  for (let i = 0; i < 5; i++) mix.push({ kind: 'browser', spec: browserJob(`/m${i}`) });
  for (let i = 0; i < 5; i++) mix.push({ kind: 'headful', spec: browserJob(`/m${i}`, { browser: { headless: false } }) });
  for (let i = 0; i < 5; i++) mix.push({ kind: 'x', spec: job(`/m${i}`, { requires: ['x'] }) });
  const tm = Date.now();
  const subs = await Promise.all(mix.map((m) => S.api.submit(m.spec)));
  for (let i = 0; i < mix.length; i++) {
    assert.equal(subs[i].status, 202);
    if (mix[i].kind === 'x') {
      assert.equal(subs[i].json.status, 'failed', 'requires x fails in the submit response');
      assert.equal(subs[i].json.error?.class, 'no_capable_worker');
    }
  }
  for (let i = 0; i < mix.length; i++) {
    if (mix[i].kind === 'x') continue;
    const done = await S.api.until(subs[i].json.id, ['done', 'failed'], 60000 - (Date.now() - tm), S.alive(h, b));
    assert.equal(done.status, 'done', `${mix[i].kind} #${i}: ${JSON.stringify(done).slice(0, 300)}`);
    const w = done.attempts.at(-1).worker;
    if (mix[i].kind !== 'http') assert.equal(w, 'b', `${mix[i].kind} job misrouted to ${w}`);
    assert.ok(w === 'b' || w === 'h');
  }
  assert.ok(Date.now() - tm < 60000);
  console.log(`# 20 mixed jobs: ${Date.now() - tm} ms`);
});

test('several workers starting at once are all graded; each only its own exam', { timeout: 10_000 }, async (t) => {
  const S = await stack(t);
  const ws = ['p1', 'p2', 'p3'].map((name) => S.startWorker({ name, env: { CHROME_PATH: '/nonexistent' } }));
  const t0 = Date.now();
  const f = await S.api.fleetUntil((x) => ['p1', 'p2', 'p3'].every((n) => wOf(x, n)?.exam_at && !wOf(x, n).examining), 15000, S.alive(...ws));
  console.log(`# 3 workers graded after ${Date.now() - t0} ms`);
  for (const n of ['p1', 'p2', 'p3']) assert.deepEqual(wOf(f, n).labels, ['http']);
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => S.api.submit(spec(uniq(S.site.url + '/p')))));
  for (const r of rs) assert.equal((await S.api.until(r.json.id, ['done'], 10000, S.alive(...ws))).status, 'done');
});

test('a hub restart keeps the labels; jobs queued while no worker is online wait (no no_capable_worker)', { timeout: 10_000 }, async (t) => {
  const { startHub, api, alive } = await import('./harness.mjs');
  const net = await import('node:net');
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const S = await stack(t, { hubEnv: { PORT: String(port) } });
  const dataDir = S.hub.dataDir;
  const w = S.startWorker({ name: 'w', env: { CHROME_PATH: '/nonexistent' } });
  await S.api.fleetUntil((x) => wOf(x, 'w')?.exam_at && !wOf(x, 'w').examining, 15000, S.alive(w));
  // restart the hub on the same port and data
  await S.hub.stop();
  const hub2 = await startHub({ dataDir, env: { PORT: String(port) } });
  t.after(() => hub2.stop());
  const A = api(hub2.url, S.ckey);
  // right after boot no worker is online yet (until its next claim): a job waits instead of failing
  const j = await A.submit(spec(uniq(S.site.url + '/r')));
  assert.equal(j.status, 202);
  assert.notEqual(j.json.status, 'failed', JSON.stringify(j.json));
  const d = await A.until(j.json.id, ['done'], 15000, alive(hub2, w));
  assert.equal(d.status, 'done');
  const f = (await A.fleet()).json;
  assert.deepEqual(wOf(f, 'w').labels, ['http']);
  assert.equal(wOf(f, 'w').examining, false);
});
