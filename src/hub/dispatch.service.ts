import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { type ClaimRequest, type JobSpec, type WorkerResult, site, ulid } from '../contract/index.js';
import { config } from './config.js';
import { Db } from './db.js';
import { Executions } from './executions.service.js';
import { writeExtras } from './extras.js';
import { labelsOf, Queues } from './queues.service.js';
import { type WorkerRow, WorkersService } from './workers.service.js';

const EXTRA_KEYS = ['html', 'headers', 'cookies', 'console'] as const;
const MAX_WORKER_ERRORS = 3; // free re-runs per job; the next worker_error fails it

type Claimed = { attempt_id: string; job: { id: string; spec: unknown } }[];
type Waiter = { worker: WorkerRow; free: number; labels: Set<string>; fire: (jobs: Claimed) => void; fail: (e: Error) => void };

// Worker side of the hub: claim (lanes → sites, long-poll), leases, results, and the sweeper that frees expired leases and overdue jobs.
@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly leaseMs = config().leaseMs;
  private readonly holdMs = config().claimHoldMs;
  private readonly waiters = new Set<Waiter>(); // held claims
  private closing = false;

  constructor(
    private readonly db: Db,
    private readonly workers: WorkersService,
    private readonly queues: Queues,
    private readonly exec: Executions,
  ) {
    queues.onQueued(() => this.flush());
  }

  // The sweep also runs at boot: a restart finds jobs whose lease already ran out and puts them back.
  onModuleInit() {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), Math.min(1000, Math.max(100, this.leaseMs / 4)));
    this.timer.unref();
  }

  // A stopping hub answers held claims with 503 at once: the server can't close while they hang, and the worker should see an error.
  onModuleDestroy() {
    clearInterval(this.timer);
    this.closing = true;
    for (const w of [...this.waiters]) w.fail(new ServiceUnavailableException('hub is shutting down'));
  }

  private leaseUntil() {
    return new Date(Date.now() + this.leaseMs).toISOString();
  }

  // Nothing eligible → the request is held (up to CLAIM_HOLD_MS, or the worker's own hold_ms) until a job is queued.
  // Taking and registering the waiter happen in one tick, so a job queued in between cannot be missed.
  claim(worker: WorkerRow, req: ClaimRequest, signal: AbortSignal): Promise<{ lease_ms: number; jobs: Claimed }> {
    this.workers.declare(worker.id, req.labels, req.version);
    const w = { worker, free: req.free, labels: new Set(req.labels) };
    const reply = (jobs: Claimed) => ({ lease_ms: this.leaseMs, jobs });
    const jobs = this.take(w);
    const hold = Math.min(req.hold_ms ?? this.holdMs, this.holdMs);
    if (jobs.length || req.free <= 0 || hold <= 0 || this.closing || signal.aborted) return Promise.resolve(reply(jobs));
    return new Promise((resolve, reject) => {
      const done = () => (clearTimeout(timer), this.waiters.delete(waiter));
      const waiter: Waiter = { ...w, fire: (j) => (done(), resolve(reply(j))), fail: (e) => (done(), reject(e)) };
      const timer = setTimeout(() => waiter.fire([]), hold);
      signal.addEventListener('abort', () => waiter.fire([]), { once: true }); // the worker hung up: it must not take a job it will never see
      this.waiters.add(waiter);
    });
  }

  // Queue → running, one transaction: the attempt row, the lease, the job's spec for the worker.
  private take(w: { worker: WorkerRow; free: number; labels: Set<string> }): Claimed {
    const ids = w.free > 0 ? this.queues.take(w.labels, w.free) : [];
    const jobs: Claimed = [];
    if (!ids.length) return jobs;
    this.db.tx(() => {
      for (const id of ids) {
        const row = this.db.prepare('SELECT spec FROM jobs WHERE id = ?').get(id) as { spec: string } | undefined;
        if (!row) continue;
        const attemptId = ulid();
        const now = new Date().toISOString();
        const n = (this.db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE job_id = ?').get(id) as { c: number }).c + 1;
        this.db.prepare('INSERT INTO attempts (id, job_id, n, worker_id, started_at) VALUES (?, ?, ?, ?, ?)').run(attemptId, id, n, w.worker.id, now);
        this.db.prepare("UPDATE jobs SET status = 'running', attempt_id = ?, lease_until = ? WHERE id = ?").run(attemptId, this.leaseUntil(), id);
        this.exec.mirror(id, 'queued', 'running');
        jobs.push({ attempt_id: attemptId, job: { id, spec: JSON.parse(row.spec) } });
      }
    });
    return jobs;
  }

  // Something was queued: give it to the held claims, oldest request first.
  private flush() {
    for (const w of [...this.waiters]) {
      try {
        const jobs = this.take(w);
        if (jobs.length) w.fire(jobs);
      } catch (e) {
        console.error('flush failed:', (e as Error).message);
      }
    }
  }

  lease(worker: WorkerRow, attemptIds: string[]) {
    const renewed = attemptIds.filter(
      (id) =>
        this.db
          .prepare("UPDATE jobs SET lease_until = ? WHERE attempt_id = ? AND status = 'running' AND attempt_id IN (SELECT id FROM attempts WHERE id = ? AND worker_id = ? AND outcome IS NULL)")
          .run(this.leaseUntil(), id, id, worker.id).changes > 0,
    );
    return { renewed };
  }

  // Idempotent: an unknown, stale (lost / re-dispatched) or already-applied attempt changes nothing.
  result(worker: WorkerRow, msg: WorkerResult) {
    const attempt = this.db.prepare('SELECT id, job_id, worker_id, started_at, outcome FROM attempts WHERE id = ?').get(msg.attempt_id) as
      | { id: string; job_id: string; worker_id: number; started_at: string; outcome: string | null }
      | undefined;
    if (!attempt || attempt.worker_id !== worker.id || attempt.outcome !== null) return { applied: false };
    const job = this.db.prepare('SELECT status, attempt_id, created_at, identity FROM jobs WHERE id = ?').get(attempt.job_id) as { status: string; attempt_id: string | null; created_at: string; identity: string | null };
    if (job.status !== 'running' || job.attempt_id !== attempt.id) return { applied: false };

    // A worker's own failure (browser crash, launch error) is not the job's fault: back to the queue, free, up to MAX_WORKER_ERRORS times.
    if (msg.outcome === 'worker_error') {
      const prior = (this.db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE job_id = ? AND outcome = 'worker_error'").get(attempt.job_id) as { c: number }).c;
      if (prior < MAX_WORKER_ERRORS) {
        this.db.tx(() => {
          this.db.prepare('UPDATE attempts SET finished_at = ?, outcome = ?, http_status = ?, error = ? WHERE id = ?').run(new Date().toISOString(), msg.outcome, msg.http_status, msg.error, attempt.id);
          this.db.prepare("UPDATE jobs SET status = 'queued', attempt_id = NULL, lease_until = NULL WHERE id = ?").run(attempt.job_id);
        });
        const j = this.db.prepare('SELECT lane, site, labels, spec FROM jobs WHERE id = ?').get(attempt.job_id) as { lane: string; site: string | null; labels: string | null; spec: string };
        this.queues.add(attempt.job_id, j.lane, j.site ?? site((JSON.parse(j.spec) as JobSpec).url), j.labels ? j.labels.split(',') : labelsOf(JSON.parse(j.spec) as JobSpec));
        this.queues.queued();
        return { applied: true };
      }
    }

    const extras = Object.fromEntries(EXTRA_KEYS.filter((k) => msg[k] !== undefined).map((k) => [k, msg[k]]));
    const extrasPath = Object.keys(extras).length ? writeExtras(attempt.id, extras) : null;
    const now = new Date().toISOString();
    const timings = { ...msg.timings, queue_ms: Date.parse(attempt.started_at) - Date.parse(job.created_at) };
    const ok = msg.outcome === 'ok';

    const joined = this.db.tx(() => {
      const res = this.db
        .prepare('INSERT INTO results (attempt_id, outcome, http_status, final_url, scraped_at, data, extras_path, meta, identity, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(attempt.id, msg.outcome, msg.http_status, msg.final_url, msg.scraped_at, JSON.stringify(msg.data ?? null), extrasPath, JSON.stringify({ warnings: msg.warnings, timings, worker: worker.name }), job.identity, now);
      this.db.prepare('UPDATE attempts SET finished_at = ?, outcome = ?, http_status = ?, error = ? WHERE id = ?').run(now, msg.outcome, msg.http_status, msg.error, attempt.id);
      this.db
        .prepare("UPDATE jobs SET status = ?, finished_at = ?, lease_until = NULL, result_id = ?, error_class = ?, error = ? WHERE id = ?")
        .run(ok ? 'done' : 'failed', now, res.lastInsertRowid, ok ? null : msg.outcome, ok ? null : (msg.error ?? msg.outcome), attempt.job_id);
      return this.exec.finish(attempt.job_id);
    });
    for (const id of [attempt.job_id, ...joined]) this.queues.finished(id);
    return { applied: true };
  }

  // shortcut: a job whose worker keeps dying is re-queued forever; slice 05 caps worker errors and retries.
  // Two jobs: an expired lease puts the job back in its queue; a queued job past its deadline fails with `deadline`.
  sweep() {
    try {
      const now = new Date().toISOString();
      const back = this.db.tx(() => {
        const expired = this.db.prepare("SELECT id, attempt_id, lane, site, labels, spec FROM jobs WHERE status = 'running' AND lease_until < ?").all(now) as { id: string; attempt_id: string; lane: string; site: string | null; labels: string | null; spec: string }[];
        for (const j of expired) {
          this.db.prepare("UPDATE attempts SET outcome = 'lost', finished_at = ? WHERE id = ? AND outcome IS NULL").run(now, j.attempt_id);
          this.db.prepare("UPDATE jobs SET status = 'queued', attempt_id = NULL, lease_until = NULL WHERE id = ?").run(j.id);
          this.exec.mirror(j.id, 'running', 'queued');
        }
        return expired;
      });
      for (const j of back) {
        const spec = JSON.parse(j.spec) as JobSpec;
        this.queues.add(j.id, this.exec.lane(j.id), j.site ?? site(spec.url), j.labels ? j.labels.split(',') : labelsOf(spec));
      }
      if (back.length) this.queues.queued();

      // A ticket past its deadline fails on its own; joined tickets keep the execution going.
      const overdue = this.db.tx(() => {
        const ids = (this.db.prepare("SELECT id FROM jobs WHERE status = 'queued' AND deadline_at < ? LIMIT 1000").all(now) as { id: string }[]).map((r) => r.id);
        const fail = this.db.prepare("UPDATE jobs SET status = 'failed', finished_at = ?, error_class = 'deadline', error = 'the deadline passed while the job was queued' WHERE id = ? AND status = 'queued'");
        return ids.map((id) => (fail.run(now, id), { id, move: this.exec.promote(id) }));
      });
      for (const o of overdue) {
        this.queues.remove(o.id);
        this.exec.apply([o.move]);
        this.queues.finished(o.id);
      }
      this.exec.retain();
    } catch (e) {
      if (this.db.isOpen) console.error('sweep failed:', (e as Error).message); // a closing db at shutdown is fine
    }
  }
}
