import { gzipSync } from 'node:zlib';
import { key, startHub, type Hub } from './hub.js';

export const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Ctx = {
  hub: Hub;
  clientKey: string;
  workerKey: string;
  submit: (spec: object, k?: string) => Promise<Response>;
  get: (id: string, k?: string) => Promise<Response>;
  del: (id: string, k?: string) => Promise<Response>;
  batch: (id: string, qs?: string, k?: string) => Promise<Response>;
  delBatch: (id: string, k?: string) => Promise<Response>;
  claim: (free?: number, labels?: string[]) => Promise<{ lease_ms: number; jobs: { attempt_id: string; job: { id: string; spec: any } }[] }>;
  post: (path: string, body: unknown, opts?: { gzip?: boolean; key?: string }) => Promise<Response>;
  result: (attemptId: string, extra?: object) => Promise<any>;
  waitFor: (id: string, pred: (job: any) => boolean, ms?: number) => Promise<any>;
  wait: (id: string, ms?: number) => Promise<any>;
  dead?: () => string | null; // set when the job needs a worker: a wait stops, naming the exit, once that worker is gone
};

// A hub plus a client key and a worker key ("w1"), with small request helpers.
export async function setup(dataDir: string, hubEnv: Record<string, string> = {}): Promise<Ctx> {
  const hub = await startHub(dataDir, hubEnv);
  return bind(hub, dataDir);
}

export function bind(hub: Hub, dataDir: string, names = { client: 'ducky', worker: 'w1' }): Ctx {
  const clientKey = key(dataDir, 'client', names.client).key!;
  const workerKey = key(dataDir, 'worker', names.worker).key!;
  const auth = (k: string) => ({ authorization: `Bearer ${k}` });
  const ctx: Ctx = {
    hub, clientKey, workerKey,
    submit: (spec, k = clientKey) => fetch(hub.url + '/v1/jobs', { method: 'POST', headers: { ...auth(k), 'content-type': 'application/json' }, body: JSON.stringify(spec) }),
    get: (id, k = clientKey) => fetch(`${hub.url}/v1/jobs/${id}`, { headers: auth(k) }),
    del: (id, k = clientKey) => fetch(`${hub.url}/v1/jobs/${id}`, { method: 'DELETE', headers: auth(k) }),
    batch: (id, qs = '', k = clientKey) => fetch(`${hub.url}/v1/batches/${id}${qs}`, { headers: auth(k) }),
    delBatch: (id, k = clientKey) => fetch(`${hub.url}/v1/batches/${id}`, { method: 'DELETE', headers: auth(k) }),
    post: (path, body, { gzip = false, key: k = workerKey } = {}) =>
      fetch(hub.url + path, {
        method: 'POST',
        headers: { ...auth(k), 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) },
        body: gzip ? gzipSync(JSON.stringify(body)) : JSON.stringify(body),
      }),
    claim: async (free = 1, labels = ['http']) => (await ctx.post('/v1/worker/claim', { free, labels, version: 'test' })).json(),
    result: async (attemptId, extra = {}) =>
      (await ctx.post('/v1/worker/result', { attempt_id: attemptId, outcome: 'ok', http_status: 200, final_url: 'http://127.0.0.1/x', scraped_at: new Date().toISOString(), html: '<p>x</p>', timings: { total_ms: 5 }, ...extra }, { gzip: true })).json(),
    waitFor: async (id, pred, ms = 10_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const job = await (await ctx.get(id)).json();
        if (pred(job)) return job;
        const dead = ctx.dead?.();
        if (dead) throw new Error(`${dead}\nwhile waiting on ${id}: ${JSON.stringify(job).slice(0, 300)}`);
        if (Date.now() > end) throw new Error(`timed out waiting on ${id}: ${JSON.stringify(job).slice(0, 500)}`);
        await sleep(50);
      }
    },
    wait: (id, ms) => ctx.waitFor(id, (j) => ['done', 'failed', 'cancelled'].includes(j.status), ms),
  };
  return ctx;
}
