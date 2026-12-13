import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, sleep, type Ctx } from './api.js';
import { alive, allProcs, descendants } from './procs.js';
import { key, rmDir, startWorker, tempDir, type Hub, type Worker } from './hub.js';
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
    dirs,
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
      c.dead = () => worker.exited();
      return Object.assign(c, { worker });
    },
    // Another worker (own key and TMPDIR) on the same hub; `ctx.dead` then fails a wait when either worker is gone.
    async worker(c: Ctx, name: string, env: Record<string, string> = {}) {
      const tmp = tempDir();
      dirs.push(tmp);
      tmps.push(tmp);
      const w = await startWorker(c.hub.url, key(c.hub.dataDir, 'worker', name).key!, { WORKER_NAME: name, SSRF_ALLOW_HOSTS: '127.0.0.1', TMPDIR: tmp, ...env });
      workers.push(w);
      const prev = c.dead;
      c.dead = () => prev?.() ?? w.exited();
      return w;
    },
    run: async (c: Ctx, spec: object, ms?: number) => {
      const res = await c.submit({ retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, ...spec });
      assert.equal(res.status, 202, await res.clone().text());
      return c.wait((await res.json()).id, ms);
    },
    // Everything is stopped even when an assertion fails (a test file must never hang); leftovers are SIGKILLed, then reported.
    async cleanup() {
      const tree = workers.flatMap((w) => descendants(w.pid).map((p) => p.pid));
      const mine = () => allProcs().filter((p) => tmps.some((d) => p.cmd.includes(d))).map((p) => p.pid);
      const leftCmds = new Map<number, string>();
      let left: number[] = [];
      let browsers: number[] = [];
      try {
        await Promise.allSettled(workers.map((w) => w.kill('SIGTERM')));
        // after the worker stops no Chromium or Xvfb it started remains: wait for the whole tree, with a deadline
        for (let i = 0; i < 300 && (tree.some(alive) || mine().length); i++) await sleep(50);
        left = tree.filter(alive);
        for (const p of allProcs()) if (left.includes(p.pid)) leftCmds.set(p.pid, p.cmd.slice(0, 120));
        for (const pid of left) if (!leftCmds.has(pid)) leftCmds.set(pid, `state ${readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0]} (no command line)`);
        browsers = mine();
      } finally {
        for (const pid of [...left, ...browsers]) try { process.kill(pid, 'SIGKILL'); } catch {}
        await Promise.allSettled(hubs.map((h) => h.stop()));
        await Promise.allSettled(sites.map((s) => s.close()));
        dirs.forEach(rmDir);
      }
      assert.deepEqual(left.map((pid) => `${pid} ${leftCmds.get(pid)}`), [], 'processes left behind by the workers');
      assert.deepEqual(browsers, [], 'Chromium left behind');
    },
  };
}
