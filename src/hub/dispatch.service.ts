import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { type ClaimRequest, type JobSpec, type WorkerResult, type WorkerStats, site, ulid } from '../contract/index.js';
import { Outbox } from './bq/outbox.service.js';
import { config } from './config.js';
import { Db } from './db.js';
import { Executions } from './executions.service.js';
import { EXAM_SITE, ExamService, pinned } from './exam.service.js';
import { Exits, type Slot } from './exits.service.js';
import { writeExtras } from './extras.js';
import { Pacing } from './pacing.service.js';
import { labelsOf, Queues } from './queues.service.js';
import { type WorkerRow, WorkersService } from './workers.service.js';

const EXTRA_KEYS = ['html', 'headers', 'cookies', 'console'] as const;
const MAX_WORKER_ERRORS = 3; // free re-runs per job; the next worker_error fails it
const EXAM_JOBS_MAX = 64; // an exam's jobs all go out in one claim, whatever the worker's free slots (they run side by side, and the exam is quick)
const NEVER_RETRIED = new Set(['http_4xx', 'script_error', 'refused']); // even when the job's retry.on lists them: the caller's problem, not the exit's

type Claimed = { attempt_id: string; job: { id: string; spec: unknown }; exit: { name: string; pool: string; country: string | null; public_ip: string | null }; exam_origin?: string }[];
type Claimer = { worker: WorkerRow; free: number; labels: Set<string>; exits: Slot[]; wakeAt: number }; // wakeAt: when a gated site opens for this claim
type Waiter = Claimer & { fire: (jobs: Claimed) => void; fail: (e: Error) => void };

// Worker side of the hub: claim (lanes → sites, long-poll), leases, results, and the sweeper that frees expired leases and overdue jobs.
@Injectable()
export class DispatchService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly leaseMs = config().leaseMs;
  private readonly holdMs = config().claimHoldMs;
  private readonly waiters = new Set<Waiter>(); // held claims
  private wake?: NodeJS.Timeout;
  private closing = false;
  // shortcut: a queued job barred from every online exit (its retry waits for an IP that is gone) and a queued job on a benched site
  // wait for their deadline or the bench's end; only new jobs and retries fail at once.
  // Jobs that were blocked on an exit IP: the IPs their retries must avoid (rebuilt from the attempts at boot).
  private readonly tried = new Map<string, Set<string>>();

  constructor(
    private readonly db: Db,
    private readonly workers: WorkersService,
    private readonly queues: Queues,
    private readonly exec: Executions,
    private readonly exits: Exits,
    private readonly pacing: Pacing,
    private readonly exam: ExamService,
    private readonly outbox: Outbox,
  ) {
    queues.onQueued(() => this.flush());
    pacing.onChange(() => this.flush());
    for (const r of db.prepare("SELECT a.job_id, a.exit_ip FROM attempts a JOIN jobs j ON j.id = a.job_id WHERE a.outcome = 'blocked' AND a.exit_ip IS NOT NULL AND j.status IN ('queued', 'running')").all() as { job_id: string; exit_ip: string }[]) this.tryOut(r.job_id, r.exit_ip);
  }

  private tryOut(id: string, ip: string) {
    const set = this.tried.get(id) ?? new Set<string>();
    this.tried.set(id, set.add(ip));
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
    clearTimeout(this.wake);
    this.closing = true;
    for (const w of [...this.waiters]) w.fail(new ServiceUnavailableException('hub is shutting down'));
  }

  private leaseUntil() {
    return new Date(Date.now() + this.leaseMs).toISOString();
  }

  // Nothing eligible → the request is held (up to CLAIM_HOLD_MS, or the worker's own hold_ms) until a job is queued.
  // Taking and registering the waiter happen in one tick, so a job queued in between cannot be missed.
  claim(worker: WorkerRow, req: ClaimRequest, signal: AbortSignal, origin: string): Promise<{ lease_ms: number; jobs: Claimed }> {
    this.exam.claimed(worker, req, origin);
    if (req.stats) this.workers.setStats(worker.id, req.stats);
    const w: Claimer = { worker, free: req.free, labels: new Set(), exits: this.exits.update(worker, req.exits), wakeAt: Infinity };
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
      this.rearm();
    });
  }

  // Queue → running, one transaction: the attempt row, the lease, the job's spec for the worker. The exit is the hub's choice:
  // the worker's exit that is past its gap on the site, under max_parallel, not benched there, and not one this job was blocked on.
  // Exam jobs first and beyond `free` (pinned to this worker, on its direct exit, outside pacing), then normal jobs for the labels it holds.
  private take(w: Claimer): Claimed {
    if (w.free <= 0) return [];
    w.wakeAt = Infinity;
    w.labels = new Set([...this.workers.labels(w.worker.id), pinned(w.worker.id)]); // read again on every look: an exam may have changed them while the claim was held
    return [...this.takeFrom(w, EXAM_JOBS_MAX, ['exam']), ...this.takeFrom(w, w.free, ['priority', 'bulk'])];
  }

  private takeFrom(w: Claimer, n: number, lanes: string[]): Claimed {
    const now = Date.now();
    const picked = this.queues.take<Slot[], { slot: Slot; spec?: string; exam?: string }>(w.labels, n, {
      open: (s) => {
        if (s.startsWith(EXAM_SITE)) return w.exits.filter((e) => e.name === 'direct').slice(0, 1);
        const open: Slot[] = [];
        for (const e of w.exits) {
          const at = this.pacing.opensAt(e.ip, s, now);
          if (at <= now) open.push(e);
          else if (at < Infinity) w.wakeAt = Math.min(w.wakeAt, at);
        }
        return open.length ? open : undefined;
      },
      pick: (open, id) => {
        const tried = this.tried.get(id);
        const ok = tried ? open.filter((e) => !tried.has(e.ip)) : open;
        return ok.length ? { slot: ok[0] } : undefined;
      },
      commit: (id, p, s) => {
        const row = this.db.prepare('SELECT spec, exam FROM jobs WHERE id = ?').get(id) as { spec: string; exam: string | null } | undefined;
        if (!row) return; // gone (retention): nothing to start
        p.spec = row.spec;
        // shortcut: pacing is enforced here, so the site sees a request up to the worker's hand-off jitter (60-120 ms under load) short of the gap; upgrade if a target ever needs exact spacing (worker-side start_after)
        if (row.exam) p.exam = row.exam;
        else this.pacing.start(p.slot.ip, s, now, (JSON.parse(row.spec) as JobSpec).pacing.gap_ms);
      },
    }, lanes);
    const jobs: Claimed = [];
    if (!picked.length) return jobs;
    this.db.tx(() => {
      for (const { id, p } of picked) {
        if (!p.spec) continue;
        const attemptId = ulid();
        const at = new Date().toISOString();
        const n = (this.db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE job_id = ?').get(id) as { c: number }).c + 1;
        this.db.prepare('INSERT INTO attempts (id, job_id, n, worker_id, started_at, exit_name, exit_ip) VALUES (?, ?, ?, ?, ?, ?, ?)').run(attemptId, id, n, w.worker.id, at, p.slot.name, p.slot.ip);
        this.db.prepare("UPDATE jobs SET status = 'running', attempt_id = ?, lease_until = ? WHERE id = ?").run(attemptId, this.leaseUntil(), id);
        this.exec.mirror(id, 'queued', 'running');
        const { ip: _ip, ...exit } = p.slot;
        const spec = JSON.parse(p.spec) as JobSpec;
        jobs.push({ attempt_id: attemptId, job: { id, spec }, exit, ...(p.exam && { exam_origin: new URL(spec.url).origin }) });
      }
    });
    return jobs;
  }

  // Something changed (a job queued, a job finished, a host rule): give what is eligible to the held claims, oldest request first.
  flush() {
    for (const w of [...this.waiters]) {
      try {
        const jobs = this.take(w);
        if (jobs.length) w.fire(jobs);
      } catch (e) {
        console.error('flush failed:', (e as Error).message);
      }
    }
    this.rearm();
  }

  // One timer for the held claims: when the earliest gap or bench they wait on ends, look again.
  private rearm() {
    clearTimeout(this.wake);
    const at = Math.min(Infinity, ...[...this.waiters].map((w) => w.wakeAt));
    if (at === Infinity || this.closing) return;
    this.wake = setTimeout(() => this.flush(), Math.max(1, at - Date.now()) + 2);
    this.wake.unref();
  }

  lease(worker: WorkerRow, attemptIds: string[], stats?: WorkerStats) {
    if (stats) this.workers.setStats(worker.id, stats);
    const renewed = attemptIds.filter(
      (id) =>
        this.db
          .prepare("UPDATE jobs SET lease_until = ? WHERE attempt_id = ? AND status = 'running' AND attempt_id IN (SELECT id FROM attempts WHERE id = ? AND worker_id = ? AND outcome IS NULL)")
          .run(this.leaseUntil(), id, id, worker.id).changes > 0,
    );
    return { renewed };
  }

  // Back to its queue (a retry, a worker's own failure): the job queues again by its id, so it goes ahead of newer jobs.
  private requeue(id: string, spec: JobSpec, site: string, labels: string | null) {
    this.queues.add(id, this.exec.lane(id), site, labels ? labels.split(',') : labelsOf(spec));
    this.queues.queued();
  }

  // Idempotent: an unknown, stale (lost / re-dispatched) or already-applied attempt changes nothing.
  result(worker: WorkerRow, msg: WorkerResult) {
    const attempt = this.db.prepare('SELECT id, job_id, worker_id, started_at, outcome, exit_name, exit_ip FROM attempts WHERE id = ?').get(msg.attempt_id) as
      | { id: string; job_id: string; worker_id: number; started_at: string; outcome: string | null; exit_name: string | null; exit_ip: string | null }
      | undefined;
    if (!attempt || attempt.worker_id !== worker.id || attempt.outcome !== null) return { applied: false };
    const job = this.db.prepare('SELECT status, attempt_id, created_at, identity, site, labels, spec, exam FROM jobs WHERE id = ?').get(attempt.job_id) as { status: string; attempt_id: string | null; created_at: string; identity: string | null; site: string | null; labels: string | null; spec: string; exam: string | null };
    if (job.status !== 'running' || job.attempt_id !== attempt.id) return { applied: false };
    const spec = JSON.parse(job.spec) as JobSpec;
    const jobSite = job.site ?? site(spec.url);
    const timings = { ...msg.timings, queue_ms: Date.parse(attempt.started_at) - Date.parse(job.created_at) };
    const finish = () => {
      this.db.prepare('UPDATE attempts SET finished_at = ?, outcome = ?, http_status = ?, error = ? WHERE id = ?').run(new Date().toISOString(), msg.outcome, msg.http_status, msg.error, attempt.id);
      this.outbox.attempt(attempt.id, { timings, bytes: msg.bytes });
    };
    const toQueued = () => this.db.prepare("UPDATE jobs SET status = 'queued', attempt_id = NULL, lease_until = NULL WHERE id = ?").run(attempt.job_id);

    // A worker's own failure (browser crash, launch error) is not the job's fault: back to the queue, free, up to MAX_WORKER_ERRORS times.
    // A launch failure also costs the worker its browser labels until it passes the exam again. An exam job's failure is just a failed test.
    if (msg.outcome === 'worker_error' && !job.exam) {
      const prior = (this.db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE job_id = ? AND outcome = 'worker_error'").get(attempt.job_id) as { c: number }).c;
      if (msg.error?.startsWith('browser_launch')) this.exam.launchFailed(worker.id);
      if (prior < MAX_WORKER_ERRORS) {
        this.db.tx(() => (finish(), toQueued(), this.exec.mirror(attempt.job_id, 'running', 'queued')));
        this.pacing.release(attempt.exit_ip, jobSite);
        this.requeue(attempt.job_id, spec, jobSite, job.labels);
        return { applied: true };
      }
    }

    // The attempt counts: the exit's slot is free again and the ledger learns what the exit did (exam jobs skip both: they are outside pacing).
    if (!job.exam) {
      this.pacing.release(attempt.exit_ip, jobSite);
      if (attempt.exit_ip) this.pacing.record(attempt.exit_ip, jobSite, msg.outcome);
      this.exam.seen(worker.id, jobSite, msg.outcome);
    }

    // A retry: the outcome is in retry.on, the budget (1 + retry.count attempts) is not spent, and some exit can still take the job
    // (a block means another IP; with none left the job ends now instead of waiting out its deadline).
    if (msg.outcome !== 'ok' && !NEVER_RETRIED.has(msg.outcome) && spec.retry.on.includes(msg.outcome as (typeof spec.retry.on)[number])) {
      const used = (this.db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE job_id = ? AND outcome IS NOT NULL AND outcome NOT IN ('worker_error', 'lost')").get(attempt.job_id) as { c: number }).c + 1;
      if (msg.outcome === 'blocked' && attempt.exit_ip) this.tryOut(attempt.job_id, attempt.exit_ip);
      if (used <= spec.retry.count && this.exits.verdict(jobSite, job.labels ? job.labels.split(',') : labelsOf(spec), this.tried.get(attempt.job_id)) === 'ok') {
        this.db.tx(() => (finish(), toQueued(), this.exec.mirror(attempt.job_id, 'running', 'queued')));
        this.requeue(attempt.job_id, spec, jobSite, job.labels);
        return { applied: true };
      }
    }
    this.tried.delete(attempt.job_id);

    const extras = Object.fromEntries(EXTRA_KEYS.filter((k) => msg[k] !== undefined).map((k) => [k, msg[k]]));
    const extrasPath = Object.keys(extras).length ? writeExtras(attempt.id, extras) : null;
    const now = new Date().toISOString();
    const ok = msg.outcome === 'ok';

    const joined = this.db.tx(() => {
      const res = this.db
        .prepare('INSERT INTO results (attempt_id, outcome, http_status, final_url, scraped_at, data, extras_path, meta, identity, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(attempt.id, msg.outcome, msg.http_status, msg.final_url, msg.scraped_at, JSON.stringify(msg.data ?? null), extrasPath, JSON.stringify({ warnings: msg.warnings, timings, worker: worker.name, exit: attempt.exit_name }), job.identity, now);
      finish();
      this.db
        .prepare("UPDATE jobs SET status = ?, finished_at = ?, lease_until = NULL, result_id = ?, error_class = ?, error = ? WHERE id = ?")
        .run(ok ? 'done' : 'failed', now, res.lastInsertRowid, ok ? null : msg.outcome, ok ? null : (msg.error ?? msg.outcome), attempt.job_id);
      const joined = this.exec.finish(attempt.job_id);
      for (const id of [attempt.job_id, ...joined]) this.outbox.job(id);
      return joined;
    });
    for (const id of [attempt.job_id, ...joined]) this.queues.finished(id);
    if (job.exam) this.exam.grade(job.exam, attempt.job_id, msg);
    this.flush();
    return { applied: true };
  }

  // shortcut: a job whose lease keeps expiring (its worker keeps dying) is re-queued forever; only worker_error is capped.
  // Two jobs: an expired lease puts the job back in its queue; a queued job past its deadline fails with `deadline`.
  sweep() {
    try {
      const now = new Date().toISOString();
      const back = this.db.tx(() => {
        const expired = this.db.prepare("SELECT id, attempt_id, lane, site, labels, spec, (SELECT exit_ip FROM attempts WHERE id = jobs.attempt_id) AS exit_ip FROM jobs WHERE status = 'running' AND lease_until < ?").all(now) as { id: string; attempt_id: string; lane: string; site: string | null; labels: string | null; spec: string; exit_ip: string | null }[];
        for (const j of expired) {
          this.pacing.release(j.exit_ip, j.site ?? site((JSON.parse(j.spec) as JobSpec).url));
          if (this.db.prepare("UPDATE attempts SET outcome = 'lost', finished_at = ? WHERE id = ? AND outcome IS NULL").run(now, j.attempt_id).changes) this.outbox.attempt(j.attempt_id);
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
      for (const id of this.tried.keys()) if (!this.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND status IN ('queued', 'running')").get(id)) this.tried.delete(id);

      // A ticket past its deadline fails on its own; joined tickets keep the execution going.
      const overdue = this.db.tx(() => {
        const ids = (this.db.prepare("SELECT id FROM jobs WHERE status = 'queued' AND deadline_at < ? LIMIT 1000").all(now) as { id: string }[]).map((r) => r.id);
        const fail = this.db.prepare("UPDATE jobs SET status = 'failed', finished_at = ?, error_class = 'deadline', error = 'the deadline passed while the job was queued' WHERE id = ? AND status = 'queued'");
        return ids.map((id) => (fail.run(now, id), this.outbox.job(id), { id, move: this.exec.promote(id) }));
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
