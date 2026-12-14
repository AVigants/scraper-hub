// AC-06.1 (stub part), 06.2, 06.8 and the labels/exam rules, with stub workers (no browser): the stub fetches the exam pages itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { stack, stubWorker, render, spec, uniq, sleep, wOf, mkKey } from './harness.mjs';

const TESTS = ['static', 'b-js', 'b-delayed', 'b-redirect', 'b-status', 'h-js', 'h-challenge', 'h-echo'];
const nameOf = (j) => new URL(j.job.spec.url).pathname.split('/').pop();
const tokenOf = (j) => new URL(j.job.spec.url).pathname.split('/')[2];

// sit an exam: answer every exam job (pages fetched now) or the replayed html of an earlier exam; `fail` = test names answered `network`
async function sit(stub, jobs, { replay, fail = [] } = {}) {
  const seen = {};
  await Promise.all(jobs.map(async (j) => {
    const nm = nameOf(j);
    if (fail.includes(nm)) return stub.result(j.attempt_id, 'network');
    const r = await render(j.job.spec);
    seen[nm] = r.html;
    const html = replay?.[nm] ?? r.html;
    const x = await stub.result(j.attempt_id, 'ok', { http_status: r.http_status, html });
    assert.equal(x.status, 200, x.text);
  }));
  return seen;
}
const exam = (c) => c.jobs.filter((j) => j.exam_origin);
const roDb = (hub) => new DatabaseSync(join(hub.dataDir, 'hub.db'), { readOnly: true });

test('AC-06.1/06.2 fresh worker: only exam jobs until graded; declared labels ignored; exam jobs pinned, uncached; nonces per exam; replay fails', { timeout: 27_000 }, async (t) => {
  const S = await stack(t);
  const key = mkKey(S.hub, 'worker', 'stub');
  const stub = stubWorker(S.hub.url, key);
  // a normal job queued before the worker ever claims: no worker online -> it waits
  const normal = await S.api.submit(spec(uniq(S.site.url + '/x')));
  assert.equal(normal.status, 202);
  assert.equal(normal.json.status, 'queued', JSON.stringify(normal.json));
  const first = await stub.claim(8, 0);
  assert.equal(first.status, 200, first.text);
  const ex1 = exam(first.json);
  assert.deepEqual(ex1.map(nameOf).sort(), [...TESTS].sort(), 'all 8 exam tests in the first claim');
  assert.equal(first.json.jobs.length, ex1.length, 'ONLY exam jobs before grading');
  assert.ok(ex1.every((j) => j.exam_origin === new URL(j.job.spec.url).origin));
  assert.ok(ex1.every((j) => j.job.spec.max_age_s === 0), 'max_age_s 0');
  let f = await S.api.fleetUntil((x) => wOf(x, 'stub'), 2000);
  assert.deepEqual(wOf(f, 'stub').labels, [], 'declared labels ignored: no labels before the exam: ' + JSON.stringify(wOf(f, 'stub')));
  assert.equal(wOf(f, 'stub').exam_at, null);
  // a second claim during the exam still gets nothing normal
  const mid = await stub.claim(8, 0);
  assert.equal(mid.json.jobs.length, 0, 'ungraded worker gets no normal job: ' + JSON.stringify(mid.json));
  // nonces differ per test
  const t0 = Date.now();
  const pages1 = await sit(stub, ex1);
  f = await S.api.fleetUntil((x) => wOf(x, 'stub').exam_at, 2000);
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http']);
  assert.ok(Date.now() - t0 < 5000);
  const nonces = Object.values(pages1).map((h) => h.match(/[0-9a-f]{24}/)?.[0]);
  assert.equal(new Set(nonces).size, nonces.length, 'a distinct nonce per test: ' + nonces);
  // the exam jobs: lane exam, never in the results/cache tables, no client
  const db = roDb(S.hub);
  const rows = db.prepare("SELECT lane, status, result_id, cached, client_id, labels FROM jobs WHERE lane = 'exam'").all();
  assert.equal(rows.length, 8);
  for (const r of rows) {
    assert.equal(r.status, 'done');
    assert.equal(r.labels, `worker:1`, 'pinned to the worker');
  }
  assert.equal(db.prepare('SELECT COUNT(*) c FROM results WHERE identity IS NOT NULL').get().c, 0, 'exam wrote nothing the cache can find');
  // exam jobs are not the clients': no read, no cancel
  const examIds = db.prepare("SELECT id FROM jobs WHERE lane = 'exam'").all().map((r) => r.id);
  db.close();
  assert.equal((await S.api.get(examIds[0])).status, 404, 'a client cannot read an exam job');
  assert.equal((await S.api.call('DELETE', `/v1/jobs/${examIds[0]}`)).status, 404, 'a client cannot cancel an exam job');
  // the pages die with the exam
  const old = await fetch(ex1[0].job.spec.url);
  assert.equal(old.status, 404, 'a graded exam page is gone');
  // the normal job now goes to the graded worker
  const got = await stub.claim(1, 0);
  assert.equal(got.json.jobs.length, 1);
  assert.ok(!got.json.jobs[0].exam_origin);
  await stub.result(got.json.jobs[0].attempt_id, 'ok', { html: '<p>ok</p>' });
  await S.api.until(normal.json.id, ['done'], 5000);

  // re-exam (new version): new token, new nonces; replaying the old answers fails the static test -> no labels at all
  stub.version = 'stub2';
  const c2 = await stub.claim(8, 0);
  const ex2 = exam(c2.json);
  assert.equal(ex2.length, 8, 'a new version triggers an exam: ' + JSON.stringify(c2.json).slice(0, 300));
  assert.notEqual(tokenOf(ex2[0]), tokenOf(ex1[0]));
  const pages2 = await sit(stub, ex2, { replay: pages1 });
  f = await S.api.fleetUntil((x) => !wOf(x, 'stub').examining, 3000);
  assert.deepEqual(wOf(f, 'stub').labels, [], 'replayed answers earn nothing');
  for (const k of TESTS) assert.notEqual(pages1[k], pages2[k], `${k}: nonce differs between exams`);
  // a worker without labels gets only exam jobs: a normal job stays queued ... and no_capable_worker is not applied (it counts as capable only while ungraded; graded and empty => none)
  const n2 = await S.api.submit(spec(uniq(S.site.url + '/y')));
  assert.equal(n2.json.status, 'failed', 'graded worker without http: no capable worker: ' + JSON.stringify(n2.json));
  assert.equal(n2.json.error?.class, 'no_capable_worker');
});

test('AC-06.1 a worker failing the static exam gets no labels; a failed browser test costs only the browser label', { timeout: 25_000 }, async (t) => {
  const S = await stack(t);
  const stub = stubWorker(S.hub.url, mkKey(S.hub, 'worker', 'stub'));
  let c = await stub.claim(8, 0);
  await sit(stub, exam(c.json), { fail: ['static'] });
  let f = await S.api.fleetUntil((x) => wOf(x, 'stub')?.exam_at, 3000);
  assert.deepEqual(wOf(f, 'stub').labels, []);
  // it keeps getting only exam jobs (a retry exam within seconds): its normal job never reaches it
  const j = await S.api.submit(spec(uniq(S.site.url + '/z')));
  assert.equal(j.json.status, 'failed', 'graded, no labels: ' + JSON.stringify(j.json));
  const next = await stub.next(8000);
  assert.ok(next && next.jobs.every((x) => x.exam_origin), 'only exam jobs');
  await sit(stub, exam(next), { fail: ['b-delayed', 'h-challenge'] });
  f = await S.api.fleetUntil((x) => wOf(x, 'stub').labels.length > 0 && !wOf(x, 'stub').examining, 4000);
  assert.deepEqual(wOf(f, 'stub').labels, ['http'], 'browser failed (b-delayed) and headful failed (h-challenge)');
});

test('AC-06.8 re-exam on a new version and on the period keeps routing on the old labels until graded', { timeout: 54_000 }, async (t) => {
  const S = await stack(t, { hubEnv: { EXAM_EVERY_MS: '4000' } });
  const stub = stubWorker(S.hub.url, mkKey(S.hub, 'worker', 'stub'));
  await sit(stub, exam((await stub.claim(8, 0)).json));
  let f = await S.api.fleetUntil((x) => wOf(x, 'stub')?.exam_at, 3000);
  const at1 = wOf(f, 'stub').exam_at;
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http']);
  // new version -> exam starts; a browser job submitted now still routes to the (old-label) worker
  stub.version = 'stub2';
  const c = await stub.claim(0, 0); // free 0: starts the exam without taking normal jobs
  const bj = await S.api.submit(spec(uniq(S.site.url + '/b'), { engine: 'browser' }));
  assert.equal(bj.status, 202);
  assert.equal(bj.json.status, 'queued', 'not no_capable_worker: ' + JSON.stringify(bj.json));
  f = await S.api.fleetUntil((x) => wOf(x, 'stub').examining, 2000);
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http'], 'old labels during the re-exam');
  const c2 = await stub.claim(8, 0);
  const ex = exam(c2.json);
  assert.equal(ex.length, 8, 'the exam jobs: ' + JSON.stringify(c2.json).slice(0, 200));
  const normal = c2.json.jobs.filter((j) => !j.exam_origin);
  assert.equal(normal.length, 1, 'the browser job was routed during the re-exam');
  await sit(stub, ex);
  await stub.result(normal[0].attempt_id, 'ok', { html: 'x' });
  f = await S.api.fleetUntil((x) => !wOf(x, 'stub').examining && wOf(x, 'stub').exam_at !== at1, 3000);
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http']);
  await S.api.until(bj.json.id, ['done'], 3000);
  // the period (4 s): the worker keeps claiming; a re-exam starts by itself
  const at2 = wOf(f, 'stub').exam_at;
  let started;
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const cc = await stub.claim(8, 0);
    if (exam(cc.json).length) { started = cc; break; }
    await sleep(300);
  }
  assert.ok(started, 'a periodic exam within 12 s of EXAM_EVERY_MS=4000');
  f = (await S.api.fleet()).json;
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http'], 'old labels while the periodic exam runs');
  await sit(stub, exam(started.json));
  f = await S.api.fleetUntil((x) => wOf(x, 'stub').exam_at !== at2 && !wOf(x, 'stub').examining, 3000);
  assert.deepEqual(wOf(f, 'stub').labels, ['browser', 'headful', 'http']);
});

test('exam never fails a worker for a job it ran: exam jobs are invisible to clients and `/exam` of a made-up token is 404', { timeout: 10_000 }, async (t) => {
  const S = await stack(t);
  for (const p of ['/exam/nope/static', '/exam/aaaaaaaaaaaaaaaaaaaaaaaa/b-js', '/exam/x/y']) assert.equal((await fetch(S.hub.url + p)).status, 404, p);
  assert.equal((await S.api.call('GET', '/v1/jobs/01ARZ3NDEKTSV4RRFFQ69G5FAV')).status, 404);
});
