import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';

export type FaultProxy = { url: string; resultPosts: string[]; claims: number[]; close: () => Promise<void> };

// Sits between a worker and the hub. `faults` answers 502 to the first result POSTs:
// 'drop' = never forwarded, 'after' = forwarded, but the answer is replaced by a 502 (a Cloudflare-style lost reply).
// `resultPosts` records the attempt_id of every result POST it saw, `claims` the Date.now() of every claim request.
export async function startFaultProxy(hubUrl: string, faults: ('drop' | 'after')[]): Promise<FaultProxy> {
  const resultPosts: string[] = [];
  const claims: number[] = [];
  const queue = [...faults];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if (req.method === 'POST' && req.url === '/v1/worker/claim') claims.push(Date.now());
    const isResult = req.method === 'POST' && req.url === '/v1/worker/result';
    const fault = isResult ? queue.shift() : undefined;
    if (isResult) {
      const raw = req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
      resultPosts.push(JSON.parse(raw.toString('utf8')).attempt_id);
    }
    if (fault === 'drop') return res.writeHead(502).end('bad gateway');
    const up = await fetch(hubUrl + req.url, { method: req.method, headers: Object.fromEntries(['authorization', 'content-type', 'content-encoding'].filter((h) => req.headers[h]).map((h) => [h, req.headers[h] as string])), body: req.method === 'GET' ? undefined : body });
    const text = await up.text();
    if (fault === 'after') return res.writeHead(502).end('bad gateway');
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    resultPosts,
    claims,
    close: () => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())),
  };
}
