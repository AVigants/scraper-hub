import { z } from 'zod';
import { Exit, IsoUtc } from './messages.js';
import { JobSpec, Outcome } from './job.js';

// What the hub answers to a client (response bodies). Feeds the OpenAPI document; the MCP tools hand the same JSON on.
export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const;
const Status = z.enum(JOB_STATUSES);

export const JobResult = z.object({
  outcome: Outcome,
  http_status: z.int().nullable(),
  final_url: z.string().nullable(),
  scraped_at: IsoUtc,
  data: z.unknown(),
  html: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  cookies: z.array(z.record(z.string(), z.unknown())).optional(),
  console: z.array(z.unknown()).optional(),
  warnings: z.array(z.string()),
  timings: z.record(z.string(), z.number()),
  worker: z.string().nullable().optional(),
  exit: z.unknown().nullable(),
});

export const JobView = z.object({
  id: z.string(),
  batch_id: z.string().nullable(),
  status: Status,
  lane: z.enum(['bulk', 'priority']),
  created_at: IsoUtc,
  finished_at: IsoUtc.nullable(),
  deadline_at: IsoUtc,
  cached: z.boolean(),
  age_s: z.int(),
  result: JobResult.nullable(),
  error: z.object({ class: z.string(), message: z.string().nullable() }).nullable(),
});

export const JobDetail = JobView.extend({
  spec: JobSpec,
  attempts: z.array(z.object({ n: z.int(), worker: z.string().nullable(), exit: z.string().nullable(), exit_ip: z.string().nullable(), outcome: z.string().nullable(), took_ms: z.int().nullable() })),
});

export const Ticket = z.object({ id: z.string(), status: Status, error: z.object({ class: z.string(), message: z.string() }).optional() });
export const BatchSubmitted = z.object({
  batch_id: z.string(),
  tickets: z.array(Ticket.extend({ index: z.int() })),
  rejected: z.array(z.object({ index: z.int(), error: z.string() })),
});

export const BatchHead = z.object({ id: z.string(), created_at: IsoUtc, total: z.int(), counts: z.record(z.string(), z.int()) });
export const BatchPage = BatchHead.extend({ jobs: z.array(JobView).optional(), next: z.string().nullable().optional() });

export const JobCancelled = z.object({ id: z.string(), status: z.literal('cancelled') });
export const BatchCancelled = z.object({ id: z.string(), cancelled: z.int(), counts: z.record(z.string(), z.int()) });

export const Fleet = z.object({
  workers: z.array(
    z.object({
      name: z.string(),
      labels: z.array(z.string()),
      version: z.string().nullable(),
      last_seen: IsoUtc.nullable(),
      exam_at: IsoUtc.nullable(),
      examining: z.boolean(),
      online: z.boolean(),
      in_flight: z.int(),
      exits: z.array(Exit.extend({ benched: z.array(z.object({ site: z.string(), until: IsoUtc })) })),
    }),
  ),
  queues: z.record(z.string(), z.int()),
});

export const HostView = z.object({ site: z.string(), gap_floor_ms: z.int(), max_parallel: z.int(), note: z.string().nullable(), custom: z.boolean() });

export const Health = z.object({ ok: z.boolean(), version: z.string(), uptime_s: z.int() });
export const Whoami = z.object({ client: z.string() });
export const Enrolled = z.object({ name: z.string(), key: z.string() });
export const Renewed = z.object({ renewed: z.array(z.string()) });
export const Applied = z.object({ applied: z.boolean() });
export const ErrorBody = z.object({ statusCode: z.int(), message: z.union([z.string(), z.array(z.string())]), error: z.string().optional() });
export const PriorityFull = z.object({ error: z.literal('priority_full'), retry_after: z.int() });
