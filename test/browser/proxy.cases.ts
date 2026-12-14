// Slice 07 with Chromium; imported by browser.chromium.ts (one process with the other Chromium cases).
// Proxies are local shims that connect out from their own 127.0.0.<n>; the IP echo answers the address it sees, so every exit has its own IP.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from '../helpers/api.js';
import { startPeerEcho } from '../helpers/fleet.js';
import { tempDir } from '../helpers/hub.js';
import { browsersOf, until } from '../helpers/procs.js';
import { startHttpProxy, startSocks } from '../helpers/shims.js';
import { makeStack } from '../helpers/stack.js';
import { MARKER } from '../fixtures/site.js';

const t = makeStack();
const closers: (() => Promise<void>)[] = [];
after(async () => void (await Promise.all(closers.map((c) => c()))));
after(t.cleanup);
const { uniq, run } = t;
const closing = <T extends { close: () => Promise<void> }>(x: T) => (closers.push(x.close), x);

// A worker whose exits file has `lines` ({a} {b} {c} = the ports of the shims it is given); every exit's echo answers its own IP.
async function proxied(lines: (a: number, b: number, c: number) => string[], env: Record<string, string> = {}) {
  const [a, b, c] = [closing(await startSocks({ bindIp: '127.0.0.2' })), closing(await startSocks({ bindIp: '127.0.0.3' })), closing(await startHttpProxy({ bindIp: '127.0.0.4', auth: 'user:pw' }))];
  const echo = closing(await startPeerEcho());
  const file = join(tempDir(), 'exits.txt');
  t.dirs.push(join(file, '..'));
  writeFileSync(file, lines(a.port, b.port, c.port).join('\n') + '\n');
  const ctx = await t.stack({ EXITS_FILE: file, EXIT_IP_URL: echo.url, SLOTS: '3', ...env });
  return Object.assign(ctx, { a, b, c });
}
const job = (c: Awaited<ReturnType<typeof proxied>>, spec: object, ms = 30_000) => run(c, { engine: 'browser', ...spec }, ms);
const POOLS = (a: number, b: number, c: number) => ['direct', `pa socks5://127.0.0.1:${a}`, `pa socks5://127.0.0.1:${b}`, `pc http://user:pw@127.0.0.1:${c}`];

let pools: Awaited<ReturnType<typeof proxied>>;
test('AC-07.2 + AC-07.4 browser jobs with proxy "<pool>" go only through that pool; direct through no proxy; 3 exits are 3 browsers, each gone after its idle time + 2 s', { timeout: 24000 }, async () => {
  const s = await t.site();
  const c = (pools = await proxied(POOLS, { BROWSER_IDLE_MS: '3000' }));
  const here = `127.0.0.1:${s.port}`;
  const seen = (shim: { log: string[] }) => shim.log.filter((l) => l === here).length;

  const d = await job(c, { url: s.url + uniq('/static'), proxy: 'direct' });
  assert.equal(d.result.outcome, 'ok', JSON.stringify(d));
  assert.deepEqual([seen(c.a), seen(c.b), seen(c.c)], [0, 0, 0], 'a direct job went through a proxy');
  const p1 = await job(c, { url: s.url + uniq('/static'), proxy: 'pa' });
  const p2 = await job(c, { url: s.url + uniq('/static'), proxy: 'pa' });
  for (const j of [p1, p2]) assert.ok(j.result.html.includes(MARKER), JSON.stringify(j));
  assert.deepEqual([p1.attempts[0].exit_ip, p2.attempts[0].exit_ip].sort(), ['127.0.0.2', '127.0.0.3'], 'the pool rotates over its exits');
  assert.deepEqual([seen(c.a), seen(c.b), seen(c.c)], [1, 1, 0], 'the pool pa only, one job each');
  const last = Date.now();
  assert.equal(browsersOf(c.worker.pid).length, 3, 'one browser per exit used');
  // each closes within its idle time + 2 s (the first ones sooner)
  await until(() => browsersOf(c.worker.pid).length === 0, 3000 + 2000 - (Date.now() - last), 50);
});

test('AC-07.2 an HTTP proxy with auth (page.authenticate) and `any`: 9 jobs over every exit, done within 30 s, each exit seen', { timeout: 12000 }, async () => {
  const s = await t.site();
  const c = pools;
  const here = `127.0.0.1:${s.port}`;
  const t0 = Date.now();
  const jobs = await Promise.all(Array.from({ length: 9 }, () => job(c, { url: s.url + uniq('/static'), proxy: 'any' })));
  assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0} ms`);
  assert.ok(jobs.every((j) => j.status === 'done' && j.result.html.includes(MARKER)), JSON.stringify(jobs.map((j) => [j.status, j.error])));
  const ips = jobs.map((j) => j.attempts.at(-1).exit_ip);
  assert.deepEqual([...new Set(ips)].sort(), ['127.0.0.1', '127.0.0.2', '127.0.0.3', '127.0.0.4']);
  for (const shim of [c.a, c.b, c.c]) assert.ok(shim.log.includes(here), 'every proxy carried a job (the http one authenticated)');
  const pc = await job(c, { url: s.url + uniq('/static'), proxy: 'pc' });
  assert.equal(pc.result.outcome, 'ok');
  assert.equal(pc.attempts[0].exit_ip, '127.0.0.4');
});

test('AC-07.4 MAX_BROWSERS=2: a third exit closes the least recently used browser', { timeout: 22000 }, async () => {
  const s = await t.site();
  const c = await proxied(POOLS, { MAX_BROWSERS: '2' });
  const go = (proxy: string) => job(c, { url: s.url + uniq('/static'), proxy });
  const pidsOf = () => browsersOf(c.worker.pid).map((p) => p.pid);
  await go('direct');
  const [direct] = pidsOf();
  await go('pc');
  const both = pidsOf();
  assert.equal(both.length, 2);
  await go('direct'); // direct is now the most recently used: pc is the least
  await go('pa'); // the third exit
  await until(() => !pidsOf().includes(both.find((p) => p !== direct)!), 5000, 50);
  const now = pidsOf();
  assert.equal(now.length, 2, `${now}`);
  assert.ok(now.includes(direct), 'the browser used last stayed');
});

test('AC-07.5 on one exit: a cookie set for UA1 is not sent with UA2; the same UA carries it to the next job; different request.cookies sets do not see each other', { timeout: 18000 }, async () => {
  const s = await t.site();
  const c = await t.stack();
  const cookieOf = async (browser: object, cookies: object[] = []) => {
    const j = await run(c, { engine: 'browser', url: s.url + uniq('/echo'), request: { cookies }, browser, proxy: 'direct' }, 30_000);
    assert.equal(j.result.outcome, 'ok', JSON.stringify(j));
    return (/"cookie":"([^"]*)"/.exec(j.result.html)?.[1] ?? '').split('; ').filter(Boolean).sort();
  };
  const [ua1, ua2] = [{ user_agent: 'UnitTestAgent/1' }, { user_agent: 'UnitTestAgent/2' }];
  assert.deepEqual(await cookieOf(ua1), [], 'the first job has no cookie yet (the site sets seen=1)');
  assert.deepEqual(await cookieOf(ua2), [], 'UA2 does not get UA1\'s cookie');
  assert.deepEqual(await cookieOf(ua1), ['seen=1'], 'the same UA carries it to the next job');
  const [a, b] = [[{ name: 'a', value: '1' }], [{ name: 'b', value: '2' }]];
  assert.deepEqual(await cookieOf(ua1, a), ['a=1'], 'a set\'s cookies are sent with it, and it starts without the cookie the first context earned');
  assert.deepEqual(await cookieOf(ua1, b), ['b=2'], 'set B sees neither set A\'s cookie nor the cookie A\'s context earned');
  assert.deepEqual(await cookieOf(ua1, [{ name: 'a', value: '9' }]), ['a=9'], 'the same name with another value is another set');
  assert.deepEqual(await cookieOf(ua1, a), ['a=1', 'seen=1'], 'a set carries what it earned itself');
  assert.deepEqual(await cookieOf(ua1), ['seen=1'], 'a job without cookies does not see a brought one');
});

test('AC-07.6 a cookie earned by passing the bot check survives the browser idling out: the next job with the same exit and UA is not challenged', { timeout: 24000 }, async () => {
  const s = await t.site();
  const c = await t.stack({ BROWSER_IDLE_MS: '2000' });
  const go = (key: string, ua: string) => run(c, { engine: 'browser', url: s.url + uniq(`/cf?key=${key}`), proxy: 'direct', browser: { user_agent: ua } }, 30_000);
  const first = await go('k', 'UnitTestAgent/1');
  assert.equal(first.result.outcome, 'ok', JSON.stringify(first));
  assert.match(first.result.warnings.join(), /bot check solved/);
  assert.deepEqual([s.cf.challenged > 0, s.cf.cleared], [true, 1]);
  const [pid] = browsersOf(c.worker.pid).map((p) => p.pid);
  await until(() => browsersOf(c.worker.pid).length === 0, 5000, 50);
  const challenged = s.cf.challenged;
  const second = await go('k', 'UnitTestAgent/1'); // a new browser, the cookie comes from the worker's memory
  assert.equal(second.result.outcome, 'ok', JSON.stringify(second));
  assert.deepEqual(second.result.warnings, [], 'not challenged again');
  assert.ok(browsersOf(c.worker.pid).every((p) => p.pid !== pid));
  assert.deepEqual([s.cf.challenged, s.cf.cleared], [challenged, 1], 'the site saw no new bot check');
});

test('AC-07.9 the real-browser patches hold in a non-default context: navigator.webdriver is false and the bot check is solved', { timeout: 24000 }, async () => {
  const s = await t.site();
  const c = await t.stack();
  const wd = await run(c, { engine: 'browser', url: s.url + uniq('/static'), script: 'navigator.webdriver', browser: { user_agent: 'UnitTestAgent/9' } }, 30_000);
  assert.equal(wd.result.outcome, 'ok', JSON.stringify(wd));
  assert.equal(wd.result.data, false);
  const clr = await run(c, { engine: 'browser', url: s.url + uniq('/challenge-clears?key=ctx'), browser: { user_agent: 'UnitTestAgent/9' } }, 30_000);
  assert.equal(clr.result.outcome, 'ok', JSON.stringify(clr));
  assert.ok(clr.result.html.includes('cleared'));
});

test('AC-07.7 Chromium through a dead SOCKS exit: worker_error exit_dead, then the pool\'s other exit finishes it', { timeout: 15000 }, async () => {
  const s = await t.site();
  const c = await proxied(POOLS, { EXIT_CHECK_MS: '60000' });
  await job(c, { url: s.url + uniq('/static'), proxy: 'pa' }); // both exits of pa are up and the browsers are launched
  await job(c, { url: s.url + uniq('/static'), proxy: 'pa' });
  await c.a.close();
  const j = await job(c, { url: s.url + uniq('/static'), proxy: 'pa' }, 15_000);
  assert.equal(j.status, 'done', JSON.stringify(j));
  assert.deepEqual(j.attempts.map((x: any) => x.outcome), ['worker_error', 'ok']);
  assert.match(j.attempts[0].error, /^exit_dead: /);
  assert.equal(j.attempts[1].exit_ip, '127.0.0.3');
});

test('carry-over from slice 02: every navigation is SSRF-checked: a redirect or a client-side redirect to a refused address ends refused, a harmless one still works', { timeout: 16000 }, async () => {
  const s = await t.site();
  const c = await t.stack();
  const go = (path: string) => run(c, { engine: 'browser', url: s.url + uniq(path), proxy: 'direct', wait: { timeout_ms: 8000 } }, 30_000);
  const t0 = Date.now();
  for (const to of ['http://10.255.255.1/secret', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]:9/x']) {
    for (const via of ['/redirect-to', '/js-redirect-to']) {
      const j = await go(`${via}?to=${encodeURIComponent(to)}`);
      assert.equal(j.result.outcome, 'refused', `${via} → ${to}: ${JSON.stringify(j)}`);
      assert.match(j.error.message, /Refused by worker/);
    }
  }
  assert.ok(Date.now() - t0 < 25_000, 'refused at once, not after a connect timeout');
  const second = await go(`/redirect-to?to=${encodeURIComponent(s.url + '/redirect-to?to=http://10.255.255.1/x')}`); // a hop later
  assert.equal(second.result.outcome, 'refused');
  const fine = await go('/redirect/2');
  assert.equal(fine.result.outcome, 'ok');
  assert.ok(fine.result.html.includes(MARKER));
  void sleep;
});
