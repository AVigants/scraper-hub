//========== IMPORTS ==========
import { gzipSync } from 'node:zlib';
import { ClaimResponse, JobSpec, type WorkerResult } from '../contract/index.js';
import { runBrowser } from './browser-engine.js';
import { EXITS, exitsChanged, probeExit, routeOf } from './exits.js';
import { type EngineResult, runHttp } from './http-engine.js';

//========== VARIABLES ==========
export type Cfg = { hubUrl: string; key: string; name: string; slots: number; pollMs: number; allowHosts: string[]; version: string };

const LABELS = ['http', 'browser', 'headful']; // what this worker offers; the hub ignores it unless it runs with EXAM_OFF (labels come from the exam)
const HUB_TIMEOUT_MS = 20_000;
const CLAIM_HOLD_MS = 25_000; // an idle worker asks the hub to hold its claim this long (the hub may hold less)
const RESULT_TRIES = 10;
const MAX_RENEW_MS = 15_000;

//========== HELPER FUNCTIONS ==========
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function post(cfg: Cfg, path: string, body: unknown, gzip = false, timeoutMs = HUB_TIMEOUT_MS, abort?: AbortSignal) {
  const json = JSON.stringify(body);
  return fetch(cfg.hubUrl + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) },
    body: gzip ? gzipSync(json) : json,
    signal: abort ? AbortSignal.any([AbortSignal.timeout(timeoutMs), abort]) : AbortSignal.timeout(timeoutMs),
  });
}

// Same attempt_id on every try: the hub applies it once, so retrying after a 502 (Cloudflare in front of a big POST) is safe.
async function postResult(cfg: Cfg, result: WorkerResult) {
  for (let i = 0; i < RESULT_TRIES; i++) {
    try {
      const res = await post(cfg, '/v1/worker/result', result, true);
      if (res.status < 500) {
        if (res.status >= 400) log(`result ${result.attempt_id} rejected: HTTP ${res.status} ${await res.text()}`);
        return;
      }
      log(`result ${result.attempt_id}: HTTP ${res.status}, retrying`);
    } catch (e) {
      log(`result ${result.attempt_id}: ${(e as Error).message}, retrying`);
    }
    await sleep(Math.min(5000, 250 * 2 ** i));
  }
  log(`result ${result.attempt_id}: gave up; the lease will expire and the hub re-queues the job`);
}

// examOrigin: set by the hub on an exam job only; its host is let through the SSRF guard for this one job (a normal job to it is refused).
async function runJob(cfg: Cfg, attemptId: string, rawSpec: unknown, exitName?: string, examOrigin?: string): Promise<void> {
  const route = routeOf(exitName);
  let out: EngineResult;
  try {
    const spec = JobSpec.parse(rawSpec);
    const allow = examOrigin ? [...cfg.allowHosts, new URL(examOrigin).hostname.replace(/^\[|\]$/g, '')] : cfg.allowHosts;
    out = spec.engine === 'http' ? await runHttp(spec, allow, route) : await runBrowser(spec, allow, route);
  } catch (e) {
    out = { outcome: 'worker_error', http_status: null, final_url: null, scraped_at: new Date().toISOString(), error: (e as Error).message, data: null, warnings: [], timings: { queue_ms: 0, nav_ms: 0, challenge_ms: 0, script_ms: 0, total_ms: 0 } };
  }
  // A network failure through a proxy exit may be the exit, not the site: if its IP echo fails too, the exit is down (it is reported at once) and the hub re-runs the job elsewhere for free.
  if (out.outcome === 'network' && route.url && !(await probeExit(route))) out = { ...out, outcome: 'worker_error', error: `exit_dead: ${route.exit.name}` };
  await postResult(cfg, { attempt_id: attemptId, ...out });
}

//========== MAIN ==========
// claim → run → post the result, with leases renewed while jobs run. Never returns.
export async function runLoop(cfg: Cfg): Promise<never> {
  const active = new Set<string>();
  let leaseMs = 60_000;
  let lastRenew = Date.now();
  let failures = 0;

  for (;;) {
    let t0 = Date.now();
    try {
      if (active.size && Date.now() - lastRenew >= Math.min(MAX_RENEW_MS, leaseMs / 3)) {
        lastRenew = Date.now();
        await post(cfg, '/v1/worker/lease', { attempt_ids: [...active] });
      }
      const free = cfg.slots - active.size;
      let started = 0;
      if (free > 0) {
        // Hold only while idle: a worker with a job running must keep renewing its leases and notice free slots, so it polls.
        const hold = active.size ? 0 : CLAIM_HOLD_MS;
        t0 = Date.now();
        // a changed public IP drops the held claim: the hub must hear of it now, not when the claim ends
        const ac = new AbortController();
        const onChange = () => ac.abort();
        exitsChanged.addEventListener('change', onChange, { once: true });
        const res = await post(cfg, '/v1/worker/claim', { free, labels: LABELS, exits: EXITS, version: cfg.version, hold_ms: hold }, false, hold + HUB_TIMEOUT_MS, ac.signal).finally(() => exitsChanged.removeEventListener('change', onChange));
        if (!res.ok) throw new Error(`claim: HTTP ${res.status} ${await res.text()}`);
        const claim = ClaimResponse.parse(await res.json());
        leaseMs = claim.lease_ms;
        for (const { attempt_id, job, exit, exam_origin } of claim.jobs) {
          active.add(attempt_id);
          started++;
          log(`start ${job.id} (attempt ${attempt_id})`);
          void runJob(cfg, attempt_id, job.spec, exit?.name, exam_origin).finally(() => active.delete(attempt_id));
        }
      }
      failures = 0;
      if (!started && Date.now() - t0 < 1000) await sleep(cfg.pollMs); // a claim the hub held is the wait already
    } catch (e) {
      if ((e as Error).name === 'AbortError') continue; // our own abort: the exits changed
      log(`hub unreachable or unhappy: ${(e as Error).message}`);
      await sleep(Math.min(10_000, cfg.pollMs * 2 ** Math.min(failures++, 6)));
    }
  }
}
