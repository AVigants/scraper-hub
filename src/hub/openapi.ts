//========== IMPORTS ==========
import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';
import { Applied, BatchCancelled, BatchHead, BatchPage, BatchSubmitted, CONTRACT_VERSION, ClaimRequest, ClaimResponse, Enrolled, EnrollRequest, ErrorBody, Fleet, Health, HostRule, HostView, JobCancelled, JobDetail, JobSpec, JobView, LeaseRequest, PriorityFull, Renewed, Ticket, Whoami, WorkerResult } from '../contract/index.js';
import { MAX_BATCH } from './jobs.service.js';

//========== VARIABLES ==========
type Param = { name: string; description: string; schema: object };
type Op = {
  tag: 'client' | 'worker' | 'ops';
  auth: 'clientKey' | 'workerKey' | 'enrollToken' | null;
  summary: string;
  query?: Param[];
  body?: { schema: z.ZodType; examples?: Record<string, unknown> };
  // status → what comes back; `examples` hang on that response
  responses: Record<number, { description: string; schema: z.ZodType; examples?: Record<string, unknown> }>;
};

const WAIT: Param = { name: 'wait', description: 'Seconds to hold the request until the job is final (0 to 90). Final → 200, still running → 202 with the current state.', schema: { type: 'number', minimum: 0, maximum: 90 } };

const SPEC_EXAMPLE = {
  url: 'https://example.com/product/42',
  engine: 'browser',
  script: 'document.querySelector("h1").textContent',
  return: ['html'],
  proxy: 'any',
  priority: 'bulk',
  client_ref: 'ducky-run-17',
};
const RESULT_EXAMPLE = {
  id: '01JH8YV3ZK0Q4C6W2R7TD9NPXA',
  batch_id: null,
  status: 'done',
  lane: 'bulk',
  created_at: '2026-12-15T10:00:00.000Z',
  finished_at: '2026-12-15T10:00:04.200Z',
  deadline_at: '2026-12-17T10:00:00.000Z',
  cached: false,
  age_s: 0,
  result: { outcome: 'ok', http_status: 200, final_url: 'https://example.com/product/42', scraped_at: '2026-12-15T10:00:04.100Z', data: 'Product 42', html: '<html>…</html>', warnings: [], timings: { queue_ms: 12, nav_ms: 800, challenge_ms: 0, script_ms: 4, total_ms: 3900 }, worker: 'w1', exit: 'direct' },
  error: null,
};
const BATCH_EXAMPLE = {
  batch_id: '01JH8YV3ZK0Q4C6W2R7TD9NPXB',
  tickets: [{ index: 0, id: '01JH8YV3ZK0Q4C6W2R7TD9NPXC', status: 'queued' }],
  rejected: [{ index: 1, error: 'url: not a valid URL' }],
};

const JobsRequest = z.union([JobSpec, z.strictObject({ jobs: z.array(JobSpec).min(1).max(MAX_BATCH) })]);

// Every route of blueprint "API", by "method path" as Nest writes it. Schemas are the contract's zod schemas; a route missing here fails test/openapi.test.ts.
const OPS: Record<string, Op> = {
  'post /v1/jobs': {
    tag: 'client',
    auth: 'clientKey',
    summary: 'Submit one job, or { jobs: [...] } (1 to 1000) as a batch',
    query: [WAIT],
    body: { schema: JobsRequest, examples: { job: { value: SPEC_EXAMPLE }, batch: { value: { jobs: [SPEC_EXAMPLE, { url: 'https://example.com/b', engine: 'http' }] } } } },
    responses: {
      200: { description: 'With ?wait: the job is final', schema: JobDetail, examples: { done: { value: { ...RESULT_EXAMPLE, spec: SPEC_EXAMPLE, attempts: [] } } } },
      202: { description: 'A ticket; or a batch (tickets + rejected); or, with ?wait, the job still running', schema: z.union([Ticket, BatchSubmitted, JobDetail]), examples: { batch: { value: BATCH_EXAMPLE } } },
      400: { description: 'Invalid job spec: message lists "<field>: <reason>"', schema: ErrorBody },
      429: { description: 'priority_full: the priority lane is full for this client or in total', schema: PriorityFull },
    },
  },
  'get /v1/jobs/{id}': { tag: 'client', auth: 'clientKey', summary: 'A job: status and result', query: [WAIT], responses: { 200: { description: 'The job (final when ?wait was given and it finished)', schema: JobDetail, examples: { done: { value: { ...RESULT_EXAMPLE, spec: SPEC_EXAMPLE, attempts: [] } } } }, 202: { description: 'With ?wait: still running', schema: JobDetail }, 404: { description: 'No such job (also another client\'s)', schema: ErrorBody } } },
  'delete /v1/jobs/{id}': { tag: 'client', auth: 'clientKey', summary: 'Cancel a job if it is still queued', responses: { 200: { description: 'Cancelled', schema: JobCancelled }, 404: { description: 'No such job', schema: ErrorBody }, 409: { description: 'Not queued any more', schema: ErrorBody } } },
  'get /v1/batches/{id}': {
    tag: 'client',
    auth: 'clientKey',
    summary: 'A batch: counts; with ?results=1 a page of its jobs',
    query: [
      { name: 'results', description: '1 adds `jobs` and `next`', schema: { type: 'string', enum: ['0', '1', 'true', 'false'] } },
      { name: 'status', description: 'Only jobs in this status', schema: { type: 'string', enum: ['queued', 'running', 'done', 'failed', 'cancelled'] } },
      { name: 'after', description: 'Cursor: the `next` of the previous page', schema: { type: 'string' } },
      { name: 'limit', description: 'Page size, 1 to 500', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
    ],
    responses: { 200: { description: 'Counts, and a page of jobs with ?results=1', schema: BatchPage }, 400: { description: 'Bad limit, status or cursor', schema: ErrorBody }, 404: { description: 'No such batch', schema: ErrorBody } },
  },
  'delete /v1/batches/{id}': { tag: 'client', auth: 'clientKey', summary: 'Cancel what is still queued in a batch (running jobs finish)', responses: { 200: { description: 'How many were cancelled', schema: BatchCancelled }, 404: { description: 'No such batch', schema: ErrorBody } } },
  'get /v1/hosts/{site}': { tag: 'ops', auth: 'clientKey', summary: 'The host rule of a site (custom: false = the defaults)', responses: { 200: { description: 'The rule', schema: HostView }, 400: { description: 'Not a host name', schema: ErrorBody } } },
  'put /v1/hosts/{site}': { tag: 'ops', auth: 'clientKey', summary: 'Set the host rule of a site', body: { schema: HostRule, examples: { rule: { value: { gap_floor_ms: 5000, max_parallel: 2, note: 'rate-limits above 1 req / 5 s' } } } }, responses: { 200: { description: 'The rule now in force', schema: HostView }, 400: { description: 'Invalid rule', schema: ErrorBody } } },
  'delete /v1/hosts/{site}': { tag: 'ops', auth: 'clientKey', summary: 'Back to the defaults', responses: { 200: { description: 'The defaults', schema: HostView } } },
  'get /v1/fleet': { tag: 'ops', auth: 'clientKey', summary: 'Workers, labels, exits, benches, queue depth', responses: { 200: { description: 'The fleet', schema: Fleet } } },
  'post /mcp': {
    tag: 'client',
    auth: 'clientKey',
    summary: 'MCP over Streamable HTTP (stateless): the same operations as tools',
    body: { schema: z.looseObject({ jsonrpc: z.literal('2.0'), method: z.string(), id: z.union([z.string(), z.number()]).optional(), params: z.record(z.string(), z.unknown()).optional() }), examples: { list: { value: { jsonrpc: '2.0', id: 1, method: 'tools/list' } } } },
    responses: { 200: { description: 'A JSON-RPC response (JSON or one SSE event)', schema: z.looseObject({ jsonrpc: z.literal('2.0') }) } },
  },
  'get /v1/health': { tag: 'ops', auth: null, summary: 'Open; version = CONTRACT_VERSION', responses: { 200: { description: 'Alive', schema: Health } } },
  'get /v1/whoami': { tag: 'ops', auth: 'clientKey', summary: 'The client a key belongs to', responses: { 200: { description: 'The client', schema: Whoami } } },
  'post /v1/worker/enroll': { tag: 'worker', auth: 'enrollToken', summary: 'A new box asks for its worker key (the hub\'s ENROLL_TOKEN is the bearer); 404 when no token is configured', body: { schema: EnrollRequest }, responses: { 200: { description: 'The key, shown once', schema: Enrolled }, 400: { description: 'Invalid name', schema: ErrorBody }, 404: { description: 'Enrollment is off', schema: ErrorBody } } },
  'post /v1/worker/claim': { tag: 'worker', auth: 'workerKey', summary: 'Take jobs (long-poll: held while nothing is eligible)', body: { schema: ClaimRequest }, responses: { 200: { description: 'Jobs with their attempt ids, possibly none', schema: ClaimResponse }, 503: { description: 'The hub is stopping', schema: ErrorBody } } },
  'post /v1/worker/lease': { tag: 'worker', auth: 'workerKey', summary: 'Renew the leases of running attempts', body: { schema: LeaseRequest }, responses: { 200: { description: 'The attempt ids still leased', schema: Renewed } } },
  'post /v1/worker/result': { tag: 'worker', auth: 'workerKey', summary: 'Post the result of an attempt (idempotent: unknown or repeated attempt_id → applied: false)', body: { schema: WorkerResult }, responses: { 200: { description: 'Whether it was applied', schema: Applied }, 400: { description: 'Invalid result', schema: ErrorBody } } },
};

//========== HELPER FUNCTIONS ==========
// zod → the schema object OpenAPI 3.1 takes (JSON Schema 2020-12 without its $schema line).
const schema = (s: z.ZodType, io: 'input' | 'output') => {
  const { $schema: _, ...json } = z.toJSONSchema(s, { target: 'draft-2020-12', io }) as Record<string, unknown>;
  return json;
};

const json = (s: z.ZodType, io: 'input' | 'output', examples?: Record<string, unknown>) => ({ 'application/json': { schema: schema(s, io), ...(examples && { examples }) } });

// Nest finds the routes; this fills in tags, security, bodies, query and responses from OPS.
function patch(doc: OpenAPIObject) {
  const seen = new Set<string>();
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(item) as [string, any][]) {
      const def = OPS[`${method} ${path}`];
      if (!def) continue;
      seen.add(`${method} ${path}`);
      op.tags = [def.tag];
      op.summary = def.summary;
      op.security = def.auth ? [{ [def.auth]: [] }] : [];
      op.parameters = [...(op.parameters ?? []).filter((p: { in: string }) => p.in === 'path'), ...(def.query ?? []).map((q) => ({ ...q, in: 'query', required: false }))];
      if (def.body) op.requestBody = { required: true, content: json(def.body.schema, 'input', def.body.examples) };
      else delete op.requestBody;
      op.responses = Object.fromEntries(
        Object.entries({
          ...def.responses,
          ...(def.auth && { 401: { description: 'No key, or an unknown key', schema: ErrorBody }, 403: { description: 'The wrong kind of key for this route', schema: ErrorBody } }),
        }).map(([status, r]) => [status, { description: r.description, content: json(r.schema, 'output', (r as { examples?: Record<string, unknown> }).examples) }]),
      );
    }
  }
  for (const [path, item] of Object.entries(doc.paths)) for (const method of Object.keys(item)) if (!seen.has(`${method} ${path}`)) throw new Error(`openapi: no OPS entry for ${method} ${path}`);
  return doc;
}

//========== MAIN ==========
export function setupDocs(app: INestApplication) {
  const builder = new DocumentBuilder()
    .setTitle('ScraperHub')
    .setDescription('Scraping service: submit jobs, read results. Client key `shk_…` for client routes, worker key `shw_…` for worker routes.')
    .setVersion(CONTRACT_VERSION)
    .setOpenAPIVersion('3.1.0')
    .addTag('client', 'Jobs and batches (client key)')
    .addTag('worker', 'Claim, lease, result, enroll (worker key)')
    .addTag('ops', 'Health, fleet, host rules')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Client key (npm run key -- client <name>), shk_…' }, 'clientKey')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Worker key (npm run key -- worker <name>), shw_…' }, 'workerKey')
    .addBearerAuth({ type: 'http', scheme: 'bearer', description: "The hub's ENROLL_TOKEN" }, 'enrollToken')
    .build();
  SwaggerModule.setup('docs', app, () => patch(SwaggerModule.createDocument(app, builder)));
}
