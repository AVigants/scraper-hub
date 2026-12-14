import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseExits } from '../src/worker/exits.js';
import { setup, type Ctx } from './helpers/api.js';
import { addWorker, fleetWhen, startPeerEcho, type Echo } from './helpers/fleet.js';
import { key, rmDir, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { startHttpProxy, startSocks, type Shim } from './helpers/shims.js';
import { MARKER, startSite, type Site } from './fixtures/site.js';

// Slice 07, no Chromium: the exits file, pool selection on the hub, the http engine through proxies, dead exits, proxy labels.
// Every proxy here is a local shim that connects out from its own 127.0.0.<n>, and the IP echo answers the address it sees: each exit has its own public IP.
const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const closers: (() => Promise<void>)[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const uniq = (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`;

after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGTERM')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

const closing = <T extends { close: () => Promise<void> }>(x: T) => (closers.push(x.close), x);
const site = async () => closing(await startSite('127.0.0.1'));
const socks = async (bindIp: string, opts: object = {}) => closing(await startSocks({ bindIp, ...opts }));
const httpProxy = async (bindIp: string, opts: object = {}) => closing(await startHttpProxy({ bindIp, ...opts }));
async function hub(env: Record<string, string> = {}): Promise<Ctx & { mine: Worker[] }> {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1,localhost', ...env });
  hubs.push(c.hub);
  const mine: Worker[] = [];
  c.dead = () => mine.map((w) => w.exited()).find(Boolean) ?? null;
  return Object.assign(c, { mine });
}
// A worker with an exits file (lines) and a peer IP echo; `name` is its fleet name.
async function worker(c: Ctx & { mine: Worker[] }, name: string, lines: string[], env: Record<string, string> = {}, echo?: Echo) {
  const file = join(dir(), 'exits.txt');
  writeFileSync(file, lines.join('\n') + '\n');
  const e = echo ?? closing(await startPeerEcho());
  const w = await addWorker(c, name, e.url, { EXITS_FILE: file, SLOTS: '3', ...env });
  workers.push(w);
  c.mine.push(w);
  return Object.assign(w, { echo: e });
}
const wk = (f: any, name: string) => f.workers.find((w: any) => w.name === name);
const exitIn = (f: any, name: string, pool: string) => wk(f, name).exits.filter((e: any) => e.pool === pool);
const spec = (url: string, extra: object = {}) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url, ...extra });
async function run(c: Ctx, s: object, ms = 5000) {
  const res = await c.submit(s);
  assert.equal(res.status, 202, await res.clone().text());
  return c.wait((await res.json()).id, ms);
}
const submit = async (c: Ctx, s: object) => (await (await c.submit(s)).json()) as { id: string; status: string; error?: { class: string } };

test('AC-07.1 the exits file loads direct, socks5, http with auth and pool / pool:country tags', () => {
  const r = parseExits(['# a comment', '', 'direct', 'mullvad:se socks5://10.64.0.1:1080', 'socks5://203.0.113.9:1080', 'eu:DE http://user:p%40ss@203.0.113.7:3128'].join('\n'));
  assert.deepEqual(r.map((x) => [x.exit.name, x.exit.pool, x.exit.country]), [
    ['direct', 'direct', null],
    ['10.64.0.1:1080', 'mullvad', 'se'],
    ['203.0.113.9:1080', 'proxy', null],
    ['203.0.113.7:3128', 'eu', 'DE'],
  ]);
  assert.deepEqual(r.map((x) => x.chromeArg ?? null), [null, '--proxy-server=socks5://10.64.0.1:1080', '--proxy-server=socks5://203.0.113.9:1080', '--proxy-server=http://203.0.113.7:3128']);
  assert.deepEqual(r.map((x) => x.auth ?? null), [null, null, null, { username: 'user', password: 'p@ss' }]);
  assert.ok(r.every((x) => x.exit.up && x.exit.public_ip === null));
});

test('AC-07.1 what ../serp-api/scripts/mullvad-pool.js writes loads: relay names give the pool and country; a file without a direct line still has direct', () => {
  const written = ['# generated 2026-12-14T10:00:00.000Z by scripts/mullvad-pool.js', 'socks5://se-got-wg-socks5-001.relays.mullvad.net:1080', 'socks5://ch-zrh-wg-socks5-102.relays.mullvad.net:1080'].join('\n') + '\n';
  const r = parseExits(written);
  assert.deepEqual(r.map((x) => [x.exit.name, x.exit.pool, x.exit.country]), [['direct', 'direct', null], ['se-got-001', 'mullvad', 'se'], ['ch-zrh-102', 'mullvad', 'ch']]);
  const withDirect = parseExits(written.replace('socks5://se', 'direct ddg,brave\nsocks5://se')); // `--direct ddg,brave`: serp-api's engine list is accepted and ignored
  assert.deepEqual(withDirect.map((x) => x.exit.name), ['direct', 'se-got-001', 'ch-zrh-102']);
});

test('AC-07.1 a bad line fails the file with its line number (each bad line named, good lines not)', () => {
  const text = ['direct', 'socks5://127.0.0.1:1', 'not a proxy line', 'ftp://127.0.0.1:2', 'socks5://u:p@127.0.0.1:3', 'socks5://127.0.0.1:1', 'Bad_Pool:xyz socks5://127.0.0.1:4', 'home direct'].join('\n');
  assert.throws(
    () => parseExits(text),
    (e: Error) => {
      for (const l of [3, 4, 5, 6, 7, 8]) assert.match(e.message, new RegExp(`line ${l}:`), e.message);
      assert.doesNotMatch(e.message, /line [12]:/);
      assert.match(e.message, /SOCKS5/i); // the login on a socks5 line says why (Chromium can't authenticate it)
      return true;
    },
  );
});

test('AC-07.1 a worker with a bad EXITS_FILE does not start: it exits at once and names the lines', async () => {
  const file = join(dir(), 'bad.txt');
  writeFileSync(file, 'direct\nnonsense here\nftp://x:1\n');
  const t0 = Date.now();
  await assert.rejects(startWorker('http://127.0.0.1:1', 'shw_x', { EXITS_FILE: file }), (e: Error) => /worker exited early/.test(e.message) && /line 2:/.test(e.message) && /line 3:/.test(e.message));
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
});

// One worker with a SOCKS exit, an HTTP-auth exit and a direct one; AC-07.1 (fleet), AC-07.3 (http jobs through proxies) share it.
let shared: Promise<{ c: Ctx & { mine: Worker[] }; a: Shim; b: Shim; s: Site }> | undefined;
const sharedStack = () =>
  (shared ??= (async () => {
    const [a, b, s] = [await socks('127.0.0.2'), await httpProxy('127.0.0.3', { auth: 'user:pw' }), await site()];
    const c = await hub();
    await worker(c, 'wp', ['direct', `sx socks5://127.0.0.1:${a.port}`, `ha:de http://user:pw@127.0.0.1:${b.port}`]);
    return { c, a, b, s };
  })());

test('AC-07.1 fleet shows each exit with its IP within 5 s of the first claim; proxy:<pool> labels follow the live exits', { timeout: 9000 }, async () => {
  const { c } = await sharedStack();
  const f = await fleetWhen(c, (f) => wk(f, 'wp')?.exits.length === 3 && wk(f, 'wp').exits.every((e: any) => e.public_ip), 5000, c.dead);
  const exits = wk(f, 'wp').exits;
  assert.deepEqual(exits.map((e: any) => [e.pool, e.country, e.public_ip]).sort(), [['direct', null, '127.0.0.1'], ['ha', 'de', '127.0.0.3'], ['sx', null, '127.0.0.2']]);
  assert.ok(exits.every((e: any) => !e.down));
  assert.deepEqual(wk(f, 'wp').labels, ['browser', 'headful', 'http', 'proxy:ha', 'proxy:sx']);
});

test('AC-07.3 http jobs go through a SOCKS5 proxy and through an HTTP proxy with auth, each done within 5 s; direct never touches a proxy', { timeout: 6000 }, async () => {
  const { c, a, b, s } = await sharedStack();
  await fleetWhen(c, (f) => wk(f, 'wp')?.exits.every((e: any) => e.public_ip) && wk(f, 'wp').exits.length === 3, 5000, c.dead);
  const site = `127.0.0.1:${s.port}`;
  for (const [pool, shim, other, ip] of [['sx', a, b, '127.0.0.2'], ['ha', b, a, '127.0.0.3']] as const) {
    const [mine, theirs] = [shim.log.length, other.log.length];
    const t0 = Date.now();
    const job = await run(c, spec(s.url + uniq('/static'), { proxy: pool }));
    assert.equal(job.status, 'done', JSON.stringify(job));
    assert.ok(job.result.html.includes(MARKER));
    assert.ok(Date.now() - t0 < 5000, `${pool} took ${Date.now() - t0} ms`);
    assert.deepEqual([job.attempts[0].exit_ip, shim.log.slice(mine), other.log.length - theirs], [ip, [site], 0], pool);
  }
  const [la, lb] = [a.log.length, b.log.length];
  const direct = await run(c, spec(s.url + uniq('/static'), { proxy: 'direct' }));
  assert.equal(direct.status, 'done');
  assert.equal(direct.attempts[0].exit_ip, '127.0.0.1');
  assert.deepEqual([a.log.length, b.log.length], [la, lb], 'a direct job went through a proxy');
  // a country nobody has: nothing can run it, now
  const none = await submit(c, spec(s.url + uniq('/static'), { proxy: 'ha:fr' }));
  assert.equal(none.error?.class, 'no_capable_worker');
  const de = await run(c, spec(s.url + uniq('/static'), { proxy: 'ha:DE' }));
  assert.equal(de.status, 'done');
});

test('AC-07.2 the hub picks only exits of the job\'s pool and country, never a down one; `any` spreads over every live exit', { timeout: 6000 }, async () => {
  const c = await hub();
  const E = (name: string, pool: string, country: string | null, ip: string, up = true) => ({ name, pool, country, public_ip: ip, up });
  const exits = [E('direct', 'direct', null, '203.0.113.1'), E('p1', 'p', 'se', '203.0.113.2'), E('p2', 'p', 'nl', '203.0.113.3'), E('q1', 'q', null, '203.0.113.4', false)];
  const pick = async (proxy: string) => {
    const t = await submit(c, spec(`http://127.0.0.1/static?n=${++n}`, { proxy }));
    assert.equal(t.status, 'queued', JSON.stringify(t));
    const res = await c.post('/v1/worker/claim', { free: 1, labels: ['http'], exits, version: 'test', hold_ms: 0 });
    const got = ((await res.json()) as any).jobs[0];
    assert.equal(got.job.id, t.id);
    assert.equal(got.exit.up, undefined, 'the job\'s exit is the worker\'s own record');
    return got.exit.name as string;
  };
  assert.deepEqual([await pick('direct'), await pick('direct')], ['direct', 'direct']);
  assert.deepEqual(await Promise.all([pick('p:nl')]), ['p2']);
  assert.deepEqual([await pick('p:SE'), await pick('p:se')], ['p1', 'p1']);
  const pool = [await pick('p'), await pick('p'), await pick('p'), await pick('p')];
  assert.deepEqual(pool.sort(), ['p1', 'p1', 'p2', 'p2'], 'a pool rotates over its exits');
  const any: string[] = [];
  for (let i = 0; i < 9; i++) any.push(await pick('any'));
  assert.deepEqual([...new Set(any)].sort(), ['direct', 'p1', 'p2'], any.join());
  assert.deepEqual(['direct', 'p1', 'p2'].map((e) => any.filter((x) => x === e).length), [3, 3, 3], 'even spread, and never the down exit q1');
  // the only exit of a pool is down: it has no proxy:q label, so nobody can run the job
  assert.equal((await submit(c, spec(`http://127.0.0.1/static?n=${++n}`, { proxy: 'q' }))).error?.class, 'no_capable_worker');
});

test('AC-07.7 a dead exit: its job ends worker_error exit_dead, runs on the pool\'s other exit within 15 s, the fleet shows the exit down within 2 s', { timeout: 9000 }, async () => {
  const [a, b, s] = [await socks('127.0.0.2'), await socks('127.0.0.3'), await site()];
  const c = await hub();
  await worker(c, 'wd', ['direct', `pp socks5://127.0.0.1:${a.port}`, `pp socks5://127.0.0.1:${b.port}`], { EXIT_CHECK_MS: '60000' });
  await fleetWhen(c, (f) => wk(f, 'wd')?.exits.length === 3 && wk(f, 'wd').exits.every((e: any) => e.public_ip), 5000, c.dead);
  await a.close(); // the first exit of the pool (file order) is the one the hub picks first
  const t0 = Date.now();
  const job = await run(c, spec(s.url + uniq('/static'), { proxy: 'pp' }), 15_000);
  assert.equal(job.status, 'done', JSON.stringify(job));
  assert.ok(Date.now() - t0 < 15_000);
  assert.deepEqual(job.attempts.map((x: any) => [x.outcome, x.exit_ip]), [['worker_error', '127.0.0.2'], ['ok', '127.0.0.3']]);
  assert.match(job.attempts[0].error, /^exit_dead: /);
  const f = await fleetWhen(c, (f) => exitIn(f, 'wd', 'pp').some((e: any) => e.down), 2000, c.dead);
  assert.deepEqual(exitIn(f, 'wd', 'pp').map((e: any) => !!e.down).sort(), [false, true]);
  assert.ok(!wk(f, 'wd').exits.find((e: any) => e.pool === 'direct').down);
  // later jobs of the pool keep going to the live exit; the free re-run did not count against the job's attempts
  assert.deepEqual((await run(c, spec(s.url + uniq('/static'), { proxy: 'pp' }))).attempts.map((x: any) => x.exit_ip), ['127.0.0.3']);
});

test('AC-07.7 a restarted shim: its exit is back within 2 × EXIT_CHECK_MS + 1 s', { timeout: 16_000 }, async () => {
  const a = await socks('127.0.0.2');
  const c = await hub();
  await worker(c, 'wr', ['direct', `pp socks5://127.0.0.1:${a.port}`], { EXIT_CHECK_MS: '1000' });
  await fleetWhen(c, (f) => exitIn(f, 'wr', 'pp')[0]?.public_ip === '127.0.0.2', 5000, c.dead);
  await a.close();
  await fleetWhen(c, (f) => exitIn(f, 'wr', 'pp')[0]?.down === true, 2500, c.dead); // the periodic check finds it dead (1 s) and the claim reports it at once
  const back = await startSocks({ port: a.port, bindIp: '127.0.0.2' });
  closers.push(back.close);
  const t0 = Date.now();
  const f = await fleetWhen(c, (f) => exitIn(f, 'wr', 'pp')[0] && !exitIn(f, 'wr', 'pp')[0].down, 3000, c.dead);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(exitIn(f, 'wr', 'pp')[0].public_ip, '127.0.0.2');
  assert.ok(wk(f, 'wr').labels.includes('proxy:pp'));
});

test('AC-07.8 proxy:<pool> is earned only when the IP echo works through that exit, graded within 15 s', { timeout: 9000 }, async () => {
  const [good, dead] = [await socks('127.0.0.2'), await socks('127.0.0.3', { mode: 'reject' })]; // a relay that is listed and rejects every CONNECT
  const s = await site();
  const c = await hub({ EXAM_OFF: '' });
  await worker(c, 'we', ['direct', `ok socks5://127.0.0.1:${good.port}`, `bad socks5://127.0.0.1:${dead.port}`], { CHROME_PATH: '/nonexistent' });
  const f = await fleetWhen(c, (f) => !!wk(f, 'we')?.exam_at, 15_000, c.dead);
  assert.deepEqual(wk(f, 'we').labels, ['http', 'proxy:ok']);
  assert.equal(exitIn(f, 'we', 'bad')[0].down, true);
  assert.equal((await submit(c, spec(s.url + uniq('/static'), { proxy: 'bad' }))).error?.class, 'no_capable_worker');
  const job = await run(c, spec(s.url + uniq('/static'), { proxy: 'ok' }));
  assert.equal(job.status, 'done');
  assert.equal(job.attempts[0].exit_ip, '127.0.0.2');
  assert.ok(good.log.includes(`127.0.0.1:${s.port}`), 'the job went through the proxy');
});
