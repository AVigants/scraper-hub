import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Ctx, sleep } from './api.js';
import { key, startWorker, type Worker } from './hub.js';

export type Echo = { url: string; set: (ip: string) => void; close: () => Promise<void> };

// A local IP echo (a worker's EXIT_IP_URL): answers whatever IP the test set, as Cloudflare's trace lines or as a bare IP.
export async function startEcho(ip: string, style: 'trace' | 'bare' = 'trace'): Promise<Echo> {
  let current = ip;
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(style === 'trace' ? `fl=1\nh=echo\nip=${current}\nts=1\n` : `${current}\n`));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    set: (v) => void (current = v),
    close: () => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())),
  };
}

// An IP echo that says the address the request came from: behind a shim that connects out from 127.0.0.<n> (bindIp) every exit shows its own IP.
export async function startPeerEcho(): Promise<Echo> {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(`ip=${req.socket.remoteAddress!.replace('::ffff:', '')}\n`));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, set: () => {}, close: () => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())) };
}

export const exitOf = (ip: string | null, name = 'direct') => ({ name, pool: 'direct', country: null, public_ip: ip });

// A real worker with its own key and its own IP echo; `ip` is what the echo says.
export async function addWorker(c: Ctx, name: string, echoUrl: string, env: Record<string, string> = {}): Promise<Worker> {
  const k = key(c.hub.dataDir, 'worker', name).key!;
  return startWorker(c.hub.url, k, { WORKER_NAME: name, SSRF_ALLOW_HOSTS: '127.0.0.1,127.0.0.2,127.0.0.3', EXIT_IP_URL: echoUrl, ...env });
}

export const fleetOf = async (c: Ctx) => (await fetch(`${c.hub.url}/v1/fleet`, { headers: { authorization: `Bearer ${c.clientKey}` } })).json() as Promise<any>;

// Polls the fleet until `pred` holds; fails at `ms` (and at once when `dead()` says a process it needs is gone).
export async function fleetWhen(c: Ctx, pred: (f: any) => boolean, ms = 5000, dead?: () => string | null) {
  const end = Date.now() + ms;
  for (;;) {
    const f = await fleetOf(c);
    if (pred(f)) return f;
    const d = dead?.();
    if (d) throw new Error(d);
    if (Date.now() > end) throw new Error(`fleet never matched: ${JSON.stringify(f).slice(0, 600)}`);
    await sleep(50);
  }
}

// A stub worker's claim: its own key, its own exits; `hold_ms: 0` so an empty answer is immediate.
export async function claimAs(c: Ctx, workerKey: string, ips: (string | null)[], free = 1) {
  const res = await c.post('/v1/worker/claim', { free, labels: ['http'], exits: ips.map((ip, i) => exitOf(ip, i ? `x${i}` : 'direct')), version: 'test', hold_ms: 0 }, { key: workerKey });
  return (await res.json()) as { jobs: { attempt_id: string; job: { id: string; spec: any }; exit: any }[] };
}

export const reply = (c: Ctx, workerKey: string, attemptId: string, outcome: string, extra: object = {}) =>
  c.post('/v1/worker/result', { attempt_id: attemptId, outcome, http_status: outcome === 'blocked' ? 403 : outcome === 'ok' ? 200 : null, final_url: null, scraped_at: new Date().toISOString(), ...extra }, { key: workerKey }).then((r) => r.json()) as Promise<{ applied: boolean }>;
