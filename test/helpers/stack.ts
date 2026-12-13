import assert from 'node:assert/strict';
import { setup, sleep, type Ctx } from './api.js';
import { alive, allProcs, descendants } from './procs.js';
import { rmDir, startWorker, tempDir, type Hub, type Worker } from './hub.js';
import { startSite, type Site } from '../fixtures/site.js';

// Hub + worker + fixture sites for browser tests; `cleanup` stops them all (workers with SIGTERM: they must take their browsers with them).
export function makeStack() {
  const dirs: string[] = [];
  const hubs: Hub[] = [];
  const workers: Worker[] = [];
  const sites: Site[] = [];
  const tmps: string[] = [];
  let n = 0;
  return {
    uniq: (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`,
    site: async (host = '127.0.0.1') => sites[sites.push(await startSite(host)) - 1],
    // 127.0.0.1 and localhost allowed at submit; the worker (named w1) allows 127.0.0.1 and the extra hosts
    async stack(workerEnv: Record<string, string> = {}, hubEnv: Record<string, string> = {}) {
      const c = await setup(dirs[dirs.push(tempDir()) - 1], { SSRF_ALLOW_HOSTS: '127.0.0.1,localhost', ...hubEnv });
      hubs.push(c.hub);
      // TMPDIR is the worker's own: its Chromium profiles live there, so a leftover browser is found by that path
      const tmp = tempDir();
      dirs.push(tmp);
      tmps.push(tmp);
      const worker = await startWorker(c.hub.url, c.workerKey, { WORKER_NAME: 'w1', SSRF_ALLOW_HOSTS: '127.0.0.1', TMPDIR: tmp, ...workerEnv });
      workers.push(worker);
      return Object.assign(c, { worker });
    },
    run: async (c: Ctx, spec: object, ms?: number) => {
      const res = await c.submit({ retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...spec });
      assert.equal(res.status, 202, await res.clone().text());
      return c.wait((await res.json()).id, ms);
    },
    async cleanup() {
      const tree = workers.flatMap((w) => descendants(w.pid).map((p) => p.pid));
      await Promise.all(workers.map((w) => w.kill('SIGTERM')));
      // after the worker stops no Chromium or Xvfb it started remains
      for (let i = 0; i < 100 && tree.some(alive); i++) await sleep(50);
      assert.deepEqual(tree.filter(alive), [], 'processes left behind by the workers');
      assert.deepEqual(allProcs().filter((p) => tmps.some((d) => p.cmd.includes(`--user-data-dir=${d}`))).map((p) => p.pid), [], 'Chromium left behind');
      await Promise.all(hubs.map((h) => h.stop()));
      await Promise.all(sites.map((s) => s.close()));
      dirs.forEach(rmDir);
    },
  };
}
