import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const MARKER = 'SHUB-MARKER-7f3a9c';
const CHALLENGE_HTML = '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>';
export const BIG_BYTES = 5 * 1024 * 1024;

export type Site = { url: string; port: number; requests: string[]; close: () => Promise<void> };

// Local fixture site (port 0). `requests` logs "METHOD /path?query" for every request it sees.
export async function startSite(host = '127.0.0.1'): Promise<Site> {
  const requests: string[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const slowSeen = new Map<string, number>();
  const html = (res: ServerResponse, body: string, status = 200) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url!, 'http://x');
    requests.push(`${req.method} ${u.pathname}${u.search}`);
    const p = u.pathname;
    if (p === '/static') return html(res, `<html><body><h1>${MARKER}</h1></body></html>`);
    let m = p.match(/^\/status\/(\d+)$/);
    if (m) return html(res, `<html><body>status ${m[1]}</body></html>`, Number(m[1]));
    if (p === '/slow') {
      // key=<k> makes only the first hit with that key slow (a re-run after a lost lease answers at once)
      const key = u.searchParams.get('key');
      const seen = key ? (slowSeen.get(key) ?? 0) : 0;
      if (key) slowSeen.set(key, seen + 1);
      const ms = seen ? 0 : Number(u.searchParams.get('ms') ?? 1000);
      const t = setTimeout(() => (timers.delete(t), html(res, `<html><body>${MARKER} slow</body></html>`)), ms);
      timers.add(t);
      return;
    }
    if (p === '/challenge') return html(res, CHALLENGE_HTML, Number(u.searchParams.get('status') ?? 200));
    m = p.match(/^\/redirect\/(\d+)$/);
    if (m) return res.writeHead(302, { location: Number(m[1]) > 1 ? `/redirect/${Number(m[1]) - 1}` : '/static' }).end();
    if (p === '/redirect-to') return res.writeHead(302, { location: u.searchParams.get('to')! }).end();
    if (p === '/echo') return res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'seen=1; Path=/', 'x-fixture': 'yes' }).end(JSON.stringify(req.headers));
    if (p === '/big') {
      const line = `<p>${'abcdefghij'.repeat(10)}</p>\n`; // 107 bytes per line
      const body = (`<html><body><h1>${MARKER}</h1>\n` + line.repeat(Math.ceil(BIG_BYTES / line.length))).slice(0, BIG_BYTES);
      return html(res, body);
    }
    html(res, 'not found', 404);
  });

  await new Promise<void>((r) => server.listen(0, host, r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${host}:${port}`,
    port,
    requests,
    close: () =>
      new Promise((resolve) => {
        timers.forEach(clearTimeout);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// A port nothing listens on.
export async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}
