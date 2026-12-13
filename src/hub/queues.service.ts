import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { type JobSpec, site as siteOf } from '../contract/index.js';
import { Db } from './db.js';

export const LANES = ['exam', 'priority', 'bulk'] as const;

// Labels a job needs: its engine plus its own `requires` (slice 06 derives the rest: headful, proxy pools).
export const labelsOf = (spec: Pick<JobSpec, 'engine' | 'requires'>) => [...new Set([spec.engine, ...spec.requires])].sort();

// One FIFO per (lane, site, labels): claim looks at each queue's head once, never at the jobs behind it.
type Q = { ids: string[]; head: number; live: number; labels: string[]; lane: string; key: string };

// In-memory state rebuilt from SQLite at boot: the queued jobs by (lane, site), plus the wake-ups for jobs finishing.
@Injectable()
export class Queues implements OnModuleDestroy {
  private readonly lanes = new Map<string, Map<string, Q>>(LANES.map((l) => [l, new Map()]));
  private readonly byId = new Map<string, Q>(); // a queued job → its queue; absent = not queued
  private readonly listeners = new Set<() => void>();
  private readonly finishers = new Map<string, Set<() => void>>();

  constructor(db: Db) {
    const rows = db.prepare("SELECT id, lane, site, labels, engine, spec FROM jobs WHERE status = 'queued' AND joined_to IS NULL ORDER BY id").all() as { id: string; lane: string; site: string | null; labels: string | null; engine: string; spec: string }[];
    // An execution is priority while any queued ticket joined to it is.
    const raised = new Set((db.prepare("SELECT DISTINCT joined_to FROM jobs WHERE joined_to IS NOT NULL AND status = 'queued' AND lane = 'priority'").all() as { joined_to: string }[]).map((r) => r.joined_to));
    for (const r of rows) {
      const spec = r.site && r.labels ? undefined : (JSON.parse(r.spec) as JobSpec); // rows from before slice 03
      this.add(r.id, raised.has(r.id) ? 'priority' : r.lane, r.site ?? siteOf(spec!.url), r.labels ? r.labels.split(',') : labelsOf(spec!));
    }
  }

  get size() {
    return this.byId.size;
  }

  // Ids are ULIDs: oldest = smallest. A job coming back from an expired lease slots in by its id, not at the tail.
  add(id: string, lane: string, site: string, labels: string[]) {
    const key = `${site}\0${labels.join(',')}`;
    const queues = this.lanes.get(lane)!;
    let q = queues.get(key);
    if (!q) queues.set(key, (q = { ids: [], head: 0, live: 0, labels, lane, key }));
    let lo = q.head;
    if (q.ids.length && id < q.ids[q.ids.length - 1]) {
      let hi = q.ids.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (q.ids[mid] < id) lo = mid + 1;
        else hi = mid;
      }
    } else lo = q.ids.length;
    q.ids.splice(lo, 0, id);
    q.live++;
    this.byId.set(id, q);
  }

  // Cancel / deadline: the id stays in the array (dead) and is skipped when it reaches the head.
  remove(id: string) {
    const q = this.byId.get(id);
    if (!q) return false;
    this.byId.delete(id);
    this.drop(q);
    return true;
  }

  private drop(q: Q) {
    if (--q.live === 0) this.lanes.get(q.lane)!.delete(q.key);
  }

  private peek(q: Q) {
    while (q.head < q.ids.length && this.byId.get(q.ids[q.head]) !== q) q.head++;
    if (q.head > 1024 && q.head * 2 > q.ids.length) (q.ids.splice(0, q.head), (q.head = 0));
    return q.ids[q.head];
  }

  // Up to n ids for a worker holding `labels`: lanes in order, inside a lane the queue with the oldest head.
  // shortcut: scans every queue of the lane per pick (O(sites), not O(jobs)); keep a heap by head if sites reach the tens of thousands.
  take(labels: ReadonlySet<string>, n: number): string[] {
    const out: string[] = [];
    while (out.length < n) {
      let best: Q | undefined;
      let bestId = '';
      for (const lane of LANES) {
        for (const q of this.lanes.get(lane)!.values()) {
          if (!q.labels.every((l) => labels.has(l))) continue;
          const id = this.peek(q);
          if (id !== undefined && (!best || id < bestId)) (best = q, (bestId = id));
        }
        if (best) break;
      }
      if (!best) break;
      best.head++;
      this.byId.delete(bestId);
      this.drop(best);
      out.push(bestId);
    }
    return out;
  }

  // Listeners run after something was queued (new job, job back from an expired lease): held claims look again.
  onQueued(fn: () => void) {
    this.listeners.add(fn);
  }

  queued() {
    for (const fn of this.listeners) fn();
  }

  // Resolves when job `id` finishes (or cancels, or hits its deadline), after `ms`, or at shutdown. The caller re-reads the job.
  waitFinished(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.finishers.get(id) ?? new Set<() => void>();
      this.finishers.set(id, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size) this.finishers.delete(id);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }

  finished(id: string) {
    for (const done of [...(this.finishers.get(id) ?? [])]) done();
  }

  onModuleDestroy() {
    for (const set of [...this.finishers.values()]) for (const done of [...set]) done();
  }
}
