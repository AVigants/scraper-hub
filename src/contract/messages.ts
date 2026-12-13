import { z } from 'zod';
import { Outcome } from './job.js';

export const IsoUtc = z.iso.datetime();

export const ClaimRequest = z.strictObject({
  free: z.int().min(0).max(64),
  labels: z.array(z.string().max(64)).max(32),
  version: z.string().max(64),
  hold_ms: z.int().min(0).max(60_000).optional(), // how long the worker will wait for work; the hub holds min(this, CLAIM_HOLD_MS)
});
export type ClaimRequest = z.infer<typeof ClaimRequest>;

// job.spec is validated again by the worker (JobSpec) before it runs
export const ClaimResponse = z.object({
  lease_ms: z.int().positive(),
  jobs: z.array(z.object({ attempt_id: z.string(), job: z.object({ id: z.string(), spec: z.unknown() }) })),
});
export type ClaimResponse = z.infer<typeof ClaimResponse>;

export const LeaseRequest = z.strictObject({ attempt_ids: z.array(z.string()).max(256) });

const Timings = z.strictObject({
  queue_ms: z.number().min(0).default(0), // the hub fills this in
  nav_ms: z.number().min(0).default(0),
  challenge_ms: z.number().min(0).default(0),
  script_ms: z.number().min(0).default(0),
  total_ms: z.number().min(0).default(0),
});

export const WORKER_OUTCOMES = Outcome.exclude(['no_capable_worker', 'deadline', 'cancelled']);

// What a worker posts for one attempt. Extras (html, headers, cookies, console) only when the job asked for them.
export const WorkerResult = z.strictObject({
  attempt_id: z.string(),
  outcome: WORKER_OUTCOMES,
  http_status: z.int().min(100).max(599).nullable().default(null),
  final_url: z.string().nullable().default(null),
  scraped_at: IsoUtc,
  error: z.string().max(4000).nullable().default(null),
  data: z.unknown().default(null),
  html: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  cookies: z.array(z.record(z.string(), z.unknown())).optional(),
  console: z.array(z.unknown()).optional(),
  warnings: z.array(z.string()).default([]),
  timings: Timings.prefault({}),
});
export type WorkerResult = z.infer<typeof WorkerResult>;
