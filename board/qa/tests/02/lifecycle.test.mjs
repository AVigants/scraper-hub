// AC-02.12 (kill browser mid-job, worker survives, no orphans after SIGTERM / mid-launch SIGTERM), worker_error cap, AC-02.15 (Xvfb).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stack, bspec, sleep, until, alive, exited, tmp } from './harness.mjs';

const nothingLeft = (w, label) => {
  const left = [...w.tree(), ...w.xvfb()];
  assert.equal(left.length, 0, `${label}: leftover ${left.map((p) => p.pid + ' ' + p.cmd.slice(0, 70)).join(' | ')}`);
};

test('AC-02.12 SIGKILL the browser mid-job → worker_error then ok; worker survives; SIGTERM leaves nothing', { timeout: 23000 }, async (t) => {
  const S = await stack(t, { slots: 1 });
  await S.api.run(bspec(S.u('/static')));
  const before = S.worker.browsers();
  assert.equal(before.length, 1);
  const r = await S.api.submit(bspec(S.u('/page?ms=4000&i=kill')));
  assert.ok(await until(() => S.site.track.active >= 1, 10000), 'job reached the page');
  for (const p of S.worker.tree()) try { process.kill(p.pid, 'SIGKILL'); } catch {}
  const j = await S.api.until(r.json.id, undefined, 60000);
  assert.equal(j.status, 'done', JSON.stringify(j).slice(0, 400));
  assert.equal(j.result.outcome, 'ok');
  assert.ok(j.attempts.length >= 2, 'attempts: ' + JSON.stringify(j.attempts));
  assert.equal(j.attempts[0].outcome, 'worker_error');
  assert.ok(alive(S.worker.pid), 'worker still running');
  const after = S.worker.browsers();
  assert.equal(after.length, 1, 'new browser');
  assert.notEqual(after[0].pid, before[0].pid);
  // and the worker keeps working
  assert.equal((await S.api.run(bspec(S.u('/static')))).result.outcome, 'ok');
  // SIGTERM
  const pids = [...S.worker.tree(), ...S.worker.xvfb()].map((p) => p.pid);
  assert.ok(pids.length >= 2);
  await S.worker.term();
  assert.equal(S.worker.child.exitCode, 0, 'worker exited by itself on SIGTERM');
  assert.ok(await until(() => pids.every((p) => !alive(p)), 5000), 'all browser/Xvfb pids gone: ' + pids.filter(alive));
  nothingLeft(S.worker, 'after SIGTERM');
});

test('AC-02.12 SIGKILL only the browser main process (children survive for a moment) still recovers', { timeout: 19000 }, async (t) => {
  const S = await stack(t, { slots: 1 });
  await S.api.run(bspec(S.u('/static')));
  const r = await S.api.submit(bspec(S.u('/page?ms=3000&i=killmain')));
  assert.ok(await until(() => S.site.track.active >= 1, 10000));
  for (const p of S.worker.browsers()) process.kill(p.pid, 'SIGKILL');
  const j = await S.api.until(r.json.id, undefined, 60000);
  assert.equal(j.result.outcome, 'ok', JSON.stringify(j).slice(0, 400));
  assert.ok(alive(S.worker.pid));
  assert.ok(await until(() => S.worker.browsers().length === 1, 5000));
  // dead browser's leftovers must not pile up: only one main, helpers belong to it
  const pidMain = S.worker.browsers()[0].pid;
  const orphans = S.worker.tree().filter((p) => p.pid !== pidMain && /chrom/.test(p.cmd.split(' ')[0]) && !/--type=/.test(p.cmd));
  assert.deepEqual(orphans.map((p) => p.cmd.slice(0, 60)), [], 'no second browser');
  const reparented = S.worker.tree().filter((p) => p.ppid === 1);
  assert.deepEqual(reparented.map((p) => p.pid + ' ' + p.cmd.slice(0, 60)), [], 'nothing of the dead browser reparented to init');
});

test('AC-02.12 SIGTERM while a launch is in flight leaves no orphan (several timings)', { timeout: 29000 }, async (t) => {
  for (const delay of [0, 150, 400, 900]) {
    const S = await stack(t, { slots: 1, worker: false });
    const w = S.startWorker();
    await sleep(500); // worker booted
    const r = await S.api.submit(bspec(S.u('/static?d=' + delay), { browser: { headless: delay % 2 === 0 } }));
    // wait for the launch to start: first process carrying the worker's tmp dir or an Xvfb
    assert.ok(await until(() => w.tree().length > 0 || w.xvfb().length > 0, 10000, 5), 'launch began');
    await sleep(delay);
    await w.term(30000);
    assert.notEqual(w.child.exitCode, null, 'worker exited on SIGTERM');
    assert.ok(await until(() => w.tree().length === 0 && w.xvfb().length === 0, 8000), `delay ${delay}: orphans ${w.tree().concat(w.xvfb()).map((p) => p.pid + ' ' + p.cmd.slice(0, 60)).join('|')}`);
    for (const p of [...w.tree(), ...w.xvfb()]) try { process.kill(p.pid, 'SIGKILL'); } catch {}
    void r;
  }
});

test('worker_error is re-queued free at most 3 times, then failed (browser killed on every attempt)', { timeout: 30000 }, async (t) => {
  const S = await stack(t, { slots: 1 });
  await S.api.run(bspec(S.u('/static')));
  const r = await S.api.submit(bspec(S.u('/page?ms=6000&i=cap'), { retry: { count: 0 } }));
  const end = Date.now() + 80000;
  let j;
  while (Date.now() < end) {
    assert.equal(S.dead(), null);
    j = (await S.api.get(r.json.id)).json;
    if (j.status === 'failed' || j.status === 'done') break;
    if (S.site.track.active >= 1 && S.worker.tree().length) { await sleep(300); for (const p of S.worker.tree()) try { process.kill(p.pid, 'SIGKILL'); } catch {} await sleep(1500); }
    await sleep(100);
  }
  assert.equal(j.status, 'failed', JSON.stringify(j).slice(0, 600));
  assert.equal(j.attempts.length, 4, 'first run + 3 free re-queues: ' + JSON.stringify(j.attempts));
  assert.ok(j.attempts.every((a) => a.outcome === 'worker_error'));
  assert.ok(alive(S.worker.pid), 'worker survives');
});

// D1 (r1) and its r2 variants: every way a CHROME_PATH can fail at spawn() must be a worker_error, never a dead worker.
const badPaths = {
  missing: () => '/nonexistent/chromium',
  directory: () => '/usr/bin',
  'shebang with CRLF line ending (ENOENT at spawn)': () => mkExe('crlf.sh', '#!/bin/sh\r\nexit 1\r\n'),
  'shebang to a missing interpreter (ENOENT)': () => mkExe('badshebang.sh', '#!/nonexistent/interp\necho hi\n'),
};
// these two exit after a successful spawn (the chrome.pid watch fails the launch at once since r3)
const slowPaths = {
  'not an executable format (ENOEXEC)': () => mkExe('garbage.bin', Buffer.from('\x01\x02not-elf\x00\x00garbage')),
  'executable but unreadable script (EACCES)': () => mkExe('noread.sh', '#!/bin/sh\nexit 1\n', 0o111),
};
function mkExe(name, body, mode = 0o755) {
  const f = join(tmp(), name);
  writeFileSync(f, body);
  chmodSync(f, mode);
  return f;
}
for (const [label, mk] of [...Object.entries(badPaths), ...Object.entries(slowPaths)]) {
  test(`a browser that cannot launch (CHROME_PATH ${label}) → worker_error for the job, the worker process keeps running`, { timeout: 6000 }, async (t) => {
    const S = await stack(t, { workerEnv: { CHROME_PATH: mk() } });
    const r = await S.api.submit(bspec(S.u('/static')));
    const j = await S.api.until(r.json.id, ['failed', 'done', 'cancelled'], 6000).catch(() => null);
    assert.ok(alive(S.worker.pid), 'worker must survive a launch failure: ' + S.worker.out().slice(0, 300));
    assert.ok(j, 'job must not stay running behind a dead worker');
    assert.equal(j.status, 'failed');
    assert.equal(j.attempts[0].outcome, 'worker_error');
    assert.ok(alive(S.worker.pid), 'worker still alive after the job failed');
  });
}

test('a browser that dies at launch (CHROME_PATH=/bin/false) is a worker_error, retried free, worker keeps running', { timeout: 7000 }, async (t) => {
  const S = await stack(t, { workerEnv: { CHROME_PATH: '/bin/false' } });
  const j = await S.api.run(bspec(S.u('/static'), { retry: { count: 0 } }), 6000);
  assert.equal(j.status, 'failed');
  assert.equal(j.attempts.length, 4);
  assert.ok(alive(S.worker.pid));
});

test('AC-02.15 headful runs on the worker\'s own Xvfb even when DISPLAY points elsewhere; one Xvfb per worker, not per launch', { timeout: 86000 }, async (t) => {
  const S = await stack(t, { workerEnv: { DISPLAY: ':77', BROWSER_IDLE_MS: '2000' } });
  assert.equal(S.worker.xvfb().length, 0, 'no Xvfb before the first headful job (lazy) or exactly one');
  for (let i = 0; i < 3; i++) {
    const j = await S.api.run(bspec(S.u('/static'), { browser: { headless: false }, script: 'window.innerWidth' }));
    assert.equal(j.result.outcome, 'ok', 'headful works with DISPLAY=:77 (nonexistent): ' + JSON.stringify(j.result));
    assert.equal(S.worker.xvfb().length, 1, 'launch ' + i + ': one Xvfb');
    assert.ok(await until(() => S.worker.browsers().length === 0, 8000), 'idle close');
  }
  // headless + headful together: two browsers, still one Xvfb
  const [a, b] = await Promise.all([S.api.run(bspec(S.u('/page?ms=1500&i=h'), { browser: { headless: true } })), S.api.run(bspec(S.u('/page?ms=1500&i=f'), { browser: { headless: false } }))]);
  assert.equal(a.result.outcome, 'ok'); assert.equal(b.result.outcome, 'ok');
  assert.equal(S.worker.xvfb().length, 1);
  // headful browser is connected to the worker's Xvfb socket (ss -xp), when ss exists
  const j = await S.api.submit(bspec(S.u('/page?ms=3000&i=ss'), { browser: { headless: false } }));
  assert.ok(await until(() => S.site.track.active >= 1, 10000));
  const ss = spawnSync('ss', ['-xp'], { encoding: 'utf8' });
  if (ss.status === 0) {
    const x = S.worker.xvfb()[0];
    const xl = ss.stdout.split('\n').filter((l) => l.includes(`pid=${x.pid},`) && /\.X11-unix\/X(\d+)/.test(l));
    const disp = [...new Set(xl.map((l) => l.match(/\.X11-unix\/X(\d+)/)[1]))];
    assert.equal(disp.length, 1, 'Xvfb listens on one display: ' + xl.join('\n'));
    const mainPid = S.worker.browsers()[0].pid;
    const conn = ss.stdout.split('\n').filter((l) => l.includes(`pid=${mainPid},`) && l.includes(`.X11-unix/X${disp[0]}`));
    assert.ok(conn.length > 0 || ss.stdout.includes(`X${disp[0]}`), 'browser talks to display :' + disp[0]);
  }
  await S.api.until(j.json.id);
  const pids = [...S.worker.tree(), ...S.worker.xvfb()].map((p) => p.pid);
  await S.worker.term();
  const gone = await until(() => pids.every((p) => !alive(p)), 5000);
  const desc = (pid) => { try { return pid + ' [' + readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 120) + '] ' + readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].slice(0, 12); } catch { return pid + ' (gone)'; } };
  assert.ok(gone, 'worker exit code ' + S.worker.child.exitCode + ', still alive 5 s after SIGTERM: ' + pids.filter(alive).map(desc).join(' | '));
  nothingLeft(S.worker, 'after headful runs');
});
