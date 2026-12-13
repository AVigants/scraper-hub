// AC-02.6 (challenge solved after 4 s as 200 and 403; never clears → blocked; second one gives up ≤ 5 s), AC-02.8 (never-loading page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, bspec, sleep } from './harness.mjs';

test('AC-02.6 challenge clearing after 4 s → ok + warning + challenge_ms ≈ 4000 (200 and 403, headless and headful)', { timeout: 83000 }, async (t) => {
  const S = await stack(t, { slots: 1 });
  await S.api.run(bspec(S.u('/static'))); // warm-up
  for (const [status, headless] of [[200, true], [403, true], [200, false], [403, false]]) {
    const k = `k${status}${headless}${Date.now()}`;
    const j = await S.api.run(bspec(S.u(`/ch?k=${k}&status=${status}&ms=4000`), { browser: { headless } }));
    assert.equal(j.result.outcome, 'ok', `${status}/${headless}: ${JSON.stringify(j.result)}`);
    assert.equal(j.result.http_status, 200, 'status of the real page');
    assert.ok(j.result.warnings.some((w) => /bot check solved in ~?\d+(\.\d+)? ?s/.test(w)), JSON.stringify(j.result.warnings));
    const c = j.result.timings.challenge_ms;
    assert.ok(c >= 3000 && c <= 6500, `challenge_ms ≈ 4000, got ${c}`);
    assert.match(j.result.html, /REAL-PAGE-AFTER-CHALLENGE/);
  }
  // in-place swap by script
  const j = await S.api.run(bspec(S.u('/ch-swap?ms=4000&status=200'), { return: ['html'] }));
  assert.equal(j.result.outcome, 'ok');
  assert.match(j.result.html, /SWAPPED-REAL-PAGE/);
  // a 403 with no marker: blocked, not ok
  const b = await S.api.run(bspec(S.u('/status?s=403')));
  assert.equal(b.result.outcome, 'blocked');
  assert.equal(b.result.http_status, 403);
});

test('AC-02.6 never clearing → blocked after CHALLENGE_BUDGET_MS=3000; the next on the same site too', { timeout: 32000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHALLENGE_BUDGET_MS: '3000' } });
  await S.api.run(bspec(S.u('/static')));
  for (const status of [200, 403]) {
    const t0 = Date.now();
    const j = await S.api.run(bspec(S.u(`/ch-never?status=${status}`)));
    assert.equal(j.result.outcome, 'blocked', JSON.stringify(j.result));
    assert.ok(j.result.timings.challenge_ms >= 2500 && j.result.timings.challenge_ms < 5000, 'challenge_ms ' + j.result.timings.challenge_ms);
    assert.ok(Date.now() - t0 < 9000);
  }
});

test('AC-02.6 after one unsolved challenge, later ones on that site give up within 5 s (budget 12 s)', { timeout: 66000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHALLENGE_BUDGET_MS: '12000' } });
  await S.api.run(bspec(S.u('/static')));
  let j = await S.api.run(bspec(S.u('/ch-never')));
  assert.equal(j.result.outcome, 'blocked');
  assert.ok(j.result.timings.challenge_ms >= 11000, 'first waits the whole budget: ' + j.result.timings.challenge_ms);
  const t0 = Date.now();
  j = await S.api.run(bspec(S.u('/ch-never')));
  assert.equal(j.result.outcome, 'blocked');
  assert.ok(j.result.timings.challenge_ms <= 5800, 'second gives up within 5 s: ' + j.result.timings.challenge_ms);
  assert.ok(Date.now() - t0 < 9000);
  // another site (another loopback address) still gets the full budget
});

test('AC-02.8 never-loading page → timeout within timeout_ms + 2 s; the slot runs the next job within 5 s', { timeout: 30000 }, async (t) => {
  const S = await stack(t, { slots: 1 });
  await S.api.run(bspec(S.u('/static'))); // warm-up
  for (const path of ['/hang', '/noanswer']) {
    const a = await S.api.submit(bspec(S.u(path), { wait: { timeout_ms: 2000 } }));
    const b = await S.api.submit(bspec(S.u('/static?after=' + path), {}));
    const ja = await S.api.until(a.json.id);
    const tA = Date.now();
    assert.equal(ja.result.outcome, 'timeout', path + ' ' + JSON.stringify(ja.result));
    assert.ok(ja.result.timings.total_ms <= 4000, `${path} total_ms ${ja.result.timings.total_ms} ≤ 2000 + 2000`);
    const jb = await S.api.until(b.json.id, undefined, 8000);
    assert.equal(jb.result.outcome, 'ok');
    assert.ok(Date.now() - tA <= 5000, 'next job within 5 s of the timeout');
  }
  // a hang with the default wait until (load) and a very short timeout
  const h = await S.api.run(bspec(S.u('/hang'), { wait: { until: 'load', timeout_ms: 1000 } }));
  assert.equal(h.result.outcome, 'timeout');
  assert.ok(h.result.timings.total_ms <= 3000, 'total ' + h.result.timings.total_ms);
});
