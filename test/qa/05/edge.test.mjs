// QA slice 05: edge cases around exits, ledger, leases and host rules (stub workers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, mkKey, stubWorker, spec, uniq, sleep } from './harness.mjs';

const U = (s, p) => uniq(s.site.url + p);
async function run(w, outcome, ms = 4000) {
  const j = await w.next(ms);
  assert.ok(j, 'no job was handed out');
  const r = await w.result(j.attempt_id, outcome);
  assert.equal(r.json?.applied, true, r.text);
  return j;
}
const benchedOn = (f, ip, site) => f.workers.flatMap((w) => w.exits).filter((e) => e.public_ip === ip).flatMap((e) => e.benched).some((b) => b.site === site);

test('retry after a block fails at once when every other online exit is benched on the site', { timeout: 5000 }, async (t) => {
  const s = await stack(t, { hubEnv: { BENCH_MS: '600000' } });
  const ip1 = s.stub('198.51.100.1');
  const ip2 = stubWorker(s.hub.url, (s.wkeys.s2 = mkKey(s.hub, 'worker', 's2')), '198.51.100.2');
  await ip1.claim(1, 0);
  await ip2.claim(1, 0);
  // bench IP2 on A with 3 blocks
  for (let i = 0; i < 3; i++) {
    await s.api.submit(spec(U(s, '/static')));
    await run(ip2, 'blocked');
  }
  await s.api.fleetUntil((f) => benchedOn(f, '198.51.100.2', '127.0.0.1'), 1000);
  // a job (retry 2) is blocked on IP1: IP2 is benched, so it must end now
  const sub = await s.api.submit(spec(U(s, '/static'), { retry: { count: 2 } }));
  assert.equal(sub.json.status, 'queued', 'IP1 is still fine');
  const t0 = Date.now();
  await run(ip1, 'blocked');
  const j = await s.api.until(sub.json.id, ['failed'], 2000);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(j.attempts.length, 1);
  assert.equal(j.error?.class ?? j.error_class, 'blocked');
});

test('a cached answer or a join still works on a site benched everywhere; a different URL fails no_capable_worker', { timeout: 5000 }, async (t) => {
  const s = await stack(t, { hubEnv: { BENCH_MS: '600000' } });
  const ip1 = s.stub('198.51.100.1');
  const url = U(s, '/static?cached=1');
  const first = await s.api.submit(spec(url));
  await run(ip1, 'ok');
  await s.api.until(first.json.id, ['done']);
  for (let i = 0; i < 3; i++) {
    await s.api.submit(spec(U(s, '/static')));
    await run(ip1, 'blocked');
  }
  await s.api.fleetUntil((f) => benchedOn(f, '198.51.100.1', '127.0.0.1'), 1000);
  const again = await s.api.submit(spec(url, { max_age_s: 3600 }));
  assert.equal(again.json.status, 'done', again.text);
  const other = await s.api.submit(spec(U(s, '/static')));
  assert.equal(other.json.status, 'failed');
  assert.equal(other.json.error?.class, 'no_capable_worker');
});

test('a lease that expires frees the (IP, site) slot: the requeued job is handed out again (max_parallel 1)', { timeout: 10000 }, async (t) => {
  const s = await stack(t, { hubEnv: { LEASE_MS: '1500' } });
  const ip1 = s.stub('198.51.100.1');
  const sub = await s.api.submit(spec(U(s, '/static')));
  const a = await ip1.next(3000);
  assert.ok(a);
  // never answered: after the lease the job is queued again and the IP is not stuck at max_parallel
  const b = await ip1.next(6000);
  assert.ok(b, 'job not handed out again after its lease expired');
  assert.equal(b.job.id, sub.json.id);
  assert.notEqual(b.attempt_id, a.attempt_id);
  await ip1.result(b.attempt_id, 'ok');
  assert.equal((await s.api.until(sub.json.id, ['done'])).attempts.length, 2);
});

test('input validation: host rules, claim exits', { timeout: 5000 }, async (t) => {
  const s = await stack(t);
  const c = (m, p, b) => s.api.call(m, p, b);
  assert.equal((await c('PUT', '/v1/hosts/a.test', { gap_floor_ms: 'x' })).status, 400);
  assert.equal((await c('PUT', '/v1/hosts/a.test', { max_parallel: 0 })).status, 400);
  assert.equal((await c('PUT', '/v1/hosts/a.test', { bogus: 1 })).status, 400);
  assert.equal((await c('PUT', '/v1/hosts/not%20a%20host', { gap_floor_ms: 1 })).status, 400);
  const ok = await c('PUT', '/v1/hosts/www.A.test', { gap_floor_ms: 5 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.site, 'a.test');
  assert.equal((await c('GET', '/v1/hosts/a.test')).json.gap_floor_ms, 5);
  assert.equal((await c('DELETE', '/v1/hosts/a.test')).status, 200);
  assert.equal((await c('DELETE', '/v1/hosts/a.test')).status, 200); // idempotent
  // no key
  const noKey = await fetch(s.hub.url + '/v1/hosts/a.test');
  assert.equal(noKey.status, 401);
  const w = s.stub('198.51.100.1');
  const bad = await fetch(s.hub.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${s.wkeys.stub}`, 'content-type': 'application/json' }, body: JSON.stringify({ free: 1, labels: ['http'], version: 'x', exits: [{ name: 'd' }] }) });
  assert.equal(bad.status, 400);
  const none = await fetch(s.hub.url + '/v1/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${s.wkeys.stub}`, 'content-type': 'application/json' }, body: JSON.stringify({ free: 1, labels: ['http'], version: 'x', hold_ms: 0 }) });
  assert.equal(none.status, 200, 'an older worker without exits still claims');
  assert.ok(w);
});

test('max_parallel 1 gives one job per (IP, site) per claim; the claim carries the exit choice of the hub', { timeout: 5000 }, async (t) => {
  const s = await stack(t, { hubEnv: { LEASE_MS: '20000' } });
  const ip1 = s.stub('198.51.100.1');
  await s.api.submit(spec(U(s, '/static')));
  await s.api.submit(spec(U(s, '/static')));
  const c = await ip1.claim(4, 0);
  assert.equal(c.json.jobs.length, 1, 'max_parallel 1: one job per IP and site');
  assert.deepEqual(Object.keys(c.json.jobs[0]).sort(), ['attempt_id', 'exit', 'job']);
  assert.deepEqual(c.json.jobs[0].exit, { name: 'direct', pool: 'direct', country: null, public_ip: '198.51.100.1' });
});
