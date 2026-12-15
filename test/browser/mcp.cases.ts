// Imported by browser.chromium.ts (one process for every Chromium case). Slice 09: MCP `scrape` with a script, through a real browser worker.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { makeStack } from '../helpers/stack.js';
import { call, mcpHttp } from '../helpers/mcp.js';
import { MARKER } from '../fixtures/site.js';

const t = makeStack();
let mcp: Client | undefined;
after(async () => {
  await mcp?.close();
  await t.cleanup();
});

test('AC-09.2 MCP scrape with a script: done with result.data within 10 s; a throwing script is isError with outcome script_error', { timeout: 60_000 }, async () => {
  const s = await t.site();
  const c = await t.stack();
  mcp = await mcpHttp(c.hub.url, c.clientKey);
  const spec = (script: string) => ({ engine: 'browser', url: s.url + t.uniq('/static'), script, retry: { count: 0 }, pacing: { gap_ms: [0, 0] } });
  assert.equal((await call(mcp, 'scrape', spec('1'), 40_000)).json.status, 'done'); // warm-up: the browser is up

  const t0 = Date.now();
  const ok = await call(mcp, 'scrape', spec('({ title: document.querySelector("h1").textContent })'), 15_000);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(ok.isError, false);
  assert.equal(ok.json.status, 'done');
  assert.deepEqual(ok.json.result.data, { title: MARKER });

  const bad = await call(mcp, 'scrape', spec('throw new Error("boom")'), 15_000);
  assert.equal(bad.isError, true);
  assert.equal(bad.json.status, 'failed');
  assert.equal(bad.json.result.outcome, 'script_error');
  assert.equal(bad.json.error.class, 'script_error');
});
