import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { JobSpec } from '../src/contract/index.js';
import { type Ctx, setup, sleep } from './helpers/api.js';
import { key, rmDir, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { call, checkDefaults, mcpHttp, mcpStdio, ROOT } from './helpers/mcp.js';
import { closedPort, MARKER, startSite, type Site } from './fixtures/site.js';
import { join } from 'node:path';

const TOOLS = ['scrape', 'submit_batch', 'get_job', 'get_batch', 'cancel', 'fleet', 'get_host_rule', 'set_host_rule'];
const FAST = { retry: { count: 0 }, pacing: { gap_ms: [0, 0] } };

const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const clients: Client[] = [];
const closers: (() => Promise<void>)[] = [];
let n = 0;
const uniq = (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`;

after(async () => {
  await Promise.allSettled(clients.map((c) => c.close()));
  await Promise.all(workers.map((w) => w.kill('SIGTERM')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

const site = async (): Promise<Site> => {
  const s = await startSite();
  closers.push(s.close);
  return s;
};
// A hub (+ an http-only worker unless `worker: false`) and an MCP client of it.
async function stack({ worker = true, slots = 8, hubEnv = {} as Record<string, string> } = {}) {
  const dir = tempDir();
  dirs.push(dir);
  const c = await setup(dir, { SSRF_ALLOW_HOSTS: '127.0.0.1', ...hubEnv });
  hubs.push(c.hub);
  if (worker) workers.push(await startWorker(c.hub.url, c.workerKey, { WORKER_NAME: 'w1', SSRF_ALLOW_HOSTS: '127.0.0.1', SLOTS: String(slots), CHROME_PATH: '/nonexistent' }));
  const mcp = await mcpHttp(c.hub.url, c.clientKey);
  clients.push(mcp);
  return { c, mcp };
}

test('AC-09.1 initialize + tools/list: 8 tools, schemas with the contract defaults and limits; no key or a worker key → 401', { timeout: 60_000 }, async () => {
  const { c, mcp } = await stack({ worker: false });
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOLS].sort());
  const scrape = tools.find((t) => t.name === 'scrape')!.inputSchema as any;
  assert.deepEqual(scrape.required, ['url']);
  assert.deepEqual(scrape.properties.pacing.properties.gap_ms.default, [1000, 3000]);
  assert.equal(scrape.properties.wait.properties.timeout_ms.maximum, 120_000);
  assert.equal(scrape.properties.wait.properties.timeout_ms.default, 30_000);
  assert.equal(scrape.properties.retry.properties.count.maximum, 5);
  assert.equal(scrape.properties.url.maxLength, 8192);
  const batch = tools.find((t) => t.name === 'submit_batch')!.inputSchema as any;
  assert.equal(batch.properties.jobs.maxItems, 1000);
  assert.equal(batch.properties.jobs.minItems, 1);
  assert.equal((tools.find((t) => t.name === 'get_batch')!.inputSchema as any).properties.limit.maximum, 500);
  assert.equal((tools.find((t) => t.name === 'set_host_rule')!.inputSchema as any).properties.max_parallel.maximum, 64);

  const raw = (k?: string) =>
    fetch(c.hub.url + '/mcp', { method: 'POST', headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await raw()).status, 401);
  assert.equal((await raw(c.workerKey)).status, 401);
  assert.equal((await raw('shk_nope')).status, 401);
  assert.equal((await raw(c.clientKey)).status, 200);
  assert.equal((await fetch(c.hub.url + '/mcp', { headers: { authorization: `Bearer ${c.clientKey}` } })).status, 405);
});

test('AC-09.7 one source: every top-level default in tools/list is the contract\'s own', { timeout: 60_000 }, async () => {
  const { mcp } = await stack({ worker: false });
  const scrape = (await mcp.listTools()).tools.find((t) => t.name === 'scrape')!.inputSchema as any;
  const parsed = JobSpec.parse({ url: 'http://x', engine: 'http' }) as Record<string, any>;
  assert.ok(checkDefaults(scrape, parsed) >= 15);
});

test('AC-09.2 scrape: done job with its result; a failed job is a tool result with isError and the job JSON, not a protocol error', { timeout: 60_000 }, async () => {
  const s = await site();
  const { mcp } = await stack();
  await call(mcp, 'scrape', { ...FAST, engine: 'http', url: s.url + uniq('/static') }); // warm-up
  const t0 = Date.now();
  const ok = await call(mcp, 'scrape', { ...FAST, engine: 'http', url: s.url + uniq('/static') });
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(ok.isError, false);
  assert.equal(ok.json.status, 'done');
  assert.equal(ok.json.result.outcome, 'ok');
  assert.ok(ok.json.result.html.includes(MARKER));
  assert.ok(Array.isArray(ok.json.attempts) && ok.json.attempts.length === 1);

  const bad = await call(mcp, 'scrape', { ...FAST, engine: 'http', url: s.url + uniq('/nope') });
  assert.equal(bad.isError, true);
  assert.equal(bad.json.status, 'failed');
  assert.equal(bad.json.result.outcome, 'http_4xx');
  assert.equal(bad.json.error.class, 'http_4xx');

  // an invalid spec is a tool error too (the hub says why)
  const invalid = await call(mcp, 'scrape', { ...FAST, engine: 'http', url: 'ftp://x/y' });
  assert.equal(invalid.isError, true);
});

test('AC-09.3 submit_batch: 50 specs, 2 invalid → tickets + rejected; get_batch pages through all 48 done within 30 s', { timeout: 60_000 }, async () => {
  const s = await site();
  const { mcp } = await stack();
  const jobs: unknown[] = Array.from({ length: 50 }, (_, i) => ({ ...FAST, engine: 'http', url: s.url + uniq('/static'), client_ref: `r${i}` }));
  jobs[7] = { url: 'not a url' };
  jobs[31] = { ...FAST, engine: 'http', url: s.url + '/static', bogus: true };
  const sub = await call(mcp, 'submit_batch', { jobs });
  assert.equal(sub.isError, false, JSON.stringify(sub.json));
  assert.equal(sub.json.tickets.length, 48);
  assert.deepEqual(sub.json.rejected.map((r: { index: number }) => r.index), [7, 31]);
  const id = sub.json.batch_id;

  const end = Date.now() + 30_000;
  let head: any;
  for (;;) {
    head = (await call(mcp, 'get_batch', { id })).json;
    if (head.counts.done === 48) break;
    assert.ok(Date.now() < end, `not done in 30 s: ${JSON.stringify(head.counts)}`);
    await sleep(100);
  }
  assert.equal(head.total, 48);
  assert.equal(head.jobs, undefined, 'counts only unless results are asked for');

  const seen: string[] = [];
  let after: string | undefined;
  for (let pages = 0; pages < 10; pages++) {
    const p = (await call(mcp, 'get_batch', { id, status: 'done', limit: 20, ...(after ? { after } : {}) })).json;
    assert.ok(p.jobs.length <= 20);
    assert.ok(p.jobs.every((j: any) => j.status === 'done' && j.result.outcome === 'ok'));
    seen.push(...p.jobs.map((j: { id: string }) => j.id));
    if (!p.next) break;
    after = p.next;
  }
  assert.equal(new Set(seen).size, 48);
});

test('AC-09.3 cancel: a batch cancels what is still queued; a job cancels by id; running or unknown ids are tool errors', { timeout: 60_000 }, async () => {
  const s = await site();
  const { mcp } = await stack({ worker: false }); // nothing runs: everything stays queued
  const sub = (await call(mcp, 'submit_batch', { jobs: Array.from({ length: 5 }, () => ({ ...FAST, engine: 'http', url: s.url + uniq('/static') })) })).json;
  const r = await call(mcp, 'cancel', { id: sub.batch_id });
  assert.equal(r.isError, false);
  assert.equal(r.json.cancelled, 5);
  assert.equal((await call(mcp, 'get_batch', { id: sub.batch_id })).json.counts.cancelled, 5);

  const one = (await call(mcp, 'submit_batch', { jobs: [{ ...FAST, engine: 'http', url: s.url + uniq('/static') }] })).json.tickets[0].id;
  assert.deepEqual((await call(mcp, 'cancel', { id: one })).json, { id: one, status: 'cancelled' });
  const again = await call(mcp, 'cancel', { id: one });
  assert.equal(again.isError, true);
  assert.equal(again.json.http_status, 409);
  const unknown = await call(mcp, 'cancel', { id: '01JH8YV3ZK0Q4C6W2R7TD9NPXA' });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.json.http_status, 404);
});

test('AC-09.3 past the priority cap → isError with priority_full (scrape and submit_batch)', { timeout: 60_000 }, async () => {
  const s = await site();
  const dir = tempDir();
  dirs.push(dir);
  const c = await setup(dir, { SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(c.hub);
  const capped = key(dir, 'client', 'capped', '--priority-cap', '1').key!;
  const mcp = await mcpHttp(c.hub.url, capped);
  clients.push(mcp);
  const spec = () => ({ ...FAST, engine: 'http', priority: 'priority', url: s.url + uniq('/static') });
  assert.equal((await call(mcp, 'submit_batch', { jobs: [spec()] })).isError, false); // fills the cap; no worker, so it stays queued
  const full = await call(mcp, 'scrape', spec());
  assert.equal(full.isError, true);
  assert.equal(full.json.error, 'priority_full');
  const batch = await call(mcp, 'submit_batch', { jobs: [spec(), { ...FAST, engine: 'http', url: s.url + uniq('/static') }] });
  assert.equal(batch.isError, true);
  assert.equal(batch.json.rejected[0].error, 'priority_full');
  assert.equal(batch.json.tickets.length, 1, 'the bulk job in the same batch is still accepted');
});

test('AC-09.5 a 1 MB page with return html: MCP cuts html at 200000 bytes with html_truncated; the HTTP API gives the whole page', { timeout: 60_000 }, async () => {
  const s = await site();
  const { c, mcp } = await stack();
  const url = s.url + '/big?bytes=1048576';
  const m = await call(mcp, 'scrape', { ...FAST, engine: 'http', url, return: ['html'] });
  assert.equal(m.isError, false);
  assert.equal(Buffer.byteLength(m.json.result.html), 200_000);
  assert.equal(m.json.result.html_truncated, true);
  const full = await (await c.get(m.json.id)).json();
  assert.equal(Buffer.byteLength(full.result.html), 1_048_576);
  assert.equal(full.result.html_truncated, undefined);
  // get_job and a small page go through the same cut and are not marked
  assert.equal(Buffer.byteLength((await call(mcp, 'get_job', { id: m.json.id })).json.result.html), 200_000);
  const small = await call(mcp, 'scrape', { ...FAST, engine: 'http', url: s.url + uniq('/static') });
  assert.equal(small.json.result.html_truncated, undefined);
});

test('get_job with wait, fleet, host rules', { timeout: 60_000 }, async () => {
  const s = await site();
  const { mcp } = await stack({ worker: false });
  const id = (await call(mcp, 'submit_batch', { jobs: [{ ...FAST, engine: 'http', url: s.url + uniq('/static') }] })).json.tickets[0].id;
  const t0 = Date.now();
  const j = await call(mcp, 'get_job', { id, wait: 1 });
  assert.ok(Date.now() - t0 >= 900 && Date.now() - t0 < 5000);
  assert.equal(j.isError, false, 'a job still queued after the wait is not an error');
  assert.equal(j.json.status, 'queued');
  assert.equal((await call(mcp, 'get_job', { id: 'zzz' })).isError, true);

  const f = await call(mcp, 'fleet');
  assert.deepEqual(Object.keys(f.json).sort(), ['queues', 'workers']);
  assert.equal(f.json.queues.bulk, 1);

  assert.equal((await call(mcp, 'get_host_rule', { site: 'a.example' })).json.custom, false);
  const set = await call(mcp, 'set_host_rule', { site: 'a.example', gap_floor_ms: 5000, max_parallel: 2 });
  assert.deepEqual(set.json, { site: 'a.example', gap_floor_ms: 5000, max_parallel: 2, note: null, custom: true });
  assert.equal((await call(mcp, 'get_host_rule', { site: 'a.example' })).json.gap_floor_ms, 5000);
  assert.equal((await call(mcp, 'set_host_rule', { site: 'a.example', max_parallel: 0 })).isError, true);
});

test('AC-09.4 stdio: `npm run mcp` lists the 8 tools within 10 s of spawn and scrapes; the hub is a separate process', { timeout: 60_000 }, async () => {
  const s = await site();
  const { c } = await stack();
  const t0 = Date.now();
  const { client, transport, stderr } = await mcpStdio(c.hub.url, c.clientKey);
  clients.push(client);
  assert.equal((await client.listTools()).tools.length, 8);
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms to tools/list`);
  const t1 = Date.now();
  const r = await call(client, 'scrape', { ...FAST, engine: 'http', url: s.url + uniq('/static') });
  assert.equal(r.json.status, 'done');
  assert.ok(Date.now() - t1 < 10_000);
  assert.match(stderr(), /stdio ready/);
  assert.ok(transport.pid);
});

test('AC-09.4 stdio with the hub down: every tool call is a clear error within 5 s, the process stays up, stdout carries only JSON-RPC', { timeout: 60_000 }, async () => {
  const port = await closedPort();
  const child = spawn('node', [join(ROOT, 'dist/src/mcp/stdio.js')], { env: { ...process.env, HUB_URL: `http://127.0.0.1:${port}`, CLIENT_KEY: 'shk_x' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<string>((r) => child.once('exit', (code, sig) => r(`exit ${code} ${sig}`)));
  try {
    const send = (m: object) => child.stdin.write(JSON.stringify(m) + '\n');
    const replies = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l)); // a line that is not JSON throws: stdout must stay clean
    const until = async (pred: () => boolean, ms: number, what: string) => {
      for (const end = Date.now() + ms; !pred(); await sleep(20)) assert.ok(Date.now() < end, `${what} within ${ms} ms; stderr: ${err}`);
    };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    await until(() => replies().some((r) => r.id === 1), 10_000, 'initialize answered');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const t0 = Date.now();
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fleet', arguments: {} } });
    await until(() => replies().some((r) => r.id === 2), 5_000, 'tool call answered');
    assert.ok(Date.now() - t0 < 5_000);
    const reply = replies().find((r) => r.id === 2);
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /hub_unreachable.*cannot reach the hub at http:\/\/127\.0\.0\.1:\d+/);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    await until(() => replies().some((r) => r.id === 3), 5_000, 'still serving after the failed call');
    assert.ok(replies().every((r) => r.jsonrpc === '2.0'));
    assert.equal(child.exitCode, null, 'the stdio process stays up');
  } finally {
    child.kill('SIGTERM');
    assert.match(await exited, /exit/);
  }
});

test('AC-09.4 stdio without CLIENT_KEY exits at once with a message on stderr', { timeout: 20_000 }, async () => {
  const env = { ...process.env };
  delete env.CLIENT_KEY;
  const child = spawn('node', [join(ROOT, 'dist/src/mcp/stdio.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /CLIENT_KEY/);
});
