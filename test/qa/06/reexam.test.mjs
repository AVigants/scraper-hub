// AC-06.6, 06.7, 06.8 (real workers): browser launch failure, network failure streak, version-triggered re-exam.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { stack, spec, uniq, sleep, wOf, chromeWrapper, tmp, startWorker } from './harness.mjs';

const firstClaim = (S, name, proc, ms = 8000) => S.api.fleetUntil((f) => wOf(f, name)?.online && wOf(f, name).exits.length, ms, S.alive(proc));
const graded = (S, name, proc, ms) => S.api.fleetUntil((f) => wOf(f, name)?.exam_at && !wOf(f, name).examining, ms, S.alive(proc));

test('AC-06.6 browser starts failing after the exam: labels go within 1 s, job re-routed for free, labels back within 15 s of the flag removal', { timeout: 96_000 }, async (t) => {
  const S = await stack(t, { hubEnv: { EXAM_RETRY_MS: '3000' } });
  const dir = tmp();
  const flag = join(dir, 'broken');
  const wrapper = chromeWrapper(dir, flag);
  const job = (path, extra = {}) => spec(uniq(S.site.url + path), { engine: 'browser', ...extra });

  // b: a healthy browser worker, kept busy so the job lands on a first
  const b = S.startWorker({ name: 'b' });
  await firstClaim(S, 'b', b);
  await graded(S, 'b', b, 15000);
  const L = await S.api.submit(job('/slow?ms=11000'));
  await S.api.until(L.json.id, ['running'], 8000, S.alive(b));

  const a = S.startWorker({ name: 'a', env: { CHROME_PATH: wrapper, BROWSER_IDLE_MS: '300' } });
  await firstClaim(S, 'a', a);
  const fa = await graded(S, 'a', a, 15000);
  assert.deepEqual(wOf(fa, 'a').labels, ['browser', 'headful', 'http']);
  await sleep(1500); // its browser idles out: the next job launches again
  writeFileSync(flag, '1');

  const J = await S.api.submit(job('/after'));
  assert.equal(J.json.status, 'queued');
  let tErr = null, tLab = null, tDone = null;
  const end = Date.now() + 40000;
  let last;
  while (Date.now() < end && !tDone) {
    S.alive(a, b)();
    const [g, f] = await Promise.all([S.api.get(J.json.id), S.api.fleet()]);
    last = g.json;
    if (!tErr && g.json.attempts.some((x) => x.outcome === 'worker_error')) tErr = Date.now();
    const lab = wOf(f.json, 'a').labels;
    if (tLab === null && !lab.includes('browser') && !lab.includes('headful')) tLab = Date.now();
    if (g.json.status === 'done') tDone = Date.now();
    if (tErr && tLab && tDone) break;
    await sleep(25);
  }
  assert.ok(tErr, 'the job hit worker_error on a: ' + JSON.stringify(last).slice(0, 500));
  assert.ok(tLab, 'a lost browser and headful');
  assert.ok(tLab - tErr <= 1000, `labels removed within 1 s of the worker_error: ${tLab - tErr} ms`);
  const jf = (await S.api.get(J.json.id)).json;
  assert.equal(jf.status, 'done', JSON.stringify(jf).slice(0, 400));
  assert.deepEqual(jf.attempts.map((x) => [x.worker, x.outcome]), [['a', 'worker_error'], ['b', 'ok']], 'free re-run on b');
  assert.ok(tDone - tErr <= 15000, `done within 15 s of the failure: ${tDone - tErr} ms`);
  let f = (await S.api.fleet()).json;
  assert.deepEqual(wOf(f, 'a').labels, ['http'], 'a keeps http: ' + JSON.stringify(wOf(f, 'a')));
  // browser jobs never go to a now; an http job does
  await S.api.until(L.json.id, ['done'], 20000, S.alive(b));
  const more = await Promise.all([1, 2, 3, 4].map(() => S.api.submit(job('/more'))));
  for (const m of more) assert.equal((await S.api.until(m.json.id, ['done'], 15000, S.alive(a, b))).attempts.at(-1).worker, 'b');
  // a re-exam runs (and fails the browser tests) while the flag exists: still only http
  await sleep(4500);
  f = (await S.api.fleet()).json;
  assert.deepEqual(wOf(f, 'a').labels, ['http']);

  // the flag goes: the browser labels come back within 15 s
  const at0 = wOf(f, 'a').exam_at;
  rmSync(flag);
  const tr = Date.now();
  f = await S.api.fleetUntil((x) => wOf(x, 'a').labels.includes('browser') && wOf(x, 'a').labels.includes('headful'), 15000, S.alive(a, b));
  console.log(`# labels back ${Date.now() - tr} ms after the flag removal`);
  assert.deepEqual(wOf(f, 'a').labels, ['browser', 'headful', 'http']);
  assert.notEqual(wOf(f, 'a').exam_at, at0);
});

test('AC-06.7 5 network failures in a row across 3 sites -> a re-exam within 5 s; 2 sites or a success in between: none', { timeout: 24_000 }, async (t) => {
  const S = await stack(t, { site: false });
  const w = S.startWorker({ name: 'w', env: { CHROME_PATH: '/nonexistent', SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3' } });
  await firstClaim(S, 'w', w);
  let f = await graded(S, 'w', w, 10000);
  let at = wOf(f, 'w').exam_at;
  assert.ok(at);
  const net = async (host, port) => {
    const r = await S.api.submit(spec(uniq(`http://${host}:${port}/`)));
    const d = await S.api.until(r.json.id, ['done', 'failed'], 10000, S.alive(w));
    assert.equal(d.attempts.at(-1).outcome, 'network', JSON.stringify(d).slice(0, 300));
  };
  const ok = async () => {
    const s = await (await import('./harness.mjs')).startSite('127.0.0.2');
    t.after(() => s.close());
    const r = await S.api.submit(spec(uniq(s.url + '/ok')));
    await S.api.until(r.json.id, ['done'], 10000, S.alive(w));
  };
  // negative 1: five failures on 2 sites
  for (const [h, p] of [['127.0.0.1', 1], ['127.0.0.2', 1], ['127.0.0.1', 2], ['127.0.0.2', 2], ['127.0.0.1', 3]]) await net(h, p);
  await sleep(2500);
  f = (await S.api.fleet()).json;
  assert.equal(wOf(f, 'w').exam_at, at, 'two sites only: no re-exam');
  assert.equal(wOf(f, 'w').examining, false);
  await ok(); // a success ends the run
  // negative 2: four failures over 3 sites, a success, then one more failure: the streak was broken
  for (const [h, p] of [['127.0.0.1', 1], ['127.0.0.2', 1], ['127.0.0.3', 1], ['127.0.0.1', 4]]) await net(h, p);
  await ok();
  await net('127.0.0.3', 2);
  await sleep(2500);
  f = (await S.api.fleet()).json;
  assert.equal(wOf(f, 'w').exam_at, at, 'a success in between: no re-exam');
  // positive: 5 in a row across 3 sites
  for (const [h, p] of [['127.0.0.1', 5], ['127.0.0.2', 5], ['127.0.0.3', 5], ['127.0.0.1', 6]]) await net(h, p);
  f = (await S.api.fleet()).json;
  assert.equal(wOf(f, 'w').exam_at, at, 'four are not enough');
  await net('127.0.0.2', 6);
  const t5 = Date.now();
  f = await S.api.fleetUntil((x) => wOf(x, 'w').exam_at !== at, 5000, S.alive(w));
  const dt = Date.now() - t5;
  console.log(`# http-only re-exam graded ${dt} ms after the 5th failure`);
  assert.ok(dt <= 5000);
  assert.deepEqual(wOf(f, 'w').labels, ['http']);
});

test('AC-06.7 (browser worker) the re-exam of a worker with Chromium starts at once and is graded within 15 s (measured 4.5 s)', { timeout: 39_000 }, async (t) => {
  const S = await stack(t, { site: false });
  const w = S.startWorker({ name: 'w', env: { SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3' } });
  await firstClaim(S, 'w', w);
  let f = await graded(S, 'w', w, 15000);
  const at = wOf(f, 'w').exam_at;
  assert.deepEqual(wOf(f, 'w').labels, ['browser', 'headful', 'http']);
  await sleep(500);
  for (const [h, p] of [['127.0.0.1', 1], ['127.0.0.2', 1], ['127.0.0.3', 1], ['127.0.0.1', 2], ['127.0.0.2', 2]]) {
    const r = await S.api.submit(spec(uniq(`http://${h}:${p}/`)));
    await S.api.until(r.json.id, ['done', 'failed'], 10000, S.alive(w));
  }
  const t5 = Date.now();
  // the re-exam of a worker with Chromium cannot finish in 5 s (its challenge page alone clears 4 s after the first hit, plus a browser launch): it must start at once and be graded within 15 s
  f = await S.api.fleetUntil((x) => wOf(x, 'w').exam_at !== at || wOf(x, 'w').examining, 2000, S.alive(w));
  console.log(`# browser re-exam started ${Date.now() - t5} ms after the 5th failure`);
  f = await S.api.fleetUntil((x) => wOf(x, 'w').exam_at !== at, 15000, S.alive(w));
  console.log(`# browser re-exam graded ${Date.now() - t5} ms after the 5th failure`);
  assert.deepEqual(wOf(f, 'w').labels, ['browser', 'headful', 'http']);
});

test('AC-06.8 a worker restarted with a new version sits an exam again and routes on the old labels until graded', { timeout: 10_000 }, async (t) => {
  const S = await stack(t);
  const w1 = S.startWorker({ name: 'w', env: { CHROME_PATH: '/nonexistent', WORKER_VERSION: 'v1' } });
  await firstClaim(S, 'w', w1);
  let f = await graded(S, 'w', w1, 10000);
  const at = wOf(f, 'w').exam_at;
  assert.equal(wOf(f, 'w').version, 'v1');
  await w1.stop();
  const w2 = S.startWorker({ name: 'w', env: { CHROME_PATH: '/nonexistent', WORKER_VERSION: 'v2' } });
  const t0 = Date.now();
  f = await S.api.fleetUntil((x) => wOf(x, 'w').version === 'v2', 8000, S.alive(w2));
  // old labels stay while the exam runs (or the exam is already over: labels are the same either way)
  assert.deepEqual(wOf(f, 'w').labels, ['http']);
  const r = await S.api.submit(spec(uniq(S.site.url + '/v')));
  assert.equal(r.json.status, 'queued', 'routable on the old labels: ' + JSON.stringify(r.json));
  await S.api.until(r.json.id, ['done'], 10000, S.alive(w2));
  f = await S.api.fleetUntil((x) => wOf(x, 'w').exam_at !== at && !wOf(x, 'w').examining, 15000, S.alive(w2));
  assert.ok(Date.now() - t0 < 15000);
  assert.deepEqual(wOf(f, 'w').labels, ['http']);
});
