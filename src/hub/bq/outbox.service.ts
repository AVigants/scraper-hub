import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { JobSpec, WorkerResult } from '../../contract/index.js';
import { config } from '../config.js';
import { Db } from '../db.js';
import { Exits } from '../exits.service.js';
import { Queues } from '../queues.service.js';
import { WorkersService } from '../workers.service.js';
import { type Bq, BqError, ensureTables, insertRows } from './client.js';
import { TBLS, type Tbl } from './schema.js';

const BATCH = 500; // unsent rows per table per request

// Exam jobs (slice 06, client_id 0) are logged like any other: lane `exam`, client `exam`. docs/bq-queries.sql leaves them out of success rates, latency and blocks.
// The BigQuery outbox: rows are written next to the attempt or job they describe (same transaction), a timer sends them
// in batches, a failed send leaves them for the next one. Dispatch never waits for BigQuery. BQ_PROJECT unset → every method is a no-op.
@Injectable()
export class Outbox implements OnModuleInit, OnModuleDestroy {
  private readonly cfg: Bq | undefined = config().bq;
  private readonly fleetEveryMs = config().fleetEveryMs;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly stop = new AbortController(); // a stopping hub doesn't wait for a hung request
  private flushing: Promise<void> | null = null;
  private ready = false; // dataset and tables exist
  private lastError = '';

  constructor(
    private readonly db: Db,
    private readonly exits: Exits,
    private readonly queues: Queues,
    private readonly workers: WorkersService,
  ) {}

  onModuleInit() {
    if (!this.cfg) return;
    this.timers.push(setInterval(() => void this.flush(), this.cfg.flushMs), setInterval(() => this.snapshot(), this.fleetEveryMs));
    for (const t of this.timers) t.unref();
    void this.flush(); // creates the dataset and tables, and sends what a stopped hub left behind
  }

  onModuleDestroy() {
    for (const t of this.timers) clearInterval(t);
    this.stop.abort();
  }

  add(tbl: Tbl, row: Record<string, unknown>) {
    if (this.cfg) this.db.prepare('INSERT INTO outbox (tbl, row, created_at) VALUES (?, ?, ?)').run(tbl, JSON.stringify(row), new Date().toISOString());
  }

  // One finished attempt (a result, or a lease that ran out): call it after the attempt's row is updated, inside the same transaction.
  attempt(attemptId: string, msg?: Pick<WorkerResult, 'timings' | 'bytes'>) {
    if (!this.cfg) return;
    const a = this.db
      .prepare(
        `SELECT a.job_id, a.n, a.started_at, a.finished_at, a.outcome, a.http_status, a.error, a.exit_name, a.exit_ip, w.name AS worker, w.id AS worker_id,
                j.lane, j.site, j.created_at, j.spec, COALESCE(c.name, 'exam') AS client
         FROM attempts a JOIN jobs j ON j.id = a.job_id JOIN workers w ON w.id = a.worker_id LEFT JOIN clients c ON c.id = j.client_id WHERE a.id = ?`,
      )
      .get(attemptId) as Record<string, string | number | null> | undefined;
    if (!a) return;
    const spec = JSON.parse(a.spec as string) as JobSpec;
    const t = msg?.timings;
    this.add('attempts', {
      ts: a.finished_at, job: a.job_id, n: a.n, client: a.client, lane: a.lane, site: a.site, url: spec.url,
      worker: a.worker, exit: a.exit_name, exit_ip: a.exit_ip, engine: spec.engine, headless: spec.browser?.headless ?? null,
      outcome: a.outcome, http_status: a.http_status, error: a.error,
      queue_ms: Date.parse(a.started_at as string) - Date.parse(a.created_at as string), nav_ms: t?.nav_ms ?? null, challenge_ms: t?.challenge_ms ?? null, script_ms: t?.script_ms ?? null, total_ms: t?.total_ms ?? null,
      bytes: msg?.bytes ?? null, worker_sha: this.workers.stats(a.worker_id as number)?.sha ?? null, tags: JSON.stringify(spec.tags),
    });
  }

  // One finished ticket (done, failed, cancelled, cached): call it after the job's row is final, inside the same transaction.
  job(id: string) {
    if (!this.cfg) return;
    const j = this.db
      .prepare(
        `SELECT j.id, j.batch_id, j.lane, j.site, j.error_class, j.cached, j.created_at, j.finished_at, j.spec, COALESCE(c.name, 'exam') AS client, r.outcome AS result_outcome
         FROM jobs j LEFT JOIN clients c ON c.id = j.client_id LEFT JOIN results r ON r.id = j.result_id WHERE j.id = ?`,
      )
      .get(id) as Record<string, string | number | null> | undefined;
    if (!j || !j.finished_at) return;
    const n = this.db.prepare("SELECT COUNT(*) AS attempts, COALESCE(SUM(outcome = 'worker_error'), 0) AS worker_errors FROM attempts WHERE job_id = ? AND outcome IS NOT NULL").get(id) as { attempts: number; worker_errors: number };
    this.add('jobs', {
      ts: j.finished_at, ticket: j.id, batch: j.batch_id, client: j.client, lane: j.lane, site: j.site, outcome: j.result_outcome ?? j.error_class, cached: !!j.cached,
      attempts: n.attempts, worker_errors: n.worker_errors, ms: Date.parse(j.finished_at as string) - Date.parse(j.created_at as string), tags: JSON.stringify((JSON.parse(j.spec as string) as JobSpec).tags),
    });
  }

  // One row per online worker and one for the hub (queued per lane, age of the oldest queued job).
  snapshot() {
    if (!this.cfg || !this.db.isOpen) return;
    const ts = new Date().toISOString();
    const online = this.exits.online();
    const oldest = this.db.prepare("SELECT created_at FROM jobs INDEXED BY jobs_status_id WHERE status = 'queued' AND joined_to IS NULL ORDER BY id LIMIT 1").get() as { created_at: string } | undefined;
    const depth = this.queues.depth();
    // busy is the hub's own count: a worker with every slot taken sends no claims, so what it last said would be stale
    const busy = new Map((this.db.prepare("SELECT a.worker_id AS id, COUNT(*) AS c FROM jobs j JOIN attempts a ON a.id = j.attempt_id WHERE j.status = 'running' GROUP BY a.worker_id").all() as { id: number; c: number }[]).map((r) => [r.id, r.c]));
    this.db.tx(() => {
      for (const w of online) {
        const s = this.workers.stats(w.id);
        this.add('fleet', { ts, kind: 'worker', worker: w.name, version: w.version, sha: s?.sha ?? null, slots: s?.slots ?? null, busy: busy.get(w.id) ?? 0, browsers: s?.browsers ?? null, rss_bytes: s?.rss_bytes ?? null, chromium: s?.chromium ?? null });
      }
      this.add('fleet', {
        ts, kind: 'hub', worker: null, queued_exam: depth.exam, queued_priority: depth.priority, queued_bulk: depth.bulk,
        oldest_queued_s: oldest ? Math.floor((Date.now() - Date.parse(oldest.created_at)) / 1000) : 0, workers_online: online.length,
      });
    });
  }

  // One flush at a time; an error keeps the rows for the next tick.
  flush(): Promise<void> {
    if (!this.cfg) return Promise.resolve();
    return (this.flushing ??= this.run(this.cfg).finally(() => (this.flushing = null)));
  }

  private async run(cfg: Bq) {
    try {
      if (!this.ready) (await ensureTables(cfg, this.stop.signal), (this.ready = true));
      // shortcut: a request-level error on one table (HTTP error, timeout) ends this flush, so the tables after it wait too; send each table on its own if one table ever fails alone.
      for (const tbl of TBLS) await this.send(cfg, tbl);
      this.lastError = '';
    } catch (e) {
      if (this.stop.signal.aborted) return;
      if ((e as BqError).status === 404) this.ready = false; // a table was deleted: create again
      const msg = (e as Error).message;
      if (msg !== this.lastError) console.error(`bigquery: ${msg}; the rows wait in the outbox`);
      this.lastError = msg;
    }
  }

  // Up to BATCH unsent rows at a time until the table is caught up. A row BigQuery rejects is marked failed; the rest of its batch is sent.
  private async send(cfg: Bq, tbl: Tbl) {
    for (;;) {
      const rows = this.db.prepare('SELECT id, row FROM outbox WHERE tbl = ? AND sent_at IS NULL AND failed = 0 ORDER BY id LIMIT ?').all(tbl, BATCH) as { id: number; row: string }[];
      if (!rows.length) return;
      const rejected = await insertRows(cfg, tbl, rows.map((r) => ({ id: r.id, json: JSON.parse(r.row) })), this.stop.signal);
      if (!this.db.isOpen) return;
      const now = new Date().toISOString();
      this.db.tx(() => {
        const ok = this.db.prepare('UPDATE outbox SET sent_at = ? WHERE id = ?');
        const bad = this.db.prepare('UPDATE outbox SET failed = 1, error = ? WHERE id = ?');
        rows.forEach((r, i) => (rejected.has(i) ? bad.run(rejected.get(i)!, r.id) : ok.run(now, r.id)));
      });
      if (rows.length < BATCH) return;
    }
  }
}
