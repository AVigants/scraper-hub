// AC-09.4 stdio: an MCP SDK client spawns `npm run mcp` (and the raw node entry). Real hub + worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, STDIO, cleanup, envFor, hspec, sleep, startSite, stack, uniq, startHub, mkKey } from './harness.mjs';

test.after(cleanup);

const sdk = (p) => import(pathToFileURL(join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/esm', p)).href);
const TOOLS = ['cancel', 'fleet', 'get_batch', 'get_host_rule', 'get_job', 'scrape', 'set_host_rule', 'submit_batch'];
const text = (r) => JSON.parse(r.content[0].text);

async function connect(command, args, env, cwd) {
  const { Client } = await sdk('client/index.js');
  const { StdioClientTransport } = await sdk('client/stdio.js');
  const transport = new StdioClientTransport({ command, args, env, cwd, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (d) => (err += d));
  const client = new Client({ name: 'qa09', version: '1' });
  const t0 = Date.now();
  await Promise.race([client.connect(transport), sleep(10_000).then(() => { throw new Error('stdio did not connect in 10 s: ' + err); })]);
  return { client, transport, err: () => err, t0, pid: transport.pid };
}

for (const [label, command, args, cwd] of [
  ['node dist/src/mcp/stdio.js', process.execPath, [STDIO], undefined],
  ['npm run -s mcp', 'npm', ['run', '-s', 'mcp'], ROOT],
  ['npm run mcp (npm banner on stdout)', 'npm', ['run', 'mcp'], ROOT],
]) {
  test(`AC-09.4 ${label}: 8 tools within 10 s, scrape done within 10 s`, { timeout: 40_000 }, async (t) => {
    const site = await startSite();
    const s = await stack({ slots: 2 });
    t.after(() => s.stop());
    const env = envFor({ HUB_URL: s.url, CLIENT_KEY: s.key });
    const c = await connect(command, args, { ...env, PATH: process.env.PATH, HOME: process.env.HOME }, cwd);
    t.after(() => c.client.close());
    const t0 = Date.now();
    const { tools } = await c.client.listTools();
    assert.ok(Date.now() - c.t0 < 10_000, 'tools took ' + (Date.now() - c.t0));
    assert.deepEqual(tools.map((x) => x.name).sort(), TOOLS);
    const r = await c.client.callTool({ name: 'scrape', arguments: hspec(uniq(site.url + '/ok')) });
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(r.isError ?? false, false, JSON.stringify(r));
    assert.equal(text(r).status, 'done');
    assert.match(text(r).result.html, /QA09-OK/);
    // a failed job is a tool result with isError, the same as over HTTP
    const f = await c.client.callTool({ name: 'scrape', arguments: hspec(uniq(site.url + '/nope')) });
    assert.equal(f.isError, true);
    assert.equal(text(f).result.outcome, 'http_4xx');
    // nothing but JSON-RPC on stdout: the SDK client would have thrown on a stray line; stderr carries the log
    assert.match(c.err(), /stdio ready/);
  });
}

test('AC-09.4 stdio with the hub down: clear error within 5 s, process stays up; comes back when the hub does', { timeout: 40_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ slots: 2 });
  const env = envFor({ HUB_URL: s.url, CLIENT_KEY: s.key });
  const c = await connect(process.execPath, [STDIO], { ...env, PATH: process.env.PATH }, undefined);
  t.after(() => c.client.close());
  assert.equal(text(await c.client.callTool({ name: 'scrape', arguments: hspec(uniq(site.url + '/ok')) })).status, 'done');
  await s.stop(); // hub (and worker) gone
  for (const [name, args] of [
    ['scrape', hspec(uniq(site.url + '/ok'))],
    ['get_job', { id: 'x' }],
    ['get_batch', { id: 'x' }],
    ['cancel', { id: 'x' }],
    ['fleet', {}],
    ['get_host_rule', { site: 'a.com' }],
    ['submit_batch', { jobs: [hspec(uniq(site.url + '/ok'))] }],
  ]) {
    const t0 = Date.now();
    const r = await c.client.callTool({ name, arguments: args });
    assert.ok(Date.now() - t0 < 5000, `${name} took ${Date.now() - t0} ms`);
    assert.equal(r.isError, true, name);
    assert.match(r.content[0].text, /hub|unreachable|cannot reach|ECONNREFUSED|fetch failed/i, name + ': ' + r.content[0].text);
  }
  // process still up
  process.kill(c.pid, 0);
  assert.ok((await c.client.listTools()).tools.length === 8);
});

test('stdio: no CLIENT_KEY -> exits non-zero with a message on stderr, stdout empty; wrong key -> tool errors (401), stays up', { timeout: 30_000 }, async (t) => {
  const child = spawn(process.execPath, [STDIO], { env: envFor({ HUB_URL: 'http://127.0.0.1:1' }), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((res) => { const tm = setTimeout(() => { child.kill('SIGKILL'); res('timeout'); }, 8000); child.once('exit', (c) => (clearTimeout(tm), res(c))); });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /CLIENT_KEY/);
  const hub = await startHub();
  t.after(() => hub.stop());
  const c = await connect(process.execPath, [STDIO], { ...envFor({ HUB_URL: hub.url, CLIENT_KEY: 'shk_wrong' }), PATH: process.env.PATH }, undefined);
  t.after(() => c.client.close());
  const r = await c.client.callTool({ name: 'fleet', arguments: {} });
  assert.equal(r.isError, true);
  assert.equal(text(r).http_status ?? text(r).statusCode, 401, r.content[0].text);
  // a worker key is refused the same way
  const wk = mkKey(hub, 'worker', 'ww');
  const c2 = await connect(process.execPath, [STDIO], { ...envFor({ HUB_URL: hub.url, CLIENT_KEY: wk }), PATH: process.env.PATH }, undefined);
  t.after(() => c2.client.close());
  const r2 = await c2.client.callTool({ name: 'fleet', arguments: {} });
  assert.equal(r2.isError, true);
  assert.ok([401, 403].includes(text(r2).http_status ?? text(r2).statusCode), r2.content[0].text);
});

test('stdio stdout carries only JSON-RPC lines (raw read: the SDK client would skip noise); logs go to stderr', { timeout: 30_000 }, async (t) => {
  const child = spawn(process.execPath, [STDIO], { env: envFor({ HUB_URL: 'http://127.0.0.1:1', CLIENT_KEY: 'shk_x' }), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '', err = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'qa', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'fleet', arguments: {} } });
  send({ id: 3, method: 'tools/call', params: { name: 'scrape', arguments: { url: 'http://127.0.0.2:1/' } } });
  const end = Date.now() + 8000;
  while (Date.now() < end && out.split('\n').filter(Boolean).length < 3) await sleep(50);
  const lines = out.split('\n').filter(Boolean);
  assert.equal(lines.length, 3, 'three replies: ' + out.slice(0, 300));
  for (const l of lines) assert.equal(JSON.parse(l).jsonrpc, '2.0', 'not JSON-RPC: ' + l.slice(0, 100));
  assert.match(err, /stdio ready/);
  assert.equal(child.exitCode, null, 'still up');
});
