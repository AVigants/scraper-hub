// AC-02.16: a browser launch fails fast. A Chromium that exits right after spawn: the job's 4 attempts (first + 3 free re-queues)
// end in <= 10 s. A Chromium that hangs without a DevTools endpoint: each attempt fails within LAUNCH_TIMEOUT_MS + 2 s. Nothing is left behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stack, bspec, sleep, until, alive, tmp } from './harness.mjs';

const mkExe = (name, body) => { const f = join(tmp(), name); writeFileSync(f, body); chmodSync(f, 0o755); return f; };

test('AC-02.16 CHROME_PATH=/bin/false: 4 attempts, all worker_error, whole job <= 10 s, worker alive', { timeout: 9000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHROME_PATH: '/bin/false' } });
  const t0 = Date.now();
  const j = await S.api.run(bspec(S.u('/static')), 25000);
  const took = Date.now() - t0;
  assert.equal(j.status, 'failed');
  assert.equal(j.attempts.length, 4, JSON.stringify(j.attempts));
  assert.ok(j.attempts.every((a) => a.outcome === 'worker_error'));
  assert.match(JSON.stringify([j.error, j.result?.error]), /exited right after it started/, JSON.stringify([j.error, j.result]).slice(0, 300));
  assert.ok(took <= 10000, `4 attempts took ${took} ms`);
  assert.ok(alive(S.worker.pid), S.worker.out().slice(0, 300));
  assert.deepEqual(S.worker.tree().map((p) => p.pid), [], 'nothing left');
});

test('AC-02.16 a Chromium that hangs: each attempt fails within LAUNCH_TIMEOUT_MS (3 s) + 2 s, its process is killed, worker alive', { timeout: 44000 }, async (t) => {
  // keeps the profile dir in its command line (like Chromium does), so the worker can find and kill it
  const hang = mkExe('hang.sh', '#!/bin/sh\nexec node -e "setTimeout(()=>{},60000)" -- "$@"\n');
  const S = await stack(t, { workerEnv: { CHROME_PATH: hang, LAUNCH_TIMEOUT_MS: '3000' } });
  const t0 = Date.now();
  const j = await S.api.run(bspec(S.u('/static')), 40000);
  const took = Date.now() - t0;
  assert.equal(j.status, 'failed');
  assert.equal(j.attempts.length, 4);
  assert.ok(j.attempts.every((a) => a.outcome === 'worker_error'));
  assert.match(JSON.stringify([j.error, j.result?.error]), /no DevTools endpoint after 3000 ms/);
  for (const a of j.attempts) assert.ok(a.took_ms <= 5000, `attempt took ${a.took_ms} ms: ${JSON.stringify(a)}`);
  assert.ok(took <= 4 * 5000 + 3000, `whole job ${took} ms`);
  assert.ok(alive(S.worker.pid));
  assert.ok(await until(() => S.worker.tree().length === 0, 3000), 'hung Chromium killed: ' + S.worker.tree().map((p) => p.pid + ' ' + p.cmd.slice(0, 60)).join('|'));
});

test('AC-02.16 the default deadline is 30 s and a normal launch is not hit by it (a real launch takes seconds)', { timeout: 10000 }, async (t) => {
  const S = await stack(t);
  const t0 = Date.now();
  const j = await S.api.run(bspec(S.u('/static')), 25000);
  assert.equal(j.result.outcome, 'ok');
  assert.ok(Date.now() - t0 < 15000);
});

test('AC-02.16 a launch that dies late (Chromium exits 1.5 s after spawn) still fails at once, not after the deadline', { timeout: 26000 }, async (t) => {
  const late = mkExe('late.sh', '#!/bin/sh\nsleep 1.5\nexit 1\n');
  const S = await stack(t, { workerEnv: { CHROME_PATH: late } });
  const t0 = Date.now();
  const j = await S.api.run(bspec(S.u('/static')), 25000);
  assert.equal(j.attempts.length, 4);
  assert.ok(Date.now() - t0 <= 4 * 3500 + 2000, `${Date.now() - t0} ms`);
  assert.ok(alive(S.worker.pid));
  void sleep;
});
