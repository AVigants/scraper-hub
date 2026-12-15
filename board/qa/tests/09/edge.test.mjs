// Edge cases of POST /mcp: notifications, bad bodies, unknown tools, bind addresses, concurrency, client hang-up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, hspec, mcp as mcpOf, mcpRaw, sleep, startSite, stack, uniq, mkKey, startHub } from './harness.mjs';

test.after(cleanup);

test('notification -> 202; bad JSON / bad JSON-RPC / unknown method / unknown tool never crash the hub (no 5xx), hub still serves', { timeout: 30_000 }, async (t) => {
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${s.key}` };
  const post = (body) => fetch(s.url + '/mcp', { method: 'POST', headers: H, body, signal: AbortSignal.timeout(5000) });
  const n = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(n.status, 202);
  for (const body of ['{not json', '[]', '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"1.0","id":1,"method":"x"}', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'nope/nothing' })]) {
    const r = await post(body);
    assert.ok(r.status < 500, `${body} -> ${r.status}`);
    await r.text();
  }
  const unk = await s.mcp.raw('tools/call', { name: 'does_not_exist', arguments: {} });
  assert.ok(unk.msg?.error || unk.msg?.result?.isError, unk.text.slice(0, 200));
  const noargs = await s.mcp.raw('tools/call', { name: 'get_job' });
  assert.ok(noargs.msg?.error || noargs.msg?.result?.isError, 'missing arguments refused');
  const noacc = await fetch(s.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), signal: AbortSignal.timeout(5000) });
  assert.ok(noacc.status < 500, 'no Accept header -> ' + noacc.status);
  await noacc.text();
  assert.equal((await s.mcp.tools()).length, 8, 'hub still serves');
});

test('hub bound to 0.0.0.0 and to ::, reached over 127.0.0.1: tools still call the hub back', { timeout: 30_000 }, async (t) => {
  for (const bind of ['0.0.0.0', '::']) {
    const hub = await startHub({ env: { BIND: bind } });
    t.after(() => hub.stop());
    const key = mkKey(hub, 'client', 'qa');
    const port = hub.url.match(/:(\d+)$/)[1];
    const m = mcpOf(`http://127.0.0.1:${port}`, key);
    const f = await m.call('fleet');
    assert.equal(f.isError, false, `BIND=${bind}: ${f.text}`);
    assert.ok('workers' in f.json, `BIND=${bind}`);
  }
});

test('20 concurrent scrapes over MCP on 4 slots all come back done; a client hang-up mid-scrape leaves the hub healthy', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ slots: 4 });
  t.after(() => s.stop());
  const all = await Promise.all(Array.from({ length: 20 }, () => s.mcp.call('scrape', hspec(uniq(site.url + '/slow?ms=300')))));
  s.alive();
  assert.ok(all.every((r) => r.json?.status === 'done'), JSON.stringify(all.filter((r) => r.json?.status !== 'done').slice(0, 2)).slice(0, 300));
  // hang up while the scrape is held
  const ac = new AbortController();
  const p = fetch(s.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${s.key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scrape', arguments: hspec(uniq(site.url + '/slow?ms=3000')) } }), signal: ac.signal }).catch(() => 'aborted');
  await sleep(500);
  ac.abort();
  await p;
  await sleep(300);
  s.alive();
  const f = await s.mcp.call('fleet');
  assert.equal(f.isError, false);
  // the abandoned job still finishes on its own (no stuck running job)
  const end = Date.now() + 10_000;
  for (;;) {
    s.alive();
    const q = (await s.rest.get('/v1/fleet')).json;
    if (q.workers.every((w) => w.in_flight === 0)) break;
    assert.ok(Date.now() < end, 'in_flight never drained');
    await sleep(100);
  }
});
