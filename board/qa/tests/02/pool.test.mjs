// AC-02.9 (SLOTS=4, 8 jobs), AC-02.10 (trickle), AC-02.11 (idle close).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, bspec, sleep, until } from './harness.mjs';

test('AC-02.9 SLOTS=4 and 8 jobs: ≤ 4 tabs in flight, all 8 done, one browser process', { timeout: 31000 }, async (t) => {
  const S = await stack(t, { slots: 4 });
  await S.api.run(bspec(S.u('/static')));
  S.site.track.peak = 0;
  let maxBrowsers = 0;
  let stop = false;
  const sampler = (async () => { while (!stop) { maxBrowsers = Math.max(maxBrowsers, S.worker.browsers().length); await sleep(100); } })();
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await S.api.submit(bspec(S.u(`/page?ms=2000&i=${i}`)))).json.id);
  const js = await Promise.all(ids.map((id) => S.api.until(id)));
  stop = true; await sampler;
  assert.ok(js.every((j) => j.result.outcome === 'ok'), JSON.stringify(js.map((j) => j.result.outcome)));
  assert.ok(S.site.track.peak <= 4, 'peak in flight ' + S.site.track.peak);
  assert.ok(S.site.track.peak >= 3, 'and the slots are used: ' + S.site.track.peak);
  assert.equal(maxBrowsers, 1, 'one browser process');
});

test('AC-02.10 trickle: 12 jobs, one per 700 ms, 3-4 s pages → in-flight peaks ≥ 3 of 4, all done', { timeout: 55000 }, async (t) => {
  const S = await stack(t, { slots: 4 });
  await S.api.run(bspec(S.u('/static')));
  S.site.track.peak = 0;
  const ids = [];
  for (let i = 0; i < 12; i++) {
    ids.push((await S.api.submit(bspec(S.u(`/page?ms=${3000 + (i % 2) * 1000}&i=${i}`)))).json.id);
    await sleep(700);
  }
  const js = await Promise.all(ids.map((id) => S.api.until(id)));
  assert.ok(js.every((j) => j.result.outcome === 'ok'), JSON.stringify(js.map((j) => j.result.outcome)));
  assert.ok(S.site.track.peak >= 3 && S.site.track.peak <= 4, 'in-flight peak ' + S.site.track.peak);
  // steady state: a long stretch with ≥ 3 open
  const log = S.site.track.log;
  assert.ok(log.filter((e) => e.active >= 3).length >= 4, 'slots refilled during the trickle: ' + JSON.stringify(log.map((e) => e.active)));
});

test('AC-02.11 BROWSER_IDLE_MS=3000: browser gone after 3 s idle, relaunched for the next job', { timeout: 21000 }, async (t) => {
  const S = await stack(t, { workerEnv: { BROWSER_IDLE_MS: '3000' } });
  let j = await S.api.run(bspec(S.u('/static')));
  assert.equal(j.result.outcome, 'ok');
  const first = S.worker.browsers();
  assert.equal(first.length, 1);
  const tIdle = Date.now();
  assert.ok((await until(() => S.worker.browsers().length === 0, 8000)), 'browser must close');
  const gone = Date.now() - tIdle;
  assert.ok(gone >= 2000 && gone <= 6500, 'closed ~3 s after idle, took ' + gone);
  assert.equal(S.worker.tree().length, 0, 'no helper processes left: ' + S.worker.tree().map((p) => p.cmd.slice(0, 60)).join('|'));
  j = await S.api.run(bspec(S.u('/static')));
  assert.equal(j.result.outcome, 'ok', 'relaunches');
  const second = S.worker.browsers();
  assert.equal(second.length, 1);
  assert.notEqual(second[0].pid, first[0].pid);
});

test('AC-02.11 keep-alive really expires after a busy stretch (idle timer re-armed by each job)', { timeout: 38000 }, async (t) => {
  const S = await stack(t, { slots: 2, workerEnv: { BROWSER_IDLE_MS: '3000' } });
  for (let i = 0; i < 4; i++) { await S.api.run(bspec(S.u('/page?ms=800&i=' + i))); await sleep(1000); }
  assert.equal(S.worker.browsers().length, 1, 'still alive within 3 s of the last job (idle gap 1 s)');
  const t0 = Date.now();
  assert.ok(await until(() => S.worker.browsers().length === 0, 9000), 'gone after idle');
  assert.ok(Date.now() - t0 <= 6500, 'took ' + (Date.now() - t0));
});
