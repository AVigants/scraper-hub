import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from '../helpers/api.js';
import { fleetOf, fleetWhen } from '../helpers/fleet.js';
import { browsersOf } from '../helpers/procs.js';
import { makeStack } from '../helpers/stack.js';
import { tempDir } from '../helpers/hub.js';

const t = makeStack();
after(t.cleanup);
const { uniq } = t;
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium-browser';
const EXAM = { EXAM_OFF: '' }; // the exam is on (the helpers turn it off by default)
const wk = (f: any, name: string) => f.workers.find((w: any) => w.name === name);
const ALL = ['browser', 'headful', 'http'];
const graded = (c: any, name: string, ms: number) => fleetWhen(c, (f) => wk(f, name)?.exam_at && !wk(f, name).examining, ms, c.dead);

test('AC-06.1 a worker with a browser earns http, browser and headful, graded within 15 s of its first claim', { timeout: 45_000 }, async () => {
  const t0 = Date.now();
  const c = await t.stack({}, EXAM);
  const f = await graded(c, 'w1', 15_000);
  const took = Date.now() - t0;
  console.log(`AC-06.1 browser worker graded ${took} ms after its start`);
  assert.deepEqual(wk(f, 'w1').labels, ALL);
  assert.ok(took < 15_000);
});

test('AC-06.4 http-only and browser worker, 20 mixed jobs: none misrouted, all done within 60 s; `requires: ["x"]` fails no_capable_worker in the submit response', { timeout: 120_000 }, async () => {
  const s = await t.site();
  const c = await t.stack({ CHROME_PATH: '/nonexistent' }, EXAM);
  await t.worker(c, 'w2');
  await Promise.all([graded(c, 'w1', 20_000), graded(c, 'w2', 20_000)]);
  assert.deepEqual(wk(await fleetOf(c), 'w1').labels, ['http']);
  assert.deepEqual(wk(await fleetOf(c), 'w2').labels, ALL);
  const kinds = [
    { engine: 'http' },
    { engine: 'browser', browser: { headless: true } },
    { engine: 'browser' }, // headless: false by default = headful
    { engine: 'http', requires: ['x'] },
  ];
  const t0 = Date.now();
  const tickets = [];
  for (let i = 0; i < 20; i++) {
    const kind = kinds[i % 4];
    const res = await c.submit({ retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url: s.url + uniq('/static'), ...kind });
    assert.equal(res.status, 202);
    tickets.push({ kind, ...(await res.json()) });
  }
  const jobs = await Promise.all(tickets.map(async (tk) => ({ tk, job: await c.wait(tk.id, 60_000) })));
  console.log(`AC-06.4 20 jobs in ${Date.now() - t0} ms`);
  assert.ok(Date.now() - t0 < 60_000);
  for (const { tk, job } of jobs) {
    if (tk.kind.requires) {
      assert.equal(tk.status, 'failed');
      assert.equal(tk.error.class, 'no_capable_worker');
    } else {
      assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 300));
      if (tk.kind.engine === 'browser') assert.deepEqual(job.attempts.map((a: any) => a.worker), ['w2'], 'a browser job never reaches the http-only worker');
    }
  }
});

test('AC-06.6 the browser starts failing after the exam: browser labels go within 1 s, the job runs elsewhere for free, a re-exam gives the labels back within 15 s of the fix', { timeout: 90_000 }, async () => {
  const s = await t.site();
  const dir = tempDir();
  const flag = join(dir, 'broken');
  const wrapper = join(dir, 'chromium.sh');
  writeFileSync(wrapper, `#!/bin/sh\nif [ -e '${flag}' ]; then exit 1; fi\nexec ${CHROME} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const c = await t.stack({ CHROME_PATH: wrapper, BROWSER_IDLE_MS: '300' }, EXAM);
  assert.deepEqual(wk(await graded(c, 'w1', 20_000), 'w1').labels, ALL);
  for (const end = Date.now() + 5000; browsersOf(c.worker.pid).length && Date.now() < end; ) await sleep(100); // idle: the next job relaunches
  writeFileSync(flag, '');
  const res = await c.submit({ retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, engine: 'browser', url: s.url + uniq('/static') });
  const { id } = await res.json();
  const failed = await c.waitFor(id, (j: any) => j.attempts.some((a: any) => a.outcome === 'worker_error'), 15_000);
  const t0 = Date.now();
  const w = wk(await fleetOf(c), 'w1');
  assert.ok(!w.labels.includes('browser') && !w.labels.includes('headful'), JSON.stringify(w.labels));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(failed.status, 'queued', 'a free re-run, not a failure');

  const t1 = Date.now();
  await t.worker(c, 'w2'); // the other capable worker
  const done = await c.wait(id, 15_000);
  assert.equal(done.status, 'done', JSON.stringify(done).slice(0, 300));
  assert.equal(done.attempts.at(-1).worker, 'w2');
  assert.equal(done.attempts[0].outcome, 'worker_error');
  assert.ok(Date.now() - t1 < 15_000);

  // w1 sits the exam again while still broken, then the flag goes: its labels come back
  await sleep(1500);
  assert.ok(!wk(await fleetOf(c), 'w1').labels.includes('browser'), 'still broken, still no browser label');
  rmSync(flag);
  const t2 = Date.now();
  const f = await fleetWhen(c, (f) => wk(f, 'w1').labels.join() === ALL.join() && !wk(f, 'w1').examining, 15_000, c.dead);
  console.log(`AC-06.6 labels back ${Date.now() - t2} ms after the flag went`);
  assert.deepEqual(wk(f, 'w1').labels, ALL);
});
