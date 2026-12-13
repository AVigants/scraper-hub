import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { JobSpec, ULID_RE, site, ulid, validateUrl } from '../contract/index.js';
import type { ClientRow } from './clients.service.js';
import { config } from './config.js';
import { Db } from './db.js';
import { readExtras } from './extras.js';
import { labelsOf, Queues } from './queues.service.js';

type JobRow = {
  id: string; client_id: number; spec: string; lane: string; status: string; result_id: number | null; batch_id: string | null;
  error_class: string | null; error: string | null; created_at: string; finished_at: string | null; deadline_at: string;
};

const DEADLINE_S = { bulk: 48 * 3600, priority: 300 };
export const MAX_BATCH = 1000;
export const MAX_WAIT_S = 90;
const MAX_PAGE = 500;
const STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'];
const FINAL = new Set(['done', 'failed', 'cancelled']);
const PRIORITY_RETRY_AFTER_S = 5; // shortcut: a fixed hint; derive it from the oldest priority job's age if callers need better

// Same text the global validation pipe produces: "<path>: <message>".
const issueText = (issues: readonly { path: PropertyKey[]; message: string }[]) => issues.map((i) => (i.path.length ? `${i.path.map(String).join('.')}: ${i.message}` : i.message));

@Injectable()
export class JobsService {
  constructor(
    private readonly db: Db,
    private readonly queues: Queues,
  ) {}

  // Schema + SSRF check; errors read "<field>: <reason>" like the validation pipe's.
  async parse(item: unknown): Promise<{ spec?: JobSpec; errors?: string[] }> {
    const p = JobSpec.safeParse(item);
    if (!p.success) return { errors: issueText(p.error.issues) };
    const v = await validateUrl(p.data.url, config().ssrfAllowHosts);
    return v.ok ? { spec: p.data } : { errors: [`url: ${v.error}`] };
  }

  // The 429 for a priority job over the per-client cap or the total cap (queued + running both count).
  private priorityFull(client: ClientRow) {
    const count = (extra: string, ...args: number[]) =>
      (this.db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE lane = 'priority' AND status IN ('queued', 'running')${extra}`).get(...args) as { c: number }).c;
    return count(' AND client_id = ?', client.id) >= client.priority_cap || count('') >= config().priorityCapTotal;
  }

  private insert(client: ClientRow, spec: JobSpec, batchId: string | null) {
    const id = ulid();
    const now = new Date();
    const deadline = new Date(now.getTime() + (spec.deadline_s ?? DEADLINE_S[spec.priority]) * 1000);
    const lane = spec.priority === 'priority' ? 'priority' : 'bulk';
    const labels = labelsOf(spec);
    const s = site(spec.url);
    this.db
      .prepare('INSERT INTO jobs (id, client_id, spec, engine, lane, status, deadline_at, created_at, batch_id, site, labels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, client.id, JSON.stringify(spec), spec.engine, lane, 'queued', deadline.toISOString(), now.toISOString(), batchId, s, labels.join(','));
    return { id, lane, site: s, labels };
  }

  submit(client: ClientRow, spec: JobSpec) {
    if (spec.priority === 'priority' && this.priorityFull(client)) throw new HttpException({ error: 'priority_full', retry_after: PRIORITY_RETRY_AFTER_S }, 429);
    const j = this.insert(client, spec, null);
    this.queues.add(j.id, j.lane, j.site, j.labels);
    this.queues.queued();
    return { id: j.id, status: 'queued' };
  }

  // One batch: invalid items and items over the priority cap are rejected by index, the rest are accepted.
  async submitBatch(client: ClientRow, items: unknown[]) {
    const checked = await Promise.all(
      items.map(async (item) => {
        const p = await this.parse(item);
        return p.spec ? { spec: p.spec } : { error: p.errors!.join('; ') };
      }),
    );
    const batchId = ulid();
    const tickets: { index: number; id: string; status: string }[] = [];
    const rejected: { index: number; error: string }[] = [];
    const added: ReturnType<JobsService['insert']>[] = [];
    this.db.tx(() => {
      this.db.prepare('INSERT INTO batches (id, client_id, created_at) VALUES (?, ?, ?)').run(batchId, client.id, new Date().toISOString());
      checked.forEach((c, index) => {
        if (!c.spec) return rejected.push({ index, error: c.error! });
        if (c.spec.priority === 'priority' && this.priorityFull(client)) return rejected.push({ index, error: 'priority_full' });
        const j = this.insert(client, c.spec, batchId);
        added.push(j);
        tickets.push({ index, id: j.id, status: 'queued' });
      });
    });
    for (const j of added) this.queues.add(j.id, j.lane, j.site, j.labels);
    if (added.length) this.queues.queued();
    return { batch_id: batchId, tickets, rejected };
  }

  // Another client's job is a 404 too: ids never confirm each other's existence.
  private own(client: ClientRow, id: string) {
    const row = ULID_RE.test(id)
      ? (this.db.prepare('SELECT * FROM jobs WHERE id = ? AND client_id = ?').get(id, client.id) as JobRow | undefined)
      : undefined;
    if (!row) throw new NotFoundException('no such job');
    return row;
  }

  // Resolves when the job is final or `ms` have passed (the caller re-reads it): check and register in one tick, so no wake-up slips between.
  async waitDone(client: ClientRow, id: string, ms: number) {
    const j = this.own(client, id);
    if (!FINAL.has(j.status)) await this.queues.waitFinished(j.id, ms);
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
    return { ...this.view(j), spec: JSON.parse(j.spec) as JobSpec, attempts };
  }

  private view(j: JobRow) {
    return {
      id: j.id,
      batch_id: j.batch_id,
      status: j.status,
      lane: j.lane,
      created_at: j.created_at,
      finished_at: j.finished_at,
      deadline_at: j.deadline_at,
      cached: false,
      age_s: 0,
      result: j.result_id ? this.result(j.result_id) : null,
      error: j.error_class ? { class: j.error_class, message: j.error } : null,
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
    this.queues.remove(j.id);
    this.queues.finished(j.id);
    return { id: j.id, status: 'cancelled' };
  }

  private ownBatch(client: ClientRow, id: string) {
    const row = ULID_RE.test(id) ? (this.db.prepare('SELECT id, created_at FROM batches WHERE id = ? AND client_id = ?').get(id, client.id) as { id: string; created_at: string } | undefined) : undefined;
    if (!row) throw new NotFoundException('no such batch');
    return row;
  }

  private counts(batchId: string) {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS c FROM jobs WHERE batch_id = ? GROUP BY status').all(batchId) as { status: string; c: number }[]) counts[r.status] = r.c;
    return counts;
  }

  // ?results=1 pages through the jobs ordered by id (stable: a job never moves); `next` is the cursor for `after`, null at the end.
  batch(client: ClientRow, id: string, q: { results?: string; status?: string; after?: string; limit?: string }) {
    const b = this.ownBatch(client, id);
    const counts = this.counts(b.id);
    const head = { id: b.id, created_at: b.created_at, total: Object.values(counts).reduce((a, n) => a + n, 0), counts };
    if (!q.results || q.results === '0' || q.results === 'false') return head;
    const limit = q.limit === undefined ? 100 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new BadRequestException([`limit: an integer from 1 to ${MAX_PAGE}`]);
    if (q.status !== undefined && !STATUSES.includes(q.status)) throw new BadRequestException([`status: one of ${STATUSES.join(', ')}`]);
    if (q.after !== undefined && !ULID_RE.test(q.after)) throw new BadRequestException(['after: a cursor from a previous page']);
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE batch_id = ?${q.status ? ' AND status = ?' : ''}${q.after ? ' AND id > ?' : ''} ORDER BY id LIMIT ?`)
      .all(b.id, ...(q.status ? [q.status] : []), ...(q.after ? [q.after] : []), limit) as JobRow[];
    return { ...head, jobs: rows.map((r) => this.view(r)), next: rows.length === limit ? rows[rows.length - 1].id : null };
  }

  cancelBatch(client: ClientRow, id: string) {
    const b = this.ownBatch(client, id);
    const ids = this.db.tx(() => {
      const queued = (this.db.prepare("SELECT id FROM jobs WHERE batch_id = ? AND status = 'queued'").all(b.id) as { id: string }[]).map((r) => r.id);
      this.db
        .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, error_class = 'cancelled', error = 'cancelled by the client' WHERE batch_id = ? AND status = 'queued'")
        .run(new Date().toISOString(), b.id);
      return queued;
    });
    for (const jid of ids) (this.queues.remove(jid), this.queues.finished(jid));
    return { id: b.id, cancelled: ids.length, counts: this.counts(b.id) };
  }
}
