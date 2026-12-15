// AC-09.1 (tools/list, auth), AC-09.2 (scrape), AC-09.5 (html cut), AC-09.8 (version), tenancy. Real hub + worker over HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bspec, cleanup, hspec, mkKey, startSite, stack, uniq, mcpRaw, mcp as mcpOf, rest } from './harness.mjs';

test.after(cleanup);

const TOOLS = ['cancel', 'fleet', 'get_batch', 'get_host_rule', 'get_job', 'scrape', 'set_host_rule', 'submit_batch'];

test('AC-09.1 initialize + tools/list: 8 tools, schemas carry contract defaults and limits; no key / worker key / unknown key -> 401', { timeout: 30_000 }, async (t) => {
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const init = await s.mcp.init();
  assert.equal(init.status, 200);
  assert.equal(init.msg.result.serverInfo.name, 'scraperhub');
  const tools = await s.mcp.tools();
  assert.deepEqual(tools.map((x) => x.name).sort(), TOOLS);
  for (const x of tools) assert.equal(x.inputSchema.type, 'object', x.name);
  const scrape = tools.find((x) => x.name === 'scrape').inputSchema;
  const P = scrape.properties;
  assert.deepEqual(scrape.required, ['url']);
  assert.equal(P.url.maxLength, 8192);
  assert.equal(P.engine.default, 'browser');
  assert.equal(P.max_age_s.default, 86400);
  assert.equal(P.priority.default, 'bulk');
  assert.equal(P.script_timeout_ms.default, 15000);
  assert.equal(P.script_timeout_ms.maximum, 120000);
  assert.equal(P.script_timeout_ms.minimum, 100);
  assert.equal(P.proxy.default, 'any');
  assert.deepEqual(P.accept_status.default, ['2xx']);
  assert.equal(P.retry.properties.count.maximum, 5);
  assert.equal(P.retry.properties.count.default, 2);
  assert.equal(P.wait.properties.timeout_ms.default, 30000);
  assert.equal(P.wait.properties.timeout_ms.maximum, 120000);
  assert.deepEqual(P.pacing.properties.gap_ms.default ?? P.pacing.default?.gap_ms, [1000, 3000]);
  assert.equal(P.requires.maxItems, 20);
  assert.equal(P.client_ref.maxLength, 200);
  assert.equal(scrape.additionalProperties, false, 'strict spec');
  const batch = tools.find((x) => x.name === 'submit_batch').inputSchema.properties.jobs;
  assert.equal(batch.maxItems, 1000);
  assert.equal(batch.minItems, 1);
  const gb = tools.find((x) => x.name === 'get_batch').inputSchema.properties;
  assert.equal(gb.limit.maximum, 500);
  assert.equal(gb.limit.minimum, 1);
  assert.deepEqual(gb.status.enum, ['queued', 'running', 'done', 'failed', 'cancelled']);
  assert.equal(tools.find((x) => x.name === 'get_job').inputSchema.properties.wait.maximum, 90);
  const hr = tools.find((x) => x.name === 'set_host_rule').inputSchema.properties;
  assert.ok(hr.site && hr.gap_floor_ms && hr.max_parallel, JSON.stringify(Object.keys(hr)));

  // auth
  const workerKey = mkKey(s.hub, 'worker', 'ww');
  for (const [label, key] of [['no key', undefined], ['worker key', workerKey], ['unknown key', 'shk_nope'], ['garbage', 'x']]) {
    const r = await mcpRaw(s.url, key, 'tools/list', {});
    assert.equal(r.status, 401, `${label}: ${r.status} ${r.text.slice(0, 200)}`);
  }
  const r = await mcpRaw(s.url, undefined, 'tools/call', { name: 'scrape', arguments: hspec('http://127.0.0.2:1/') });
  assert.equal(r.status, 401);
  // GET / DELETE are not part of the stateless transport
  for (const m of ['GET', 'DELETE']) {
    const x = await fetch(s.url + '/mcp', { method: m, headers: { authorization: `Bearer ${s.key}`, accept: 'text/event-stream' }, signal: AbortSignal.timeout(5000) });
    assert.equal(x.status, 405, m);
  }
});

test('AC-09.2 scrape: script -> done + data in 10 s; throwing script -> isError + script_error; http fail -> isError; invalid spec -> tool error; no protocol errors', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack();
  t.after(() => s.stop());
  // warm-up so Chromium's first launch is not in the timed part
  const warm = await s.mcp.call('scrape', bspec(uniq(site.url + '/js'), { script: '1+1' }));
  s.alive();
  assert.equal(warm.json?.status, 'done', warm.text);
  const t0 = Date.now();
  const ok = await s.mcp.call('scrape', bspec(uniq(site.url + '/js'), { script: 'document.getElementById("a").textContent' }));
  assert.ok(Date.now() - t0 < 10_000, 'took ' + (Date.now() - t0));
  assert.equal(ok.isError, false, ok.text);
  assert.equal(ok.json.status, 'done');
  assert.equal(ok.json.result.outcome, 'ok');
  assert.equal(ok.json.result.data, 'JS-42');
  assert.ok(Array.isArray(ok.json.attempts) && ok.json.attempts.length === 1, 'attempts in the job');

  const bad = await s.mcp.call('scrape', bspec(uniq(site.url + '/js'), { script: '(() => { throw new Error("boom-qa") })()' }));
  assert.equal(bad.protocolError, undefined, 'a failed job is not a protocol error');
  assert.equal(bad.isError, true);
  assert.equal(bad.json.status, 'failed');
  assert.equal(bad.json.result.outcome, 'script_error');
  assert.match(JSON.stringify(bad.json), /boom-qa/);

  const nf = await s.mcp.call('scrape', hspec(uniq(site.url + '/nope')));
  assert.equal(nf.isError, true);
  assert.equal(nf.json.status, 'failed');
  assert.equal(nf.json.result.outcome, 'http_4xx');

  // HTTP engine, plain success
  const h = await s.mcp.call('scrape', hspec(uniq(site.url + '/ok')));
  assert.equal(h.isError, false);
  assert.match(h.json.result.html, /QA09-OK/);

  // invalid spec: schema validation by the SDK -> error result or JSON-RPC error, never a crash
  const inv = await s.mcp.raw('tools/call', { name: 'scrape', arguments: { url: 'x', engine: 'carrier-pigeon' } });
  assert.ok(inv.status === 200 && (inv.msg.error || inv.msg.result?.isError), inv.text.slice(0, 300));
  const unk = await s.mcp.raw('tools/call', { name: 'scrape', arguments: { url: site.url + '/ok', bogus: 1 } });
  assert.ok(unk.msg.error || unk.msg.result?.isError, 'strict: unknown field rejected ' + unk.text.slice(0, 200));
  // a private URL is refused by the hub's SSRF check, as a tool result
  const ssrf = await s.mcp.call('scrape', hspec('http://169.254.169.254/latest'));
  assert.equal(ssrf.isError, true, ssrf.text);
});

test('AC-09.5 1 MB page: MCP cuts html at MCP_MAX_HTML_BYTES (default 200000) with html_truncated; REST gives it all; env knob; multibyte cut is valid', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ worker: true, hubEnv: {} });
  t.after(() => s.stop());
  const url = uniq(site.url + '/big?bytes=1048576');
  const m = await s.mcp.call('scrape', hspec(url, { return: ['html'] }));
  assert.equal(m.isError, false, m.text?.slice(0, 200));
  assert.equal(Buffer.byteLength(m.json.result.html), 200000);
  assert.equal(m.json.result.html_truncated, true);
  // same job over REST: uncut (cache hit, same identity)
  const sub = await s.rest.post('/v1/jobs?wait=30', hspec(url, { return: ['html'] }));
  assert.equal(sub.status, 200, sub.text.slice(0, 200));
  assert.equal(Buffer.byteLength(sub.json.result.html), 1048576);
  assert.equal(sub.json.result.html_truncated, undefined);
  // small page: no flag
  const small = await s.mcp.call('scrape', hspec(uniq(site.url + '/ok')));
  assert.equal(small.json.result.html_truncated, undefined);
  // exactly at the limit: not cut
  const eq = await s.mcp.call('scrape', hspec(uniq(site.url + '/big?bytes=200000')));
  assert.equal(Buffer.byteLength(eq.json.result.html), 200000);
  assert.equal(eq.json.result.html_truncated, undefined, 'exactly the limit is not a cut');
  // get_job carries the same cut; REST get does not
  const id = m.json.id;
  const gj = await s.mcp.call('get_job', { id });
  assert.equal(Buffer.byteLength(gj.json.result.html), 200000);
  assert.equal(gj.json.result.html_truncated, true);
  const rg = await s.rest.get('/v1/jobs/' + id);
  assert.equal(Buffer.byteLength(rg.json.result.html), 1048576);
  // multibyte: cut at a byte limit must leave valid UTF-8 (no replacement char at the end)
  const u = await s.mcp.call('scrape', hspec(uniq(site.url + '/utf?n=150000')));
  assert.equal(u.json.result.html_truncated, true);
  assert.ok(Buffer.byteLength(u.json.result.html) <= 200000);
  assert.ok(!u.json.result.html.includes('�'), 'replacement char in the cut html');
});

test('MCP_MAX_HTML_BYTES env is honoured', { timeout: 30_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ hubEnv: { MCP_MAX_HTML_BYTES: '1000' } });
  t.after(() => s.stop());
  const m = await s.mcp.call('scrape', hspec(uniq(site.url + '/big?bytes=5000')));
  assert.equal(Buffer.byteLength(m.json.result.html), 1000);
  assert.equal(m.json.result.html_truncated, true);
});

test('AC-09.8 /v1/health version === OpenAPI info.version', { timeout: 30_000 }, async (t) => {
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const h = await rest(s.url).get('/v1/health');
  const d = await rest(s.url).get('/docs-json');
  assert.equal(h.status, 200);
  assert.ok(h.json.version && typeof h.json.version === 'string');
  assert.equal(d.json.info.version, h.json.version);
  assert.match(h.json.version, /^\d+\.\d+\.\d+/);
  // and the MCP server announces it too
  const init = await s.mcp.init();
  assert.equal(init.msg.result.serverInfo.version, h.json.version);
});

test('tenancy: a client key reaches only its own jobs / batches over MCP; revoked key -> 401', { timeout: 40_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const keyB = mkKey(s.hub, 'client', 'other');
  const B = mcpOf(s.url, keyB);
  const sub = await s.mcp.call('submit_batch', { jobs: [hspec(uniq(site.url + '/ok'))] });
  assert.equal(sub.isError, false, sub.text);
  const jobId = sub.json.tickets[0].id;
  const batchId = sub.json.batch_id;
  assert.equal((await s.mcp.call('get_job', { id: jobId })).isError, false);
  const gj = await B.call('get_job', { id: jobId });
  assert.equal(gj.isError, true);
  assert.equal(gj.json.http_status, 404);
  const gb = await B.call('get_batch', { id: batchId });
  assert.equal(gb.isError, true);
  assert.equal(gb.json.http_status, 404);
  const cj = await B.call('cancel', { id: jobId });
  assert.equal(cj.isError, true, 'B cannot cancel A\'s job: ' + cj.text);
  assert.equal((await s.mcp.call('get_job', { id: jobId })).json.status, 'queued', 'still queued');
  // revoke -> 401
  const { spawnSync } = await import('node:child_process');
  const { ROOT } = await import('./harness.mjs');
  const r = spawnSync('node', [`${ROOT}/dist/src/hub/key-cli.js`, 'revoke', 'other'], { env: { ...process.env, DATA_DIR: s.hub.dataDir }, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await mcpRaw(s.url, keyB, 'tools/list', {})).status, 401);
});
