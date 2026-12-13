// Timing benchmark (a .bench file: run ALONE after the parallel test files, so their load doesn't skew the p95). AC-08.7.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from '../helpers/api.js';
import { startFakeBq, until } from '../helpers/bq.js';
import { addWorker } from '../helpers/fleet.js';
import { rmDir, tempDir, type Hub, type Worker } from '../helpers/hub.js';
import { startSite } from '../fixtures/site.js';

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGKILL')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

const spec = (url: string) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url });

test('AC-08.7 a BigQuery that hangs 30 s per request does not slow dispatch: claim p95 < 50 ms, 20 jobs in 15 s, requests give up at 10 s', { timeout: 45_000 }, async () => {
  dirs.push(tempDir());
  const f = await startFakeBq(dirs[0]);
  closers.push(f.close);
  const s = await startSite();
  closers.push(s.close);
  f.set('hang'); // from the first request on: the dataset call at boot hangs too
  dirs.push(tempDir());
  const c = await setup(dirs[1], {
    SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200', BQ_PROJECT: 'p', BQ_DATASET: 'd', BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, GOOGLE_APPLICATION_CREDENTIALS: f.saFile, BQ_FLUSH_MS: '100',
    // BQ_TIMEOUT_MS is not set: the default is the deadline under test
  });
  hubs.push(c.hub);
  await until('the hub to ask BigQuery (and hang)', () => f.hung.length >= 1, 3000);

  // claim + result by a stub worker, 40 jobs (the warm-up one first)
  const urls = Array.from({ length: 41 }, (_, i) => `${s.url}/static?n=${i}`);
  const ids = await Promise.all(urls.map(async (u) => (await (await c.submit(spec(u))).json()).id));
  const times: number[] = [];
  for (let i = 0; i < ids.length; i++) {
    const t0 = performance.now();
    const r = await c.claim();
    const took = performance.now() - t0;
    assert.equal(r.jobs.length, 1);
    assert.equal((await c.result(r.jobs[0].attempt_id)).applied, true);
    if (i > 0) times.push(took);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`claim p95 ${p95.toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms while BigQuery hangs`);
  assert.ok(p95 < 50, `p95 ${p95} ms`);

  // 20 jobs by a real worker, also while BigQuery hangs
  const w = await addWorker(c, 'wa', 'http://127.0.0.1:1/', { SLOTS: '4' });
  workers.push(w);
  c.dead = () => w.exited();
  const t0 = Date.now();
  const batch = await (await c.submit({ jobs: Array.from({ length: 20 }, (_, i) => spec(`${s.url}/static?b=${i}`)) })).json();
  for (const t of batch.tickets) assert.equal((await c.wait(t.id, 15_000)).status, 'done');
  assert.ok(Date.now() - t0 < 15_000, `20 jobs took ${Date.now() - t0} ms`);

  // the hub gives up on a request at its own deadline (default 10 s), long before the fake's 30 s
  const closed = await until('a hung request closed by the hub', () => f.hung.find((h) => h.closedAfter !== undefined), 12_000, c.dead);
  assert.ok(closed.closedAfter! >= 9000 && closed.closedAfter! <= 11_000, `the hub gave up after ${closed.closedAfter} ms`);
});
