import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const MARKER = 'SHUB-MARKER-7f3a9c';
const CHALLENGE_HTML = '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing the site.</body></html>';
export const BIG_BYTES = 5 * 1024 * 1024;
export const JS_MARKER = 'SHUB-JS-4e2b81'; // only ever in the DOM a script builds, never in the served HTML
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// `inflight` / `peak`: requests held open by /slow right now and the most at once (tabs in flight).
// `cf`: /cf bot checks served and cleared.
export type Site = { url: string; port: number; requests: string[]; times: number[]; stats: { inflight: number; peak: number }; cf: { challenged: number; cleared: number }; close: () => Promise<void> };

// Local fixture site (port 0). `requests` logs "METHOD /path?query" for every request it sees; `times` the Date.now() of each, same order.
export async function startSite(host = '127.0.0.1'): Promise<Site> {
  const requests: string[] = [];
  const times: number[] = [];
  const flakySeen = new Map<string, number>();
  const timers = new Set<NodeJS.Timeout>();
  const slowSeen = new Map<string, number>();
  const clearAt = new Map<string, number>();
  const stats = { inflight: 0, peak: 0 };
  const cf = { challenged: 0, cleared: 0 };
  const cfFirst = new Map<string, number>();
  const html = (res: ServerResponse, body: string, status = 200) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url!, 'http://x');
    requests.push(`${req.method} ${u.pathname}${u.search}`);
    times.push(Date.now());
    const p = u.pathname;
    if (p === '/static') return html(res, `<html><body><h1>${MARKER}</h1></body></html>`);
    let m = p.match(/^\/status\/(\d+)$/);
    if (m) return html(res, `<html><body>status ${m[1]}</body></html>`, Number(m[1]));
    // answers ?status= (default 403) to the first ?times= (default 1) hits with this key, then 200
    if (p === '/flaky') {
      const k = u.searchParams.get('key') ?? '';
      const seen = flakySeen.get(k) ?? 0;
      flakySeen.set(k, seen + 1);
      return seen < Number(u.searchParams.get('times') ?? 1) ? html(res, 'flaky no', Number(u.searchParams.get('status') ?? 403)) : html(res, `<html><body>${MARKER} flaky ok</body></html>`);
    }
    if (p === '/slow') {
      // key=<k> makes only the first hit with that key slow (a re-run after a lost lease answers at once)
      const key = u.searchParams.get('key');
      const seen = key ? (slowSeen.get(key) ?? 0) : 0;
      if (key) slowSeen.set(key, seen + 1);
      const ms = seen ? 0 : Number(u.searchParams.get('ms') ?? 1000);
      stats.peak = Math.max(stats.peak, ++stats.inflight);
      let open = true;
      const end = () => open && ((open = false), stats.inflight--);
      res.on('close', end);
      const t = setTimeout(() => (timers.delete(t), end(), html(res, `<html><body>${MARKER} slow</body></html>`)), ms);
      timers.add(t);
      return;
    }
    if (p === '/js') return html(res, `<html><body><script>document.body.textContent = 'SHUB-JS-' + '4e2b81'</script></body></html>`);
    if (p === '/late') return html(res, `<html><body><script>setTimeout(() => { document.body.innerHTML = '<div id="late">${MARKER} late</div>' }, 3000)</script></body></html>`);
    if (p === '/js-redirect') return html(res, `<html><body>first page<script>document.addEventListener('DOMContentLoaded', () => setTimeout(() => location.replace('/static?from=js'), ${Number(u.searchParams.get('delay') ?? 0)}))</script></body></html>`);
    // a bot check that turns into the real page 4 s after its first hit (key=<k>), served as ?status=200 (default) or 403; the page reloads itself
    if (p === '/challenge-clears') {
      const key = u.searchParams.get('key') ?? '';
      if (!clearAt.has(key)) clearAt.set(key, Date.now());
      if (Date.now() - clearAt.get(key)! >= 4000) return html(res, `<html><body><h1>${MARKER} cleared</h1></body></html>`);
      return html(res, `${CHALLENGE_HTML.replace('</body>', '<script>setTimeout(() => location.reload(), 4000)</script></body>')}`, Number(u.searchParams.get('status') ?? 200));
    }
    // A Cloudflare-style check per ?key=: it shows the bot check (a page that reloads itself) for 1.5 s after the key's first hit, then answers the real page with a
    // cf_clearance cookie; a request that carries that cookie gets the real page at once. The cookie is what the exit tests carry between jobs.
    if (p === '/cf') {
      const k = u.searchParams.get('key') ?? '';
      const page = `<html><body><h1>${MARKER} cf ok</h1></body></html>`;
      if ((req.headers.cookie ?? '').split(/;\s*/).includes(`cf_clearance=ok-${k}`)) return html(res, page);
      if (!cfFirst.has(k)) cfFirst.set(k, Date.now());
      if (Date.now() - cfFirst.get(k)! >= 1500) {
        cf.cleared++;
        return void res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `cf_clearance=ok-${k}; Path=/; Max-Age=3600` }).end(page);
      }
      cf.challenged++;
      return html(res, CHALLENGE_HTML.replace('</body>', '<script>setTimeout(() => location.reload(), 500)</script></body>'));
    }
    // a 503 whose body has no bot-check marker yet: the interstitial paints after 0.5 s and the real page replaces it at 2.5 s
    if (p === '/late-challenge') return html(res, `<html><body>loading<script>
      setTimeout(() => { document.body.textContent = 'Just a moment...' }, 500);
      setTimeout(() => { document.body.textContent = '${MARKER} cleared' }, 2500);</script></body></html>`, 503);
    // headers and a first chunk, then silence: the page never finishes loading
    if (p === '/hang') return void res.writeHead(200, { 'content-type': 'text/html' }).write('<html><body>partial');
    if (p === '/throws') return html(res, `<html><body>ok<script>throw new Error('page boom')</script></body></html>`);
    if (p === '/console') return html(res, `<html><body>c<script>console.log('hello-log'); console.warn('hello-warn')</script></body></html>`);
    if (p === '/image-page') return html(res, `<html><body><img src="/img.png?for=${u.searchParams.get('n') ?? ''}" width="1" height="1">img</body></html>`);
    if (p === '/img.png') return void res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (p === '/challenge') return html(res, CHALLENGE_HTML, Number(u.searchParams.get('status') ?? 200));
    m = p.match(/^\/redirect\/(\d+)$/);
    if (m) return res.writeHead(302, { location: Number(m[1]) > 1 ? `/redirect/${Number(m[1]) - 1}` : '/static' }).end();
    if (p === '/js-redirect-to') return html(res, `<html><body>moving<script>location.replace(${JSON.stringify(u.searchParams.get('to'))})</script></body></html>`);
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
    times,
    stats,
    cf,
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
