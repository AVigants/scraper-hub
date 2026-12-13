import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { type JobSpec, ULID_RE, ulid } from '../contract/index.js';
import type { ClientRow } from './clients.service.js';
import { Db } from './db.js';
import { readExtras } from './extras.js';

type JobRow = {
  id: string; client_id: number; spec: string; lane: string; status: string; result_id: number | null;
  error_class: string | null; error: string | null; created_at: string; finished_at: string | null;
};

const DEADLINE_S = { bulk: 48 * 3600, priority: 300 };

@Injectable()
export class JobsService {
  constructor(private readonly db: Db) {}

  submit(client: ClientRow, spec: JobSpec) {
    const id = ulid();
    const now = new Date();
    const deadline = new Date(now.getTime() + (spec.deadline_s ?? DEADLINE_S[spec.priority]) * 1000);
    this.db
      .prepare('INSERT INTO jobs (id, client_id, spec, engine, lane, status, deadline_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, client.id, JSON.stringify(spec), spec.engine, spec.priority === 'priority' ? 'priority' : 'bulk', 'queued', deadline.toISOString(), now.toISOString());
    return { id, status: 'queued' };
  }

  // Another client's job is a 404 too: ids never confirm each other's existence.
  private own(client: ClientRow, id: string) {
    const row = ULID_RE.test(id)
      ? (this.db.prepare('SELECT * FROM jobs WHERE id = ? AND client_id = ?').get(id, client.id) as JobRow | undefined)
      : undefined;
    if (!row) throw new NotFoundException('no such job');
    return row;
  }

  get(client: ClientRow, id: string) {
    const j = this.own(client, id);
    const attempts = (
      this.db
        .prepare('SELECT a.n, a.outcome, a.started_at, a.finished_at, w.name AS worker FROM attempts a LEFT JOIN workers w ON w.id = a.worker_id WHERE a.job_id = ? ORDER BY a.n')
        .all(j.id) as { n: number; outcome: string | null; started_at: string; finished_at: string | null; worker: string | null }[]
    ).map((a) => ({
      n: a.n,
      worker: a.worker,
      outcome: a.outcome,
      took_ms: a.finished_at ? Date.parse(a.finished_at) - Date.parse(a.started_at) : null,
    }));
    return {
      id: j.id,
      batch_id: null,
      status: j.status,
      lane: j.lane,
      created_at: j.created_at,
      finished_at: j.finished_at,
      cached: false,
      age_s: 0,
      spec: JSON.parse(j.spec) as JobSpec,
      result: j.result_id ? this.result(j.result_id) : null,
      error: j.error_class ? { class: j.error_class, message: j.error } : null,
      attempts,
    };
  }

  private result(id: number) {
    const r = this.db.prepare('SELECT * FROM results WHERE id = ?').get(id) as {
      outcome: string; http_status: number | null; final_url: string | null; scraped_at: string; data: string | null; extras_path: string | null; meta: string;
    };
    const { warnings, timings, worker } = JSON.parse(r.meta);
    return {
      outcome: r.outcome,
      http_status: r.http_status,
      final_url: r.final_url,
      scraped_at: r.scraped_at,
      data: r.data === null ? null : JSON.parse(r.data),
      ...(r.extras_path ? readExtras(r.extras_path) : {}),
      warnings,
      timings,
      worker,
    };
  }

  cancel(client: ClientRow, id: string) {
    const j = this.own(client, id);
    const done = this.db
      .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, error_class = 'cancelled', error = 'cancelled by the client' WHERE id = ? AND status = 'queued'")
      .run(new Date().toISOString(), j.id);
    if (!done.changes) throw new ConflictException(`job is ${j.status}; only a queued job can be cancelled`);
    return { id: j.id, status: 'cancelled' };
  }
}
