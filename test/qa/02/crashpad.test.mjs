// AC-02.12: "no Chromium process it started remains". chrome_crashpad_handler daemons carry the DEFAULT crash database
// (--database=~/.config/chromium/Crash Reports), not the worker's profile, so a TMPDIR needle cannot see them:
// snapshot the crashpad pids before the worker starts and require every new one to be gone after the worker is stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stack, bspec, sleep, until, alive, allProcs } from './harness.mjs';

// Slice 07: this file now runs next to other test files that launch Chromium, whose live handlers are "new" too. A handler inherits its worker's environment
// (TMPDIR = that worker's temp dir), so only the handlers of THIS worker count. One whose environment cannot be read still counts, so the check keeps its teeth.
let TDIR = '/nonexistent';
const crashpads = () => new Set(allProcs().filter((p) => p.cmd.includes('chrome_crashpad_handler')).map((p) => p.pid));
const ownPid = (pid) => { try { return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(`TMPDIR=${TDIR}\0`); } catch { return true; } };
const fresh = (before) => [...crashpads()].filter((p) => !before.has(p) && alive(p) && ownPid(p));
const left = (before) => fresh(before).map((pid) => allProcs().find((p) => p.pid === pid)?.cmd.slice(0, 100) ?? pid);

test('AC-02.12 SIGTERM the instant a launch begins (x6, headful as by default): no chrome_crashpad_handler of the worker remains', { timeout: 33000 }, async (t) => {
  for (let i = 0; i < 6; i++) {
    const before = crashpads();
    const S = await stack(t, { worker: false });
    const w = S.startWorker();
    TDIR = w.tdir;
    await S.api.submit(bspec(S.u('/static'), { browser: { headless: i % 5 === 0 } }));
    assert.ok(await until(() => w.tree().length > 0 || w.xvfb().length > 0, 10000, 2), 'launch began');
    await w.term(30000);
    assert.equal(w.child.exitCode, 0);
    assert.ok(await until(() => fresh(before).length === 0, 4000), `run ${i}: crashpad handlers left behind after the worker stopped: ${left(before).join(' | ')}`);
  }
});

test('AC-02.12 SIGTERM after jobs finished, and after the browser was SIGKILLed mid-job: no chrome_crashpad_handler remains', { timeout: 23000 }, async (t) => {
  const before = crashpads();
  const S = await stack(t);
  TDIR = S.worker.tdir;
  await S.api.run(bspec(S.u('/static')));
  const r = await S.api.submit(bspec(S.u('/page?ms=3000&i=cp')));
  assert.ok(await until(() => S.site.track.active >= 1, 10000));
  for (const p of S.worker.tree()) try { process.kill(p.pid, 'SIGKILL'); } catch {}
  assert.equal((await S.api.until(r.json.id)).result.outcome, 'ok');
  assert.ok(await until(() => fresh(before).length <= 2, 4000), 'while running: one browser, at most its two handlers: ' + left(before).join(' | '));
  await S.worker.term();
  assert.ok(await until(() => fresh(before).length === 0, 4000), `crashpad handlers left behind: ${left(before).join(' | ')}`);
});
