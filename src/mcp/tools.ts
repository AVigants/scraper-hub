//========== IMPORTS ==========
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CONTRACT_VERSION, HostRule, JOB_STATUSES, JobSpec } from '../contract/index.js';

//========== VARIABLES ==========
const DEFAULT_MAX_HTML_BYTES = 200_000;
const MAX_WAIT_S = 90; // the hub's own cap on ?wait
const CALL_SLACK_MS = 30_000; // a hub call gives up this long after the wait it asked for

export type ApiReply = { status: number; body: any };
// One call to the hub's client API; never throws (a hub that cannot be reached is a reply too).
export type Api = (method: string, path: string, body?: unknown, waitS?: number) => Promise<ApiReply>;

//========== HELPER FUNCTIONS ==========
// Over MCP `html` is cut at MCP_MAX_HTML_BYTES (read per call: tests and operators set it in env); the HTTP API never cuts.
function cutHtml(job: any) {
  const html = job?.result?.html;
  const max = Number(process.env.MCP_MAX_HTML_BYTES || DEFAULT_MAX_HTML_BYTES);
  if (typeof html !== 'string' || Buffer.byteLength(html) <= max) return job;
  const cut = Buffer.from(html).subarray(0, max).toString().replace(/�$/, ''); // a cut inside a character leaves one replacement char
  return { ...job, result: { ...job.result, html: cut, html_truncated: true } };
}

const text = (value: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError });

// A finished job that did not end `done` (failed, cancelled) is a tool error carrying the job JSON; a running one (wait ran out) is not.
const jobOut = (r: ApiReply) => (r.status >= 400 ? text({ http_status: r.status, ...r.body }, true) : text(cutHtml(r.body), r.body.status === 'failed' || r.body.status === 'cancelled'));

// The hub's client API over HTTP: the /mcp route (loopback, the caller's own key) and the stdio entry (HUB_URL, CLIENT_KEY) both use this.
export function hubApi(base: string, key: string): Api {
  return async (method, path, body, waitS = 0) => {
    try {
      const res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(waitS * 1000 + CALL_SLACK_MS),
      });
      const raw = await res.text();
      return { status: res.status, body: raw ? JSON.parse(raw) : {} };
    } catch (e) {
      return { status: 503, body: { error: 'hub_unreachable', message: `cannot reach the hub at ${base}: ${e instanceof Error ? e.message : e}` } };
    }
  };
}

//========== MAIN ==========
export function createMcpServer(api: Api) {
  const server = new McpServer({ name: 'scraperhub', version: CONTRACT_VERSION });
  const Id = z.string().min(1);

  server.registerTool(
    'scrape',
    { description: `Scrape one URL and wait for the job (up to ${MAX_WAIT_S} s). Returns the job: status, result (outcome, data, html when asked), attempts. A failed job is a tool error with the same JSON; a job still running after the wait comes back with its status, poll it with get_job.`, inputSchema: JobSpec },
    async (spec) => jobOut(await api('POST', `/v1/jobs?wait=${MAX_WAIT_S}`, spec, MAX_WAIT_S)),
  );

  server.registerTool(
    'submit_batch',
    {
      description: 'Submit 1 to 1000 job specs. Valid specs are accepted whatever the others do: returns { batch_id, tickets, rejected }. A spec rejected as priority_full makes this a tool error (the rest is in the batch anyway).',
      // z.unknown() beside the spec: an invalid item must reach the hub and come back in `rejected`, not fail the whole call here
      inputSchema: { jobs: z.array(z.union([JobSpec, z.unknown()])).min(1).max(1000) },
    },
    async ({ jobs }) => {
      const r = await api('POST', '/v1/jobs', { jobs });
      return r.status >= 400 ? text({ http_status: r.status, ...r.body }, true) : text(r.body, r.body.rejected?.some((x: { error: string }) => x.error === 'priority_full'));
    },
  );

  server.registerTool(
    'get_job',
    { description: 'One job by id: status and result. wait = seconds to hold until it is final (max 90).', inputSchema: { id: Id, wait: z.number().min(0).max(MAX_WAIT_S).optional() } },
    async ({ id, wait }) => jobOut(await api('GET', `/v1/jobs/${encodeURIComponent(id)}${wait === undefined ? '' : `?wait=${wait}`}`, undefined, wait)),
  );

  server.registerTool(
    'get_batch',
    {
      description: 'A batch: counts per status. With results: true, or any of status / after / limit, also a page of its jobs in id order and `next` (pass it as `after` for the next page).',
      inputSchema: { id: Id, results: z.boolean().optional(), status: z.enum(JOB_STATUSES).optional(), after: z.string().optional(), limit: z.int().min(1).max(500).optional() },
    },
    async ({ id, results, status, after, limit }) => {
      const q = new URLSearchParams();
      if (results || status || after || limit) q.set('results', '1');
      for (const [k, v] of Object.entries({ status, after, limit })) if (v !== undefined) q.set(k, String(v));
      const r = await api('GET', `/v1/batches/${encodeURIComponent(id)}${q.size ? `?${q}` : ''}`);
      return r.status >= 400 ? text({ http_status: r.status, ...r.body }, true) : text(r.body.jobs ? { ...r.body, jobs: r.body.jobs.map(cutHtml) } : r.body);
    },
  );

  server.registerTool(
    'cancel',
    { description: 'Cancel a queued job, or a batch (what is still queued; running jobs finish). One id: a job or a batch.', inputSchema: { id: Id } },
    async ({ id }) => {
      const path = encodeURIComponent(id);
      const job = await api('DELETE', `/v1/jobs/${path}`);
      const r = job.status === 404 ? await api('DELETE', `/v1/batches/${path}`) : job;
      return text(r.status >= 400 ? { http_status: r.status, ...r.body } : r.body, r.status >= 400);
    },
  );

  server.registerTool('fleet', { description: 'Workers, their labels and exits, benched exits, queue depth per lane.' }, async () => {
    const r = await api('GET', '/v1/fleet');
    return text(r.body, r.status >= 400);
  });

  server.registerTool('get_host_rule', { description: 'The pacing rule of a site (gap floor, max parallel jobs per exit IP); `custom: false` = the defaults.', inputSchema: { site: Id } }, async ({ site }) => {
    const r = await api('GET', `/v1/hosts/${encodeURIComponent(site)}`);
    return text(r.body, r.status >= 400);
  });

  server.registerTool(
    'set_host_rule',
    { description: 'Set the pacing rule of a site. Omitted fields take their defaults.', inputSchema: { site: Id, ...HostRule.shape } },
    async ({ site, ...rule }) => {
      const r = await api('PUT', `/v1/hosts/${encodeURIComponent(site)}`, rule);
      return text(r.body, r.status >= 400);
    },
  );

  return server;
}
