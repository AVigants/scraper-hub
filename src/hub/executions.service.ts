import { Injectable } from '@nestjs/common';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { Db } from './db.js';
import { Queues } from './queues.service.js';

type Leader = { id: string; status: string; lane: string; site: string; labels: string };
export type Move = { from: string; to: string; lane: string; site: string; labels: string[] };

// Queries by joined_to / identity name their index: without ANALYZE SQLite may pick jobs_status_id and scan every queued job.
// An execution is one job row (the leader) that is in a queue or running; identical tickets join it (`joined_to`) and
// copy its status and result. Cancelling or timing out the leader's own ticket hands the execution to a joined one.
@Injectable()
export class Executions {
  private nextRetention = 0;

  constructor(
    private readonly db: Db,
    private readonly queues: Queues,
  ) {}

  // The newest accepted result for the identity that is at most maxAgeS old (hub clock: a worker's clock can be off).
  cached(identity: string, maxAgeS: number) {
    if (maxAgeS <= 0) return undefined;
    const r = this.db.prepare("SELECT id, stored_at FROM results WHERE identity = ? AND outcome = 'ok' ORDER BY id DESC LIMIT 1").get(identity) as { id: number; stored_at: string } | undefined;
    return r && Date.now() - Date.parse(r.stored_at) <= maxAgeS * 1000 ? r : undefined;
  }

  leader(identity: string) {
    return this.db.prepare("SELECT id, status, lane, site, labels FROM jobs INDEXED BY jobs_identity WHERE identity = ? AND joined_to IS NULL AND status IN ('queued', 'running') LIMIT 1").get(identity) as Leader | undefined;
  }

  // The execution's lane: priority while any of its live tickets is priority.
  lane(id: string): string {
    if ((this.db.prepare('SELECT lane FROM jobs WHERE id = ?').get(id) as { lane: string } | undefined)?.lane === 'exam') return 'exam';
    const r = this.db
      .prepare("SELECT 1 FROM jobs WHERE (id = ? OR joined_to = ?) AND lane = 'priority' AND status IN ('queued', 'running') LIMIT 1")
      .get(id, id);
    return r ? 'priority' : 'bulk';
  }

  // A priority ticket joined a queued bulk execution: it moves to the priority lane.
  raise(l: Leader) {
    if (this.queues.remove(l.id)) this.queues.add(l.id, 'priority', l.site, l.labels.split(','));
    this.queues.queued();
  }

  // The leader runs (or comes back queued from an expired lease): its tickets show the same.
  mirror(id: string, from: string, to: string) {
    this.db.prepare('UPDATE jobs INDEXED BY jobs_joined SET status = ? WHERE joined_to = ? AND status = ?').run(to, id, from);
  }

  // The leader finished: every ticket still waiting gets its result. Returns their ids (to wake `?wait`).
  finish(id: string) {
    const j = this.db.prepare('SELECT status, finished_at, result_id, error_class, error FROM jobs WHERE id = ?').get(id) as { status: string; finished_at: string; result_id: number; error_class: string | null; error: string | null };
    const ids = (this.db.prepare("SELECT id FROM jobs INDEXED BY jobs_joined WHERE joined_to = ? AND status IN ('queued', 'running')").all(id) as { id: string }[]).map((r) => r.id);
    this.db
      .prepare("UPDATE jobs INDEXED BY jobs_joined SET status = ?, finished_at = ?, result_id = ?, error_class = ?, error = ? WHERE joined_to = ? AND status IN ('queued', 'running')")
      .run(j.status, j.finished_at, j.result_id, j.error_class, j.error, id);
    return ids;
  }

  // The queued leader `id` left (cancelled, past its deadline) and its row is already updated: the oldest ticket joined to it becomes
  // the execution, in the queue for the same site. Returns what to do in the queues, or undefined when nobody is left.
  // shortcut: the new leader queues by its own (newer) id, so a handed-over execution loses its place in line.
  promote(id: string): Move | undefined {
    const rest = this.db.prepare("SELECT id, lane, site, labels FROM jobs INDEXED BY jobs_joined WHERE joined_to = ? AND status = 'queued' ORDER BY id").all(id) as { id: string; lane: string; site: string; labels: string }[];
    if (!rest.length) return undefined;
    const [f] = rest;
    this.db.prepare('UPDATE jobs SET joined_to = NULL WHERE id = ?').run(f.id);
    this.db.prepare('UPDATE jobs INDEXED BY jobs_joined SET joined_to = ? WHERE joined_to = ?').run(f.id, id);
    return { from: id, to: f.id, lane: rest.some((r) => r.lane === 'priority') ? 'priority' : 'bulk', site: f.site, labels: f.labels.split(',') };
  }

  // After the transaction: move the queue entries and wake the claims.
  apply(moves: (Move | undefined)[]) {
    for (const m of moves) if (m) (this.queues.remove(m.from), this.queues.add(m.to, m.lane, m.site, m.labels));
  }

  // Old finished jobs go, with their attempts, results nothing else points at, and extras files. Queued and running ones never.
  // Runs from the sweep, at most about once a minute (or per retention period when that is shorter).
  retain() {
    const ms = config().retentionHours * 3_600_000;
    if (Date.now() < this.nextRetention) return;
    this.nextRetention = Date.now() + Math.min(60_000, ms);
    const cutoff = new Date(Date.now() - ms).toISOString();
    const files = this.db.tx(() => {
      const old = "status IN ('done', 'failed', 'cancelled') AND finished_at < ?";
      this.db.prepare(`DELETE FROM attempts WHERE job_id IN (SELECT id FROM jobs WHERE ${old})`).run(cutoff);
      this.db.prepare(`DELETE FROM jobs WHERE ${old}`).run(cutoff);
      this.db.prepare('DELETE FROM batches WHERE created_at < ? AND id NOT IN (SELECT batch_id FROM jobs WHERE batch_id IS NOT NULL)').run(cutoff);
      const gone = this.db.prepare('SELECT id, extras_path FROM results WHERE stored_at < ? AND id NOT IN (SELECT result_id FROM jobs WHERE result_id IS NOT NULL)').all(cutoff) as { id: number; extras_path: string | null }[];
      for (const r of gone) this.db.prepare('DELETE FROM results WHERE id = ?').run(r.id);
      this.db.prepare('DELETE FROM outbox WHERE created_at < ? AND (sent_at IS NOT NULL OR failed = 1)').run(cutoff); // unsent rows stay
      return gone.flatMap((r) => (r.extras_path ? [r.extras_path] : []));
    });
    for (const f of files) rmSync(join(config().dataDir, f), { force: true });
  }
}
