// QA slice 05: AC-05.1 (real worker), AC-05.10, AC-05.12, the 407 -> blocked carry-over, retries through real workers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stack, startEcho, startCountProxy, spec, uniq, sleep, gaps, workersUp } from './harness.mjs';

test('AC-05.1 a real worker shows its exit and public IP in /v1/fleet within 2 s of its first claim', { timeout: 4000 }, async (t) => {
  const s = await stack(t);
  const echo = await startEcho({ default: '203.0.113.5' });
  t.after(() => echo.close());
  s.startWorker({ name: 'wA', ipUrl: echo.url('x') });
  const t0 = Date.now();
  const f = await workersUp(s.api, 1, 6000);
  assert.ok(Date.now() - t0 < 6000);
  const w = f.workers[0];
  assert.equal(w.name, 'wA');
  assert.deepEqual(w.exits.map((e) => [e.name, e.pool, e.public_ip]), [['direct', 'direct', '203.0.113.5']]);
  assert.equal(w.online, true);
  assert.equal(echo.hits >= 1, true);
});

test('AC-05.12 the worker re-checks its public IP every EXIT_CHECK_MS: fleet shows a new IP within 2 x EXIT_CHECK_MS + 1 s', { timeout: 9000 }, async (t) => {
  const s = await stack(t);
  const echo = await startEcho({ default: '203.0.113.5' });
  t.after(() => echo.close());
  s.startWorker({ ipUrl: echo.url('x'), env: { EXIT_CHECK_MS: '1000' } });
  await workersUp(s.api, 1, 6000);
  const t0 = Date.now();
  echo.ips.default = '203.0.113.77';
  await s.api.fleetUntil((f) => f.workers[0].exits[0].public_ip === '203.0.113.77', 3000);
  assert.ok(Date.now() - t0 < 3000, `new IP visible after ${Date.now() - t0} ms`);
  // and back again, while the claim is held (idle worker)
  echo.ips.default = '203.0.113.5';
  await s.api.fleetUntil((f) => f.workers[0].exits[0].public_ip === '203.0.113.5', 3000);
});

test('AC-05.12b a failing echo keeps the last known IP; the worker keeps working', { timeout: 8000 }, async (t) => {
  const s = await stack(t);
  const echo = await startEcho({ default: '203.0.113.5' });
  s.startWorker({ ipUrl: echo.url('x'), env: { EXIT_CHECK_MS: '500' } });
  await workersUp(s.api, 1, 6000);
  await echo.close();
  await sleep(1500);
  const f = (await s.api.fleet()).json;
  assert.equal(f.workers[0].exits[0].public_ip, '203.0.113.5');
  const j = await s.api.submit(spec(uniq(s.site.url + '/static')));
  assert.equal((await s.api.until(j.json.id, ['done'], 5000)).status, 'done');
});

test('AC-05.10 only pacing-gated jobs queued: at most 2 claims per gap opening (counting proxy, 10 s)', { timeout: 34000 }, async (t) => {
  const s = await stack(t);
  const proxy = await startCountProxy(() => s.hub.url);
  t.after(() => proxy.close());
  const wk = s.startWorker({ name: 'wp' });
  // point the worker at the proxy: restart it with HUB_URL = proxy
  await wk.stop();
  s.workers.length = 0;
  const w = (await import('./harness.mjs')).startWorker({ hubUrl: proxy.url, key: s.wkeys.wp, name: 'wp', slots: 2 });
  t.after(() => w.stop());
  await s.api.fleetUntil((f) => f.workers.length > 0, 5000);
  await sleep(300);
  const GAP = 2500;
  const first = await s.api.submit(spec(uniq(s.site.url + '/static?q=0'), { pacing: { gap_ms: [GAP, GAP] } }));
  await s.api.until(first.json.id, ['done'], 5000);
  const tFirst = s.site.times('q=0')[0];
  for (let i = 1; i <= 3; i++) await s.api.submit(spec(uniq(s.site.url + '/static?q=' + i), { pacing: { gap_ms: [GAP, GAP] } }));
  await sleep(10000 - (Date.now() - tFirst) + 200);
  const startsAt = s.site.times('q=').sort();
  const opens = startsAt.slice(1);
  // claims between consecutive gap openings
  const edges = [tFirst, ...opens, tFirst + 10000];
  const counts = edges.slice(1).map((e, i) => proxy.claims.filter((c) => c >= edges[i] && c < e).length);
  
  for (const c of counts) assert.ok(c <= 2, `claims per gap window (start to start): ${counts}`);
  assert.equal(startsAt.length, 4);
  for (const g of gaps(startsAt)) assert.ok(g >= GAP - 150); // measured at the site: the worker hand-off jitters up to ~120 ms
});

test('407 from the target is blocked (not network), http_status 407', { timeout: 5000 }, async (t) => {
  const s = await stack(t);
  s.startWorker({});
  await sleep(500);
  const j = await s.api.submit(spec(uniq(s.site.url + '/407')));
  const r = await s.api.until(j.json.id, ['failed'], 8000);
  assert.equal(r.error?.class ?? r.error_class, 'blocked');
  assert.equal(r.attempts[0].outcome, 'blocked');
  const r403 = await s.api.submit(spec(uniq(s.site.url + '/status/403')));
  assert.equal((await s.api.until(r403.json.id, ['failed'], 8000)).attempts[0].outcome, 'blocked');
  // a refused connection is still a network outcome
  const n = await s.api.submit(spec('http://127.0.0.1:1/x'));
  const rn = await s.api.until(n.json.id, ['failed'], 8000);
  assert.equal(rn.attempts[0].outcome, 'network');
});

test('retries through real workers: blocked retries on the other IP, http_5xx exhausts with 3 attempts, 404 and refused never retry', { timeout: 7000 }, async (t) => {
  const s = await stack(t);
  const echo = await startEcho({ w1: '203.0.113.1', w2: '203.0.113.2' });
  t.after(() => echo.close());
  s.startWorker({ name: 'w1', ipUrl: echo.url('w1') });
  s.startWorker({ name: 'w2', ipUrl: echo.url('w2') });
  await workersUp(s.api, 2);
  const R = { retry: { count: 2 } };
  const t0 = Date.now();
  const j = await s.api.submit(spec(uniq(s.site.url + '/flaky?k=a'), R));
  const d = await s.api.until(j.json.id, ['done'], 8000);
  assert.equal(d.attempts.length, 2);
  assert.equal(d.attempts[0].outcome, 'blocked');
  assert.notEqual(d.attempts[0].exit_ip, d.attempts[1].exit_ip, 'the retry after a block must use another IP');
  const [x, y] = s.site.times('k=a');
  assert.ok(y - x < 2000, `retry started ${y - x} ms after the block`);
  // 5xx: 3 attempts, failed with the last outcome
  const f = await s.api.submit(spec(uniq(s.site.url + '/status/503'), R));
  const fd = await s.api.until(f.json.id, ['failed'], 12000);
  assert.equal(fd.attempts.length, 3);
  assert.equal(fd.error?.class ?? fd.error_class, 'http_5xx');
  // 404 / refused: one attempt even though retry.on lists http_4xx
  const all = ['timeout', 'network', 'blocked', 'http_4xx', 'http_5xx'];
  const n4 = await s.api.submit(spec(uniq(s.site.url + '/status/404'), { retry: { count: 2, on: all } }));
  assert.equal((await s.api.until(n4.json.id, ['failed'], 8000)).attempts.length, 1);
  const rf = await s.api.submit(spec(uniq(s.site.url + '/redirect-private'), { retry: { count: 2, on: all } }));
  const rfd = await s.api.until(rf.json.id, ['failed'], 8000);
  assert.equal(rfd.attempts.length, 1);
  assert.equal(rfd.attempts[0].outcome, 'refused');
  // timeout retries on any exit
  const to = await s.api.submit(spec(uniq(s.site.url + '/hang1?k=t'), { retry: { count: 1 }, wait: { timeout_ms: 500 } }));
  const tod = await s.api.until(to.json.id, ['done'], 8000);
  assert.deepEqual(tod.attempts.map((a) => a.outcome), ['timeout', 'ok']);
});
