import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '../../..');
const TIMEOUT_MS = 20_000;

// An MCP client of the hub's POST /mcp; connecting has a deadline.
export async function mcpHttp(hubUrl: string, key: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(hubUrl + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${key}` } } }), { timeout: TIMEOUT_MS });
  return client;
}

// An MCP client that spawns the stdio entry the way a user does (`npm run mcp`), env HUB_URL + CLIENT_KEY; `stderr` collects its log.
export async function mcpStdio(hubUrl: string, key: string) {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({ command: 'npm', args: ['run', 'mcp'], cwd: ROOT, env: { HUB_URL: hubUrl, CLIENT_KEY: key }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => (stderr += d));
  const t0 = Date.now();
  await client.connect(transport, { timeout: TIMEOUT_MS });
  return { client, transport, stderr: () => stderr, connectedMs: Date.now() - t0 };
}

// A tool call: the first text block parsed. Waits at most `ms` (scrape holds up to 90 s on the hub; tests give less).
export async function call(client: Client, name: string, args: Record<string, unknown> = {}, ms = 30_000) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: ms });
  const block = (r.content as { type: string; text: string }[])[0];
  let json: any;
  try {
    json = JSON.parse(block.text);
  } catch {
    json = block.text; // the SDK's own validation errors are plain text
  }
  return { isError: !!r.isError, json };
}

// Every default a schema lists (top level, and inside the prefaulted blocks wait / retry / pacing / request) is what the contract itself produces.
export function checkDefaults(schema: any, parsed: Record<string, any>) {
  let checked = 0;
  for (const [k, p] of Object.entries(schema.properties as Record<string, any>)) {
    if (k === 'engine' || k === 'return' || k === 'browser') continue; // defaults that depend on other fields
    if (p.properties) {
      for (const [k2, p2] of Object.entries(p.properties as Record<string, any>)) if ('default' in p2) (assert.deepEqual(p2.default, parsed[k][k2], `${k}.${k2}`), checked++);
    } else if ('default' in p) (assert.deepEqual(p.default, parsed[k], k), checked++);
  }
  return checked;
}
