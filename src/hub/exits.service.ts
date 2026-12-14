import { Injectable } from '@nestjs/common';
import type { Exit } from '../contract/index.js';
import { config } from './config.js';
import { Db } from './db.js';
import { Pacing } from './pacing.service.js';
import type { WorkerRow } from './workers.service.js';

// An exit with the identity the ledger and pacing key on: its public IP; unknown (no IP echo answered yet) = private to that worker + exit.
export type Slot = Exit & { ip: string };
export const slotOf = (workerId: number, e: Exit): Slot => ({ ...e, ip: e.public_ip ?? `worker${workerId}:${e.name}` });

const DIRECT: Exit = { name: 'direct', pool: 'direct', country: null, public_ip: null, up: true };

// A job's `proxy` as the queue carries it (label `via:<proxy>`): any = every exit, direct, <pool>, <pool>:<country>.
export const viaOf = (labels: readonly string[]) => labels.find((l) => l.startsWith('via:'))?.slice(4) ?? 'any';
// proxy:<pool> is earned by the exit check, not declared: the worker's IP echo answered through a live exit of that pool.
export const proxyLabels = (exits: readonly Pick<Exit, 'pool' | 'up'>[]) => [...new Set(exits.filter((e) => e.up && e.pool !== 'direct').map((e) => `proxy:${e.pool}`))];
export function matches(e: Pick<Exit, 'pool' | 'country' | 'up'>, via: string) {
  if (!e.up) return false;
  if (via === 'any') return true;
  const [pool, country] = via.split(':');
  return e.pool === pool && (!country || e.country?.toLowerCase() === country.toLowerCase());
}

// The exits workers report on every claim, and who can still take a job on a site.
@Injectable()
export class Exits {
  private readonly last = new Map<number, string>(); // worker id → the exits last written (a claim that changes nothing writes nothing)

  constructor(
    private readonly db: Db,
    private readonly pacing: Pacing,
  ) {}

  // A claim without exits (an older worker, a test stub) is one `direct` exit with an unknown IP.
  update(worker: WorkerRow, reported: Exit[]): Slot[] {
    const exits = reported.length ? reported : [DIRECT];
    const json = JSON.stringify(exits);
    if (this.last.get(worker.id) !== json) {
      const now = new Date().toISOString();
      this.db.tx(() => {
        this.db.prepare('DELETE FROM exits WHERE worker_id = ?').run(worker.id);
        for (const e of exits) this.db.prepare('INSERT INTO exits (worker_id, name, pool, country, public_ip, up, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(worker.id, e.name, e.pool, e.country, e.public_ip, e.up ? 1 : 0, now);
      });
      this.last.set(worker.id, json);
    }
    return exits.map((e) => slotOf(worker.id, e));
  }

  // Workers seen within ONLINE_MS, with their exits.
  online() {
    const since = new Date(Date.now() - config().onlineMs).toISOString();
    const workers = this.db.prepare('SELECT id, name, labels, version, last_seen, exam_at FROM workers WHERE last_seen >= ? ORDER BY id').all(since) as { id: number; name: string; labels: string; version: string | null; last_seen: string; exam_at: string | null }[];
    return workers.map((w) => {
      const exits = (this.db.prepare('SELECT name, pool, country, public_ip, up FROM exits WHERE worker_id = ? ORDER BY name').all(w.id) as (Omit<Exit, 'up'> & { up: number })[]).map((e) => slotOf(w.id, { ...e, up: !!e.up }));
      return { ...w, labels: [...(JSON.parse(w.labels) as string[]), ...proxyLabels(exits)], exits };
    });
  }

  // Can any online exit run a job for `site` needing `labels`, skipping `tried` IPs? 'none' = workers are online but none holds the labels;
  // 'closed' = some does, but each of its exits (in the job's pool, and up) is benched on the site or already tried; 'idle' = no worker is online (the hub just started, or
  // they are between polls: the job waits). A worker that has not been graded yet may still earn any label: it counts.
  verdict(site: string, labels: string[], tried: ReadonlySet<string> = new Set()): 'ok' | 'none' | 'closed' | 'idle' {
    const now = Date.now();
    const via = viaOf(labels);
    let seen = false;
    const online = this.online();
    for (const w of online) {
      if (w.exam_at && !labels.every((l) => l.startsWith('via:') || w.labels.includes(l))) continue;
      for (const e of w.exits) {
        if (!matches(e, via)) continue;
        seen = true;
        if (!tried.has(e.ip) && !this.pacing.isBenched(e.ip, site, now)) return 'ok';
      }
    }
    return seen ? 'closed' : online.length ? 'none' : 'idle';
  }
}
