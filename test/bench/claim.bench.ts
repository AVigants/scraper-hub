// Timing benchmark (a .bench file, not .test: the parallel glob skips it), run ALONE by `npm test` (after the parallel files): a p95 measured while other test files hog the CPU
// measures their load, not the claim path. Seeding the 50,000 jobs happens outside the timed loop.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, type Ctx } from '../helpers/api.js';
import { rmDir, tempDir, type Hub } from '../helpers/hub.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  dirs.forEach(rmDir);
});

const spec = (url: string) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url });
async function submitMany(c: Ctx, items: object[]) {
  for (let i = 0; i < items.length; i += 1000) {
    const res = await c.submit({ jobs: items.slice(i, i + 1000) });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).rejected.length, 0);
  }
}

test('AC-03.8 benchmark: with 50,000 queued jobs a claim answers in < 50 ms at p95', { timeout: 300_000 }, async () => {
  const sites = Array.from({ length: 50 }, (_, i) => `127.0.0.${i + 1}`);
  dirs.push(tempDir());
  const c = await setup(dirs[0], { SSRF_ALLOW_HOSTS: sites.join(','), CLAIM_HOLD_MS: '200' });
  hubs.push(c.hub);
  for (const s of sites) await submitMany(c, Array.from({ length: 1000 }, (_, j) => spec(`http://${s}/p?i=${j}`)));
  const times: number[] = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    const r = await c.claim(4);
    times.push(performance.now() - t0);
    assert.equal(r.jobs.length, 4);
  }
  times.sort((x, y) => x - y);
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`claim p95 ${p95.toFixed(1)} ms, max ${times[times.length - 1].toFixed(1)} ms with 50,000 queued`);
  assert.ok(p95 < 50, `p95 ${p95} ms`);
});
