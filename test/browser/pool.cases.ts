// Imported by browser.chromium.ts so both run in one process, one after the other: two Chromium-heavy files at once starve the timing tests (benchmarks, 1.5 s leases) of other slices.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tempDir } from '../helpers/hub.js';
import { sleep } from '../helpers/api.js';
import { makeStack } from '../helpers/stack.js';
import { alive, browsersOf, descendants, displayOf, until, xvfbsOf } from '../helpers/procs.js';
import { MARKER } from '../fixtures/site.js';

const t = makeStack();
after(t.cleanup);
const { uniq, run } = t;
const slow = (s: { url: string }, ms: number, extra = '') => ({ engine: 'browser', url: s.url + uniq(`/slow?ms=${ms}${extra}`) });

test('AC-02.9 SLOTS=4, 8 jobs: never more than 4 in flight, all done, one browser process', async () => {
  const s = await t.site();
  const c = await t.stack({ SLOTS: '4' });
  const ids = await Promise.all(Array.from({ length: 8 }, async () => (await (await c.submit({ ...slow(s, 1500), retry: { count: 0 }, pacing: { gap_ms: [0, 0] } })).json()).id));
  const jobs = await Promise.all(ids.map((id) => c.wait(id, 60_000)));
  assert.ok(jobs.every((j) => j.status === 'done' && j.result.html.includes(MARKER)), JSON.stringify(jobs.map((j) => j.status)));
  assert.equal(s.stats.peak, 4);
  assert.equal(browsersOf(c.worker.pid).length, 1);
});

test('AC-02.10 trickle: 12 jobs one every 700 ms, 3-4 s pages → at least 3 of 4 slots busy at once; all done', async () => {
  const s = await t.site();
  const c = await t.stack({ SLOTS: '4' });
  await run(c, { engine: 'browser', url: s.url + uniq('/static') }, 30_000); // warm-up: the browser is up
  s.stats.peak = 0;
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const res = await c.submit({ ...slow(s, 3000 + (i % 2) * 1000), retry: { count: 0 }, pacing: { gap_ms: [0, 0] } });
    ids.push((await res.json()).id);
    await sleep(700);
  }
  const jobs = await Promise.all(ids.map((id) => c.wait(id, 60_000)));
  assert.ok(jobs.every((j) => j.status === 'done'), JSON.stringify(jobs.map((j) => j.status)));
  assert.ok(s.stats.peak >= 3 && s.stats.peak <= 4, `peak ${s.stats.peak}`);
});

// One worker with a 3 s browser idle time and a DISPLAY that points at "the desktop" (nothing listens on :77).
let idle: Awaited<ReturnType<typeof t.stack>>;
const idleJob = async () => run((idle ??= await t.stack({ BROWSER_IDLE_MS: '3000', DISPLAY: ':77' })), { engine: 'browser', url: (await t.site()).url + uniq('/static') }, 30_000);

test('AC-02.11 with BROWSER_IDLE_MS=3000 the browser is gone after 3 s idle and relaunches for the next job', async () => {
  const j1 = await idleJob();
  assert.equal(j1.result.outcome, 'ok');
  const [first] = browsersOf(idle.worker.pid);
  assert.ok(first);
  const t0 = Date.now();
  await until(() => !alive(first.pid), 30_000);
  assert.ok(Date.now() - t0 >= 1500, 'the browser must stay up for the idle time');
  assert.equal(browsersOf(idle.worker.pid).length, 0);
  const j2 = await idleJob();
  assert.equal(j2.result.outcome, 'ok');
  const [second] = browsersOf(idle.worker.pid);
  assert.ok(second && second.pid !== first.pid);
});

test('AC-02.15 headful jobs run on the worker\'s Xvfb even when DISPLAY points elsewhere; one Xvfb for the worker, not one per launch', async (t0) => {
  await idleJob(); // by now this is the third launch of the worker's browser
  const xvfbs = xvfbsOf(idle.worker.pid);
  assert.equal(xvfbs.length, 1, JSON.stringify(xvfbs));
  const display = displayOf(xvfbs[0].pid);
  assert.match(display ?? '', /^:\d+$/);
  assert.notEqual(display, ':77');
  const [main] = browsersOf(idle.worker.pid);
  assert.ok(main.cmd.includes('--ozone-platform=x11'), 'Chromium must not go native Wayland');
  // the window is on that display: the root window is no longer black
  const shot = spawnSync('import', ['-display', display!, '-window', 'root', '-resize', '8x8!', 'txt:-'], { encoding: 'utf8' });
  if (shot.error) t0.diagnostic('ImageMagick `import` not installed: skipped the "window is on the Xvfb" check');
  else assert.ok(shot.stdout.split('\n').slice(1).some((l) => /#(?!000000)[0-9A-F]{6}/.test(l)), shot.stdout.slice(0, 300));
  await until(() => browsersOf(idle.worker.pid).length === 0, 30_000);
  await idleJob(); // and a fourth
  assert.deepEqual(xvfbsOf(idle.worker.pid).map((x) => x.pid), xvfbs.map((x) => x.pid), 'same Xvfb after another launch');
});

test('AC-02.12 SIGKILL the browser mid-job → worker_error, re-queued, then ok; the worker survives and launches a new browser', async () => {
  const s = await t.site();
  const c = await t.stack();
  await run(c, { engine: 'browser', url: s.url + uniq('/static') }, 30_000);
  const [victim] = browsersOf(c.worker.pid);
  const xvfb = xvfbsOf(c.worker.pid).map((x) => x.pid);
  const key = `k${Date.now()}`;
  const res = await c.submit({ engine: 'browser', url: s.url + uniq(`/slow?key=${key}&ms=20000`), retry: { count: 0 }, pacing: { gap_ms: [0, 0] } });
  const id = (await res.json()).id;
  await until(() => s.requests.some((r) => r.includes(`key=${key}`))); // the page is being served: the job is mid-flight
  process.kill(victim.pid, 'SIGKILL');
  const done = await c.wait(id, 60_000);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.deepEqual(done.attempts.map((a: { outcome: string }) => a.outcome), ['worker_error', 'ok']);
  assert.ok(alive(c.worker.pid));
  const [fresh] = browsersOf(c.worker.pid);
  assert.ok(fresh && fresh.pid !== victim.pid);
  assert.deepEqual(xvfbsOf(c.worker.pid).map((x) => x.pid), xvfb, 'the same single Xvfb');
  // a stopped worker takes its browsers and Xvfb with it
  const tree = descendants(c.worker.pid).map((p) => p.pid);
  assert.ok(tree.length >= 2);
  await c.worker.kill('SIGTERM');
  await until(() => !tree.some(alive), 30_000);
});

test('AC-02.12 stopping the worker during a browser launch leaves no orphan', async () => {
  const s = await t.site();
  const c = await t.stack();
  await c.submit({ engine: 'browser', url: s.url + uniq('/static'), retry: { count: 0 } });
  await until(() => descendants(c.worker.pid).length > 0, 45_000, 5); // Xvfb or Chromium is starting
  const seen = new Set<number>();
  const watch = setInterval(() => descendants(c.worker.pid).forEach((p) => seen.add(p.pid)), 5);
  try {
    await c.worker.kill('SIGTERM');
  } finally {
    clearInterval(watch);
  }
  descendants(c.worker.pid).forEach((p) => seen.add(p.pid));
  assert.ok(seen.size > 0);
  await until(() => ![...seen].some(alive), 30_000);
});

test('the browser\'s first tab is never used or closed: each job gets a fresh tab', async () => {
  const s = await t.site();
  const c = await t.stack();
  await run(c, { engine: 'browser', url: s.url + uniq('/static') }, 30_000);
  const [main] = browsersOf(c.worker.pid);
  const profile = /--user-data-dir=(\S+)/.exec(main.cmd)![1];
  const port = readFileSync(`${profile}/DevToolsActivePort`, 'utf8').split('\n')[0];
  const pages = async () => ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { id: string; type: string; url: string }[]).filter((p) => p.type === 'page');
  const [first] = await pages();
  assert.equal(first.url, 'about:blank');
  const id = (await (await c.submit({ engine: 'browser', url: s.url + uniq('/slow?ms=2500'), retry: { count: 0 } })).json()).id;
  await until(() => s.stats.inflight > 0);
  const during = await pages();
  assert.equal(during.length, 2, JSON.stringify(during));
  assert.ok(during.some((p) => p.id === first.id && p.url === 'about:blank'), 'the first tab is untouched while the job runs');
  assert.equal((await c.wait(id, 30_000)).status, 'done');
  const hang = await run(c, { engine: 'browser', url: s.url + uniq('/hang'), wait: { timeout_ms: 1000 } }, 30_000);
  assert.equal(hang.result.outcome, 'timeout');
  await sleep(500);
  assert.deepEqual((await pages()).map((p) => p.id), [first.id], 'only the first tab is left: every job tab was closed');
});

test('a browser that cannot be spawned (missing, a directory, bad shebang, CRLF shebang, not executable) is a launch error: worker_error, re-queued free, 4 attempts, the worker survives', { timeout: 28_000 }, async () => {
  const s = await t.site();
  const dir = tempDir();
  t.dirs.push(dir);
  const script = (name: string, body: string) => (writeFileSync(`${dir}/${name}`, body, { mode: 0o755 }), `${dir}/${name}`);
  const paths = [
    '/nonexistent/chromium',
    '/usr/bin', // a directory: spawn EACCES, which the X_OK pre-flight lets through
    script('bad-interp.sh', '#!/nonexistent/interp\n'),
    script('crlf.sh', '#!/bin/sh\r\nexit 1\r\n'),
    '/etc/hostname',
  ];
  for (const path of paths) {
    const c = await t.stack({ CHROME_PATH: path });
    const job = await run(c, { engine: 'browser', url: s.url + uniq('/static') }, 15_000);
    assert.equal(job.status, 'failed', path);
    assert.equal(job.error.class, 'worker_error', path);
    assert.match(job.error.message, /cannot launch the browser/, path);
    assert.deepEqual(job.attempts.map((a: { outcome: string }) => a.outcome), ['worker_error', 'worker_error', 'worker_error', 'worker_error'], path);
    assert.ok(alive(c.worker.pid), `the worker survives ${path}`);
    assert.equal(browsersOf(c.worker.pid).length, 0, `no browser is left running after ${path}`); // the shared Xvfb may be up
  }
});

test('AC-02.16 a Chromium that exits at once (/bin/false) fails the launch at once: 4 attempts, failed / worker_error, ≤ 10 s in total', { timeout: 8000 }, async () => {
  const s = await t.site();
  const c = await t.stack({ CHROME_PATH: '/bin/false' });
  const t0 = Date.now();
  const job = await run(c, { engine: 'browser', url: s.url + uniq('/static') }, 7000);
  const took = Date.now() - t0;
  console.log(`AC-02.16 /bin/false: 4 attempts in ${took} ms`);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.class, 'worker_error');
  assert.equal(job.attempts.length, 4);
  assert.ok(took <= 10_000, `took ${took} ms`);
  assert.ok(alive(c.worker.pid));
  assert.equal(browsersOf(c.worker.pid).length, 0);
});

test('AC-02.16 a hung launch (a fake binary that sleeps) ends worker_error within LAUNCH_TIMEOUT_MS + 2 s per attempt, and its processes are killed', { timeout: 23_000 }, async () => {
  const s = await t.site();
  const dir = tempDir();
  t.dirs.push(dir);
  writeFileSync(`${dir}/hang.sh`, '#!/bin/sh\nsleep 300\n', { mode: 0o755 });
  const c = await t.stack({ CHROME_PATH: `${dir}/hang.sh`, LAUNCH_TIMEOUT_MS: '1500' });
  const t0 = Date.now();
  const job = await run(c, { engine: 'browser', url: s.url + uniq('/static'), browser: { headless: true } }, 20_000);
  const took = Date.now() - t0;
  console.log(`AC-02.16 hung launch: 4 attempts in ${took} ms`);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.class, 'worker_error');
  assert.match(job.error.message, /no DevTools endpoint after 1500 ms/);
  assert.equal(job.attempts.length, 4);
  assert.ok(took <= 4 * (1500 + 2000), `took ${took} ms`);
  assert.ok(alive(c.worker.pid));
  assert.deepEqual(descendants(c.worker.pid).filter((p) => /hang\.sh|sleep/.test(p.cmd)).map((p) => p.pid), [], 'the fake binary and its sleep are killed');
});

test('AC-02.16 a job wait stops as soon as the worker it depends on exits, and says so', { timeout: 5000 }, async () => {
  const s = await t.site();
  const c = await t.stack();
  process.kill(c.worker.pid, 'SIGKILL');
  await until(() => !alive(c.worker.pid), 3000);
  const t0 = Date.now();
  await assert.rejects(run(c, { engine: 'browser', url: s.url + uniq('/static') }, 4000), /worker \d+ exited \(code null, signal SIGKILL\)/);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});
