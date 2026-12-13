// QA slice 05: AC-05.1 (stub part), AC-05.6, AC-05.7, AC-05.8, AC-05.11 (stub workers: exact control of exits and outcomes).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, startHub, mkKey, api, stubWorker, spec, uniq, sleep, cleanup } from './harness.mjs';

const U = (s, p) => uniq(s.site.url + p);
// claim + answer one job with `outcome`; returns the claimed job
async function run(w, outcome, ms = 4000) {
  const j = await w.next(ms);
  assert.ok(j, 'no job was handed out');
  const r = await w.result(j.attempt_id, outcome);
  assert.equal(r.json?.applied, true, r.text);
  return j;
}
const benchedOn = (f, ip, site) => f.workers.flatMap((w) => w.exits).filter((e) => e.public_ip === ip).flatMap((e) => e.benched).some((b) => b.site === site);

test('AC-05.1 fleet shows exits and public IPs within 2 s of the first claim; workers with one public_ip share a ledger row', { timeout: 4000 }, async (t) => {
  const s = await stack(t);
  const w1 = s.stub('198.51.100.7');
  s.wkeys.stub2 = mkKey(s.hub, 'worker', 'stub2');
  const w2 = stubWorker(s.hub.url, s.wkeys.stub2, '198.51.100.7');
  await w1.claim(1, 0);
  const t0 = Date.now();
  const f = await s.api.fleetUntil((f) => f.workers.some((w) => w.exits.some((e) => e.public_ip === '198.51.100.7')), 2000);
  assert.ok(Date.now() - t0 < 2000);
  const e = f.workers[0].exits[0];
  assert.deepEqual(Object.keys(e).sort(), ['benched', 'country', 'name', 'pool', 'public_ip']);
  assert.ok(Array.isArray(f.workers[0].labels) && 'in_flight' in f.workers[0] && f.queues && 'bulk' in f.queues);
  assert.equal((await api(s.hub.url, 'bad').fleet()).status, 401);
  // blocks from two workers behind one IP add up on one ledger row (A: 2 by w1, then 1 by w2)
  for (let i = 0; i < 3; i++) await s.api.submit(spec(U(s, '/static')));
  await run(w1, 'blocked');
  await run(w1, 'blocked');
  await run(w2, 'blocked');
  const f2 = await s.api.fleetUntil((x) => benchedOn(x, '198.51.100.7', '127.0.0.1'), 1000);
  assert.ok(f2);
  assert.ok(f2.workers.length === 2 && f2.workers.every((w) => benchedOn({ workers: [w] }, '198.51.100.7', '127.0.0.1')), 'both workers show the shared IP as benched');
});

test('AC-05.6 3 blocked in a row bench IP1 on A only; A goes to IP2, IP1 still serves B; an ok resets the streak', { timeout: 4000 }, async (t) => {
  const s = await stack(t, { sites: 2, hubEnv: { BENCH_MS: '600000' } });
  const [A, B] = s.sites;
  const ip1 = s.stub('198.51.100.1');
  // streak reset: block, block, ok, block, block -> not benched
  for (const o of ['blocked', 'blocked', 'ok', 'blocked', 'blocked']) {
    await s.api.submit(spec(uniq(A.url + '/static')));
    await run(ip1, o);
  }
  let f = (await s.api.fleet()).json;
  assert.ok(!benchedOn(f, '198.51.100.1', '127.0.0.1'), 'an ok between blocks must reset the streak');
  // third in a row
  await s.api.submit(spec(uniq(A.url + '/static')));
  const j = await ip1.next(3000);
  const t0 = Date.now();
  await ip1.result(j.attempt_id, 'blocked');
  f = await s.api.fleetUntil((x) => benchedOn(x, '198.51.100.1', '127.0.0.1'), 1000);
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(!benchedOn(f, '198.51.100.1', '127.0.0.2'), 'bench is for site A only');
  // a new A job: no exit left -> no_capable_worker at once (one IP only)
  const r = await s.api.submit(spec(uniq(A.url + '/static')));
  assert.equal(r.status, 202);
  assert.equal(r.json.status, 'failed');
  // IP2 comes online: A's jobs go to IP2 only, B jobs still go to IP1
  const ip2 = stubWorker(s.hub.url, (s.wkeys.s2 = mkKey(s.hub, 'worker', 's2')), '198.51.100.2');
  await ip2.claim(1, 0);
  const a2 = await s.api.submit(spec(uniq(A.url + '/static')));
  assert.equal(a2.json.status, 'queued');
  const b1 = await s.api.submit(spec(uniq(B.url + '/static')));
  assert.equal(await ip1.claim(1, 0).then((c) => c.json.jobs.length), 1, 'IP1 serves B');
  const got = await ip2.next(3000);
  assert.equal(got.job.id, a2.json.id, 'A job goes to IP2');
  assert.equal(got.exit.public_ip, '198.51.100.2');
  assert.equal((await ip1.claim(1, 0)).json.jobs.length, 0, 'IP1 gets no A job');
  assert.equal((await s.api.get(b1.json.id)).json.status, 'running');
});

test('AC-05.7 blocked -> retry on another IP within 2 s; timeout -> any exit; exhausted -> failed with all attempts; retry.on / never-retried outcomes', { timeout: 4000 }, async (t) => {
  const s = await stack(t);
  const ip1 = s.stub('198.51.100.1');
  const ip2 = stubWorker(s.hub.url, (s.wkeys.s2 = mkKey(s.hub, 'worker', 's2')), '198.51.100.2');
  await ip1.claim(1, 0);
  await ip2.claim(1, 0);
  const R = { retry: { count: 2 } };
  // blocked on IP1 -> retry only on IP2, quickly
  const sub = await s.api.submit(spec(U(s, '/static'), R));
  const first = await ip1.next(3000);
  const t0 = Date.now();
  await ip1.result(first.attempt_id, 'blocked');
  assert.equal((await ip1.claim(1, 0)).json.jobs.length, 0, 'the retry must not go back to the blocked IP');
  const second = await ip2.next(2000);
  assert.ok(second && second.job.id === sub.json.id);
  assert.ok(Date.now() - t0 < 2000, `retry started after ${Date.now() - t0} ms`);
  await ip2.result(second.attempt_id, 'ok');
  const j = await s.api.until(sub.json.id, ['done']);
  assert.deepEqual(j.attempts.map((a) => [a.exit_ip, a.outcome]), [['198.51.100.1', 'blocked'], ['198.51.100.2', 'ok']]);
  // a second block on the other IP: tried_by now has both -> ends failed / blocked at once
  const sub2 = await s.api.submit(spec(U(s, '/static'), R));
  const a = await ip1.next(3000);
  await ip1.result(a.attempt_id, 'blocked');
  const b = await ip2.next(2000);
  await ip2.result(b.attempt_id, 'blocked');
  const j2 = await s.api.until(sub2.json.id, ['failed'], 2000);
  assert.equal(j2.error?.class ?? j2.error_class, 'blocked');
  assert.equal(j2.attempts.length, 2);
  // timeout: any exit (the same one is fine); count 2 -> 3 attempts, then failed with the last outcome
  const sub3 = await s.api.submit(spec(U(s, '/static'), R));
  for (let i = 0; i < 3; i++) {
    const x = await ip1.next(3000);
    assert.ok(x, `attempt ${i + 1} not handed out`);
    await ip1.result(x.attempt_id, 'timeout');
  }
  const j3 = await s.api.until(sub3.json.id, ['failed'], 3000);
  assert.equal(j3.attempts.length, 3);
  assert.deepEqual(j3.attempts.map((x) => x.outcome), ['timeout', 'timeout', 'timeout']);
  assert.equal(j3.error?.class ?? j3.error_class, 'timeout');
  // retry.on without blocked: a block is final
  const sub4 = await s.api.submit(spec(U(s, '/static'), { retry: { count: 2, on: ['timeout'] } }));
  await run(ip2, 'blocked');
  const j4 = await s.api.until(sub4.json.id, ['failed'], 2000);
  assert.equal(j4.attempts.length, 1);
  // never retried, even when listed
  for (const outcome of ['http_4xx', 'script_error', 'refused']) {
    const sb = await s.api.submit(spec(U(s, '/static'), { retry: { count: 2, on: ['timeout', 'network', 'blocked', 'http_4xx', 'http_5xx'] } }));
    await run(ip1, outcome);
    const jj = await s.api.until(sb.json.id, ['failed'], 2000);
    assert.equal(jj.attempts.length, 1, `${outcome} must not retry`);
  }
  // network / http_5xx do retry
  for (const outcome of ['network', 'http_5xx']) {
    const sb = await s.api.submit(spec(U(s, '/static'), { retry: { count: 1 } }));
    await run(ip1, outcome);
    await run(ip1, 'ok');
    const jj = await s.api.until(sb.json.id, ['done'], 2000);
    assert.equal(jj.attempts.length, 2, `${outcome} must retry`);
  }
});

test('AC-05.8 one IP: a blocked job ends failed/blocked after one attempt within 3 s; once benched, a new job fails no_capable_worker in the submit response', { timeout: 4000 }, async (t) => {
  const s = await stack(t, { hubEnv: { BENCH_MS: '600000' } });
  const ip1 = s.stub('198.51.100.1');
  await ip1.claim(1, 0);
  const sub = await s.api.submit(spec(U(s, '/static'), { retry: { count: 2 }, deadline_s: 600 }));
  const x = await ip1.next(3000);
  const t0 = Date.now();
  await ip1.result(x.attempt_id, 'blocked');
  const j = await s.api.until(sub.json.id, ['failed'], 3000);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(j.attempts.length, 1);
  assert.equal(j.error?.class ?? j.error_class, 'blocked');
  // bench: 2 more blocks (retry 0)
  for (let i = 0; i < 2; i++) {
    await s.api.submit(spec(U(s, '/static')));
    await run(ip1, 'blocked');
  }
  const f = await s.api.fleetUntil((x) => benchedOn(x, '198.51.100.1', '127.0.0.1'), 1000);
  assert.ok(f);
  const r = await s.api.submit(spec(U(s, '/static'), { deadline_s: 600 }));
  assert.equal(r.status, 202);
  assert.equal(r.json.status, 'failed');
  assert.equal(r.json.error?.class, 'no_capable_worker', r.text);
  const g = (await s.api.get(r.json.id)).json;
  assert.equal(g.status, 'failed');
  assert.equal(g.error?.class ?? g.error_class, 'no_capable_worker');
  // batch ticket too
  const b = await s.api.call('POST', '/v1/jobs', { jobs: [spec(U(s, '/static'))] });
  assert.equal(b.status, 202, b.text);
  assert.equal(JSON.stringify(b.json).includes('no_capable_worker'), true, b.text);
  // another site is not affected
  const other = await s.api.submit(spec('http://127.0.0.2:9/static'));
  assert.equal(other.json.status, 'queued');
});

test('AC-05.11 ledger and host rules survive a hub restart (listening within 5 s); a bench expires within 1 s of its end', { timeout: 26000 }, async (t) => {
  const s = await stack(t, { hubEnv: { BENCH_MS: '4000' } });
  const ip1 = s.stub('198.51.100.1');
  await ip1.claim(1, 0);
  const put = await s.api.call('PUT', '/v1/hosts/127.0.0.1', { gap_floor_ms: 1234, max_parallel: 3, note: 'persist' });
  assert.equal(put.status, 200);
  for (let i = 0; i < 3; i++) {
    await s.api.submit(spec(U(s, '/static')));
    await run(ip1, 'blocked');
  }
  const f0 = await s.api.fleetUntil((x) => benchedOn(x, '198.51.100.1', '127.0.0.1'), 1000);
  const until = Date.parse(f0.workers[0].exits[0].benched[0].until);
  // restart on the same DATA_DIR
  await s.hub.stop();
  const t0 = Date.now();
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: { BENCH_MS: '4000' } });
  t.after(() => hub2.stop());
  assert.ok(Date.now() - t0 < 5000, `hub listening again after ${Date.now() - t0} ms`);
  const a2 = api(hub2.url, s.ckey);
  const rule = (await a2.call('GET', '/v1/hosts/127.0.0.1')).json;
  assert.deepEqual([rule.gap_floor_ms, rule.max_parallel, rule.note, rule.custom], [1234, 3, 'persist', true]);
  if (Date.now() < until - 500) {
    const sub = await a2.submit(spec(U(s, '/static')));
    assert.equal(sub.json.status, 'failed', 'bench must survive the restart (job fails at submit: only IP is benched)');
    assert.equal(sub.json.error?.class, 'no_capable_worker');
  }
  // the claim re-registers the exit (the hub forgets nothing: fleet shows it from the db) ; the bench ends within 1 s
  const w2 = stubWorker(hub2.url, s.wkeys.stub, '198.51.100.1');
  await w2.claim(1, 0);
  const wait = until + 1000 - Date.now();
  if (wait > 0) await sleep(wait);
  const f2 = (await a2.fleet()).json;
  assert.ok(!benchedOn(f2, '198.51.100.1', '127.0.0.1'), 'bench still listed 1 s after its end');
  const sub = await a2.submit(spec(U(s, '/static')));
  assert.equal(sub.json.status, 'queued', sub.text);
  const got = await w2.next(1000);
  assert.ok(got, 'after the bench ends the IP takes jobs again');
});
