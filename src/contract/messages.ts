import { z } from 'zod';
import { Outcome } from './job.js';

export const IsoUtc = z.iso.datetime();

// One way out to the internet a worker has. public_ip: what an IP echo says through that exit (null until known).
export const Exit = z.strictObject({
  name: z.string().min(1).max(64),
  pool: z.string().min(1).max(64),
  country: z.string().max(8).nullable().default(null),
  public_ip: z.string().max(64).nullable().default(null),
});
export type Exit = z.infer<typeof Exit>;

// What a worker tells the hub about itself with each claim and each lease renewal (BigQuery fleet rows, slice 08). Busy slots are the hub's own count: a full worker doesn't claim.
export const WorkerStats = z.strictObject({
  slots: z.int().min(0),
  browsers: z.int().min(0),
  rss_bytes: z.number().min(0),
  chromium: z.int().min(0),
  sha: z.string().max(64),
});
export type WorkerStats = z.infer<typeof WorkerStats>;

export const ClaimRequest = z.strictObject({
  free: z.int().min(0).max(64),
  labels: z.array(z.string().max(64)).max(32),
  exits: z.array(Exit).max(64).default([]), // none = one `direct` exit with an unknown IP
  version: z.string().max(64),
  stats: WorkerStats.optional(),
  hold_ms: z.int().min(0).max(60_000).optional(), // how long the worker will wait for work; the hub holds min(this, CLAIM_HOLD_MS)
});
export type ClaimRequest = z.infer<typeof ClaimRequest>;

// job.spec is validated again by the worker (JobSpec) before it runs
export const ClaimResponse = z.object({
  lease_ms: z.int().positive(),
  // exam_origin: set on an exam job only, the hub's own origin; the worker's SSRF guard lets that one job reach it
  jobs: z.array(z.object({ attempt_id: z.string(), job: z.object({ id: z.string(), spec: z.unknown() }), exit: Exit.optional(), exam_origin: z.string().optional() })),
});
export type ClaimResponse = z.infer<typeof ClaimResponse>;

export const LeaseRequest = z.strictObject({ attempt_ids: z.array(z.string()).max(256), stats: WorkerStats.optional() });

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
  bytes: z.int().min(0).optional(), // size of the page body, when the engine knows it
  data: z.unknown().default(null),
  html: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  cookies: z.array(z.record(z.string(), z.unknown())).optional(),
  console: z.array(z.unknown()).optional(),
  warnings: z.array(z.string()).default([]),
  timings: Timings.prefault({}),
});
export type WorkerResult = z.infer<typeof WorkerResult>;

// A host rule (PUT /v1/hosts/:site): what a site tolerates, per exit IP. Omitted fields take their defaults.
export const HostRule = z.strictObject({
  gap_floor_ms: z.int().min(0).max(3_600_000).default(0),
  max_parallel: z.int().min(1).max(64).default(1),
  note: z.string().max(500).nullable().default(null),
});
export type HostRule = z.infer<typeof HostRule>;

// POST /v1/worker/enroll: a new box asks for its own key (Authorization: Bearer <ENROLL_TOKEN>).
export const EnrollRequest = z.strictObject({ name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'letters, digits, . _ - (1 to 64)') });
export type EnrollRequest = z.infer<typeof EnrollRequest>;
