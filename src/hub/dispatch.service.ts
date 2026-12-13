import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { type ClaimRequest, type WorkerResult, ulid } from '../contract/index.js';
import { config } from './config.js';
import { Db } from './db.js';
import { writeExtras } from './extras.js';
import { type WorkerRow, WorkersService } from './workers.service.js';

const EXTRA_KEYS = ['html', 'headers', 'cookies', 'console'] as const;

// Worker side of the hub: claim (dispatch v0), leases, results, and the sweeper that frees expired leases.
@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly leaseMs = config().leaseMs;

  constructor(
    private readonly db: Db,
    private readonly workers: WorkersService,
  ) {}

  // The sweep also runs at boot: a restart finds jobs whose lease already ran out and puts them back.
  onModuleInit() {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), Math.min(1000, Math.max(100, this.leaseMs / 4)));
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private leaseUntil() {
    return new Date(Date.now() + this.leaseMs).toISOString();
  }

  // Dispatch v0: the oldest queued jobs whose engine the worker declares (slice 06: exam-verified labels).
  claim(worker: WorkerRow, req: ClaimRequest) {
    this.workers.declare(worker.id, req.labels, req.version);
    const engines = req.labels.filter((l) => l === 'http' || l === 'browser');
    const jobs: { attempt_id: string; job: { id: string; spec: unknown } }[] = [];
    if (req.free > 0 && engines.length) {
      this.db.tx(() => {
        const rows = this.db
          .prepare(`SELECT id, spec FROM jobs WHERE status = 'queued' AND engine IN (${engines.map(() => '?').join(',')}) ORDER BY id LIMIT ?`)
          .all(...engines, req.free) as { id: string; spec: string }[];
        for (const row of rows) {
          const attemptId = ulid();
          const now = new Date().toISOString();
          const n = (this.db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE job_id = ?').get(row.id) as { c: number }).c + 1;
          this.db.prepare('INSERT INTO attempts (id, job_id, n, worker_id, started_at) VALUES (?, ?, ?, ?, ?)').run(attemptId, row.id, n, worker.id, now);
          this.db.prepare("UPDATE jobs SET status = 'running', attempt_id = ?, lease_until = ? WHERE id = ?").run(attemptId, this.leaseUntil(), row.id);
          jobs.push({ attempt_id: attemptId, job: { id: row.id, spec: JSON.parse(row.spec) } });
        }
      });
    }
    return { lease_ms: this.leaseMs, jobs };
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
    const job = this.db.prepare('SELECT status, attempt_id, created_at FROM jobs WHERE id = ?').get(attempt.job_id) as { status: string; attempt_id: string | null; created_at: string };
    if (job.status !== 'running' || job.attempt_id !== attempt.id) return { applied: false };

    const extras = Object.fromEntries(EXTRA_KEYS.filter((k) => msg[k] !== undefined).map((k) => [k, msg[k]]));
    const extrasPath = Object.keys(extras).length ? writeExtras(attempt.id, extras) : null;
    const now = new Date().toISOString();
    const timings = { ...msg.timings, queue_ms: Date.parse(attempt.started_at) - Date.parse(job.created_at) };
    const ok = msg.outcome === 'ok';

    this.db.tx(() => {
      const res = this.db
        .prepare('INSERT INTO results (attempt_id, outcome, http_status, final_url, scraped_at, data, extras_path, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(attempt.id, msg.outcome, msg.http_status, msg.final_url, msg.scraped_at, JSON.stringify(msg.data ?? null), extrasPath, JSON.stringify({ warnings: msg.warnings, timings, worker: worker.name }));
      this.db.prepare('UPDATE attempts SET finished_at = ?, outcome = ?, http_status = ?, error = ? WHERE id = ?').run(now, msg.outcome, msg.http_status, msg.error, attempt.id);
      this.db
        .prepare("UPDATE jobs SET status = ?, finished_at = ?, lease_until = NULL, result_id = ?, error_class = ?, error = ? WHERE id = ?")
        .run(ok ? 'done' : 'failed', now, res.lastInsertRowid, ok ? null : msg.outcome, ok ? null : (msg.error ?? msg.outcome), attempt.job_id);
    });
    return { applied: true };
  }

  // shortcut: a job whose worker keeps dying is re-queued forever; slice 05 caps worker errors and retries.
  sweep() {
    try {
      const now = new Date().toISOString();
      this.db.tx(() => {
        const expired = this.db.prepare("SELECT id, attempt_id FROM jobs WHERE status = 'running' AND lease_until < ?").all(now) as { id: string; attempt_id: string }[];
        for (const j of expired) {
          this.db.prepare("UPDATE attempts SET outcome = 'lost', finished_at = ? WHERE id = ? AND outcome IS NULL").run(now, j.attempt_id);
          this.db.prepare("UPDATE jobs SET status = 'queued', attempt_id = NULL, lease_until = NULL WHERE id = ?").run(j.id);
        }
      });
    } catch (e) {
      if (this.db.isOpen) console.error('sweep failed:', (e as Error).message); // a closing db at shutdown is fine
    }
  }
}
