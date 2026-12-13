import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { JobSpec, ULID_RE, identity, site, ulid, validateUrl } from '../contract/index.js';
import type { ClientRow } from './clients.service.js';
import { config } from './config.js';
import { Outbox } from './bq/outbox.service.js';
import { Db } from './db.js';
import { Executions, type Move } from './executions.service.js';
import { Exits } from './exits.service.js';
import { readExtras } from './extras.js';
import { Pacing } from './pacing.service.js';
import { labelsOf, Queues } from './queues.service.js';

type JobRow = {
  id: string; client_id: number; spec: string; lane: string; status: string; result_id: number | null; batch_id: string | null;
  error_class: string | null; error: string | null; created_at: string; finished_at: string | null; deadline_at: string;
  cached: number; joined_to: string | null;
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
    private readonly exec: Executions,
    private readonly exits: Exits,
    private readonly pacing: Pacing,
    private readonly outbox: Outbox,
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

  // One ticket: served from the cache, joined to an identical execution in flight, or a new execution.
  private insert(client: ClientRow, spec: JobSpec, batchId: string | null) {
    const id = ulid();
    const now = new Date();
    const deadline = new Date(now.getTime() + (spec.deadline_s ?? DEADLINE_S[spec.priority]) * 1000);
    const lane = spec.priority === 'priority' ? 'priority' : 'bulk';
    const labels = labelsOf(spec);
    const s = site(spec.url);
    const ident = identity(spec);
    const hit = this.exec.cached(ident, spec.max_age_s);
    const leader = hit ? undefined : this.exec.leader(ident);
    // A new execution fails now, not at its deadline, when workers are online and none holds the labels, or when every exit that does is benched on the site.
    const v = hit || leader ? 'ok' : this.exits.verdict(s, labels);
    const noExit = v === 'none' || (v === 'closed' && this.pacing.benched().length > 0);
    const status = hit ? 'done' : noExit ? 'failed' : (leader?.status ?? 'queued');
    const iso = now.toISOString();
    this.db
      .prepare(
        'INSERT INTO jobs (id, client_id, spec, engine, lane, status, deadline_at, created_at, batch_id, site, labels, identity, joined_to, cached, result_id, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, client.id, JSON.stringify(spec), spec.engine, lane, status, deadline.toISOString(), iso, batchId, s, labels.join(','), ident, leader?.id ?? null, hit ? 1 : 0, hit?.id ?? null, hit || noExit ? iso : null);
    const error = noExit ? { class: 'no_capable_worker', message: v === 'none' ? `no online worker holds the labels this job needs: ${labels.join(', ')}` : 'every online exit is benched on this site' } : undefined;
    if (error) this.db.prepare('UPDATE jobs SET error_class = ?, error = ? WHERE id = ?').run(error.class, error.message, id);
    if (hit || noExit) this.outbox.job(id); // finished at submit
    return { id, status, lane, site: s, labels, join: leader, error };
  }

  // After the transaction: a new execution goes in its queue; a ticket that joined a queued bulk one raises it if it is a priority ticket.
  private enqueue(j: ReturnType<JobsService['insert']>) {
    if (j.status === 'done' || j.status === 'failed') return;
    if (!j.join) this.queues.add(j.id, j.lane, j.site, j.labels);
    else if (j.lane === 'priority' && j.status === 'queued') this.exec.raise(j.join);
  }

  // A cached answer needs no room in the priority cap; a ticket that joins or starts an execution does.
  private full(client: ClientRow, spec: JobSpec) {
    return spec.priority === 'priority' && !this.exec.cached(identity(spec), spec.max_age_s) && this.priorityFull(client);
  }

  submit(client: ClientRow, spec: JobSpec) {
    if (this.full(client, spec)) throw new HttpException({ error: 'priority_full', retry_after: PRIORITY_RETRY_AFTER_S }, 429);
    const j = this.db.tx(() => this.insert(client, spec, null));
    this.enqueue(j);
    this.queues.queued();
    return { id: j.id, status: j.status, ...(j.error && { error: j.error }) };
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
    const tickets: { index: number; id: string; status: string; error?: { class: string; message: string } }[] = [];
    const rejected: { index: number; error: string }[] = [];
    const added: ReturnType<JobsService['insert']>[] = [];
    this.db.tx(() => {
      this.db.prepare('INSERT INTO batches (id, client_id, created_at) VALUES (?, ?, ?)').run(batchId, client.id, new Date().toISOString());
      checked.forEach((c, index) => {
        if (!c.spec) return rejected.push({ index, error: c.error! });
        if (this.full(client, c.spec)) return rejected.push({ index, error: 'priority_full' });
        const j = this.insert(client, c.spec, batchId);
        added.push(j);
        tickets.push({ index, id: j.id, status: j.status, ...(j.error && { error: j.error }) });
      });
    });
    for (const j of added) this.enqueue(j);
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
        .prepare('SELECT a.n, a.outcome, a.started_at, a.finished_at, a.exit_name, a.exit_ip, w.name AS worker FROM attempts a LEFT JOIN workers w ON w.id = a.worker_id WHERE a.job_id = ? ORDER BY a.n')
        .all(j.joined_to ?? j.id) as { n: number; outcome: string | null; started_at: string; finished_at: string | null; worker: string | null; exit_name: string | null; exit_ip: string | null }[]
    ).map((a) => ({
      n: a.n,
      worker: a.worker,
      exit: a.exit_name,
      exit_ip: a.exit_ip,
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
      cached: !!j.cached,
      age_s: j.cached ? this.age(j) : 0,
      result: j.result_id ? this.result(j.result_id) : null,
      error: j.error_class ? { class: j.error_class, message: j.error } : null,
    };
  }

  private age(j: JobRow) {
    const r = this.db.prepare('SELECT stored_at FROM results WHERE id = ?').get(j.result_id) as { stored_at: string } | undefined;
    return r ? Math.max(0, Math.floor((Date.parse(j.created_at) - Date.parse(r.stored_at)) / 1000)) : 0;
  }

  private result(id: number) {
    const r = this.db.prepare('SELECT * FROM results WHERE id = ?').get(id) as {
      outcome: string; http_status: number | null; final_url: string | null; scraped_at: string; data: string | null; extras_path: string | null; meta: string;
    };
    const { warnings, timings, worker, exit } = JSON.parse(r.meta);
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
      exit: exit ?? null,
    };
  }

  // Queued tickets → cancelled. A ticket others joined passes its execution on to them; the last one out removes it from the queue.
  private cancelQueued(ids: string[]) {
    const now = new Date().toISOString();
    const moves: (Move | { from: string })[] = [];
    const cancelled = this.db.tx(() => {
      const upd = this.db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, error_class = 'cancelled', error = 'cancelled by the client' WHERE id = ? AND status = 'queued'");
      return ids.filter((id) => {
        if (!upd.run(now, id).changes) return false;
        this.outbox.job(id);
        moves.push(this.exec.promote(id) ?? { from: id });
        return true;
      });
    });
    for (const m of moves) 'to' in m ? this.exec.apply([m]) : this.queues.remove(m.from);
    for (const id of cancelled) this.queues.finished(id);
    return cancelled;
  }

  cancel(client: ClientRow, id: string) {
    const j = this.own(client, id);
    if (!this.cancelQueued([j.id]).length) throw new ConflictException(`job is ${j.status}; only a queued job can be cancelled`);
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
    const queued = (this.db.prepare("SELECT id FROM jobs WHERE batch_id = ? AND status = 'queued'").all(b.id) as { id: string }[]).map((r) => r.id);
    const ids = this.cancelQueued(queued);
    return { id: b.id, cancelled: ids.length, counts: this.counts(b.id) };
  }
}
