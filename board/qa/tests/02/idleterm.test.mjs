// AC-02.12 / .11: SIGTERM while the idle timer's close is in progress must still leave no Chromium behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, bspec, sleep, until, alive } from './harness.mjs';

test('AC-02.12 SIGTERM at the moment the idle close runs (BROWSER_IDLE_MS=1000, several offsets) leaves no orphan', { timeout: 63000 }, async (t) => {
  for (const off of [700, 950, 1050, 1150, 1300, 1500]) {
    const S = await stack(t, { workerEnv: { BROWSER_IDLE_MS: '1000' } });
    await S.api.run(bspec(S.u('/static')));
    const t0 = Date.now();
    await sleep(Math.max(0, off - (Date.now() - t0)));
    const pids = [...S.worker.tree(), ...S.worker.xvfb()].map((p) => p.pid);
    await S.worker.term();
    assert.equal(S.worker.child.exitCode, 0, `offset ${off}: worker exits on SIGTERM`);
    const stuck = await until(() => pids.every((p) => !alive(p)), 5000) ? [] : pids.filter(alive);
    assert.deepEqual(stuck, [], `offset ${off}: processes alive after the worker exited`);
  }
});
