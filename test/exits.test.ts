import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { sleep, setup, type Ctx } from './helpers/api.js';
import { addWorker, claimAs, exitOf, fleetOf, fleetWhen, reply, startEcho, type Echo } from './helpers/fleet.js';
import { key, rmDir, startHub, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { startFaultProxy } from './helpers/proxy.js';
import { MARKER, startSite, type Site } from './fixtures/site.js';

// Slice 05: exits, ledger, pacing, host rules, retries. Hosts 127.0.0.1 / .2 / .3 are three sites; "IPs" are what a worker's IP echo says.
const HOSTS = '127.0.0.1,127.0.0.2,127.0.0.3,localhost';
const IP1 = '203.0.113.1';
const IP2 = '203.0.113.2';

const dirs: string[] = [];
const hubs: Hub[] = [];
const workers: Worker[] = [];
const closers: (() => Promise<void>)[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const uniq = (path: string) => `${path}${path.includes('?') ? '&' : '?'}n=${++n}`;

after(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGKILL')));
  await Promise.all(hubs.map((h) => h.stop()));
  await Promise.all(closers.map((c) => c()));
  dirs.forEach(rmDir);
});

const site = async (host = '127.0.0.1'): Promise<Site> => {
  const s = await startSite(host);
  closers.push(s.close);
  return s;
};
// A hub; `c.dead` names a worker of this hub that has exited, so a wait on a job stops at once.
async function hub(env: Record<string, string> = {}): Promise<Ctx & { mine: Worker[] }> {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: HOSTS, MAX_PARALLEL: '1', BENCH_MS: '3600000', ...env });
  hubs.push(c.hub);
  const mine: Worker[] = [];
  c.dead = () => mine.map((w) => w.exited()).find(Boolean) ?? null;
  return Object.assign(c, { mine });
}
// A real worker whose IP echo says `ip`.
async function worker(c: Ctx & { mine: Worker[] }, name: string, ip: string, env: Record<string, string> = {}, style: 'trace' | 'bare' = 'trace', wait = true) {
  const echo = await startEcho(ip, style);
  closers.push(echo.close);
  const w = await addWorker(c, name, echo.url, env);
  workers.push(w);
  c.mine.push(w);
  if (wait) await fleetWhen(c, (f) => wk(f, name)?.exits[0]?.public_ip === ip, 3000, c.dead); // first claim done: the worker is online and its exit known
  return Object.assign(w, { echo });
}
const spec = (url: string, extra: object = {}) => ({ engine: 'http', retry: { count: 0 }, pacing: { gap_ms: [0, 0] }, url, ...extra });
const submit = async (c: Ctx, s: object) => {
  const res = await c.submit(s);
  assert.equal(res.status, 202, await res.clone().text());
  return (await res.json()) as { id: string; status: string; error?: { class: string } };
};
const run = async (c: Ctx, s: object, ms = 10_000) => c.wait((await submit(c, s)).id, ms);
const gaps = (times: number[]) => [...times].sort((a, b) => a - b).slice(1).map((t, i, a) => t - [...times].sort((x, y) => x - y)[i]);
const ipsOf = (j: any) => j.attempts.map((a: any) => a.exit_ip);
const wk = (f: any, name: string) => f.workers.find((w: any) => w.name === name);
const benchedOn = (f: any, name: string, site: string) => wk(f, name).exits.some((e: any) => e.benched.some((b: any) => b.site === site));

test('AC-05.1 fleet shows a worker\'s exits and public IPs within 2 s of its first claim (trace and bare echo); same IP = one ledger', { timeout: 11000 }, async () => {
  const s = await site();
  const c = await hub();
  await worker(c, 'wa', IP1, {}, 'trace', false); // the fleet check below has the 2 s
  await worker(c, 'wb', IP1, {}, 'bare', false);
  const f = await fleetWhen(c, (f) => f.workers.filter((w: any) => w.exits[0]?.public_ip).length === 2, 2000, c.dead);
  for (const w of f.workers.filter((w: any) => w.name !== 'w1')) {
    assert.deepEqual(w.exits, [{ name: 'direct', pool: 'direct', country: null, public_ip: IP1, benched: [] }]);
    assert.equal(w.online, true);
    assert.equal(w.in_flight, 0);
    assert.deepEqual(w.labels, ['browser', 'headful', 'http']); // the hub runs with EXAM_OFF here: what the worker offers
  }
  assert.deepEqual(f.queues, { exam: 0, priority: 0, bulk: 0 });
  // 3 blocks served by whichever of the two workers: the IP is benched for both (one ledger row), and not for a third IP
  for (let i = 0; i < 3; i++) assert.equal((await run(c, spec(s.url + uniq('/status/403')))).error.class, 'blocked');
  await worker(c, 'wc', IP2);
  const g = await fleetWhen(c, (f) => f.workers.filter((w: any) => w.exits[0]?.public_ip).length === 3 && benchedOn(f, 'wa', '127.0.0.1') && benchedOn(f, 'wb', '127.0.0.1'), 1000, c.dead);
  assert.equal(benchedOn(g, 'wc', '127.0.0.1'), false);
});

test('AC-05.1 fleet needs a client key; a worker with no exits in its claim has one direct exit with no IP', { timeout: 6000 }, async () => {
  const c = await hub({ CLAIM_HOLD_MS: '200' });
  assert.equal((await fetch(`${c.hub.url}/v1/fleet`)).status, 401);
  assert.equal((await fetch(`${c.hub.url}/v1/fleet`, { headers: { authorization: `Bearer ${c.workerKey}` } })).status, 403);
  await c.claim(1, ['http']); // a claim as slices 01-04 send it
  const f = await fleetOf(c);
  assert.deepEqual(wk(f, 'w1').exits, [{ name: 'direct', pool: 'direct', country: null, public_ip: null, benched: [] }]);
});

test('AC-05.2 SLOTS=4, 6 jobs on site A with gap 1000: starts >= 1000 ms apart, never 2 in flight; site B runs alongside; all done within 8 s', { timeout: 23000 }, async () => {
  const a = await site('127.0.0.1');
  const b = await site('127.0.0.2');
  const w = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1, { SLOTS: '4' });
  await run(c, spec(w.url + uniq('/static'))); // warm-up, on a third site
  const t0 = Date.now();
  const aIds = [];
  for (let i = 0; i < 6; i++) aIds.push((await submit(c, spec(a.url + uniq('/slow?ms=200'), { pacing: { gap_ms: [1000, 1000] } }))).id);
  const bJobs = [];
  for (let i = 0; i < 3; i++) bJobs.push(await run(c, spec(b.url + uniq('/static')), 3000));
  assert.ok(Date.now() - t0 < 1500, `site B waited behind site A's gap: ${Date.now() - t0} ms`);
  assert.ok(bJobs.every((j) => j.status === 'done'));
  const done = await Promise.all(aIds.map((id) => c.wait(id, 8000)));
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
  assert.ok(done.every((j) => j.status === 'done'));
  assert.equal(a.times.length, 6);
  for (const g of gaps(a.times)) assert.ok(g >= 850, `two starts ${g} ms apart`);
  assert.equal(a.stats.peak, 1, 'two jobs of one site in flight on one IP');
});

test('AC-05.3 two IPs: site A starts alternate between them, each IP keeps its own gap; 6 jobs with gap 1000 done within 5 s', { timeout: 16000 }, async () => {
  const a = await site();
  const s3 = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1, { SLOTS: '2' });
  await worker(c, 'wb', IP2, { SLOTS: '2' });
  await run(c, spec(s3.url + uniq('/static')));
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await submit(c, spec(a.url + `/static?i=${i}`, { pacing: { gap_ms: [1000, 1000] } }))).id);
  const jobs = await Promise.all(ids.map((id) => c.wait(id, 5000)));
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  const startOf = (i: number) => a.times[a.requests.findIndex((r) => r.includes(`i=${i}`))];
  const byIp = new Map<string, number[]>();
  jobs.forEach((j, i) => byIp.set(ipsOf(j)[0], [...(byIp.get(ipsOf(j)[0]) ?? []), startOf(i)]));
  assert.deepEqual([...byIp.keys()].sort(), [IP1, IP2]);
  for (const [ip, times] of byIp) {
    assert.equal(times.length, 3, `${ip} ran ${times.length} jobs`);
    for (const g of gaps(times)) assert.ok(g >= 850, `${ip}: two starts ${g} ms apart`);
  }
});

test('AC-05.4 two workers sharing one IP: no two starts on site A within the gap; 4 jobs done within 6 s', { timeout: 18000 }, async () => {
  const a = await site();
  const s3 = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1);
  await worker(c, 'wb', IP1);
  await run(c, spec(s3.url + uniq('/static')));
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await submit(c, spec(a.url + uniq('/static'), { pacing: { gap_ms: [1000, 1000] } }))).id);
  const jobs = await Promise.all(ids.map((id) => c.wait(id, 6000)));
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  assert.ok(jobs.every((j) => j.status === 'done'));
  for (const g of gaps(a.times)) assert.ok(g >= 850, `two starts ${g} ms apart`);
});

test('AC-05.5 host rules: gap_floor_ms beats a shorter gap_ms; max_parallel 2 lets 2 run at once; DELETE restores the defaults', { timeout: 42000 }, async () => {
  const s3 = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1, { SLOTS: '4' });
  await run(c, spec(s3.url + uniq('/static')));
  const put = (body: object, k = c.clientKey) => fetch(`${c.hub.url}/v1/hosts/127.0.0.1`, { method: 'PUT', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const getRule = async () => (await fetch(`${c.hub.url}/v1/hosts/127.0.0.1`, { headers: { authorization: `Bearer ${c.clientKey}` } })).json() as Promise<any>;
  assert.deepEqual(await getRule(), { site: '127.0.0.1', gap_floor_ms: 0, max_parallel: 1, note: null, custom: false });

  // floor
  let r = await put({ gap_floor_ms: 3000, note: 'touchy' });
  assert.equal(r.status, 200);
  assert.deepEqual(await getRule(), { site: '127.0.0.1', gap_floor_ms: 3000, max_parallel: 1, note: 'touchy', custom: true });
  const floor = await site();
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await submit(c, spec(floor.url + uniq('/static'), { pacing: { gap_ms: [1000, 2000] } }))).id);
  await Promise.all(ids.map((id) => c.wait(id, 10_000)));
  assert.equal(floor.times.length, 3);
  for (const g of gaps(floor.times)) assert.ok(g >= 2850, `two starts ${g} ms apart under a 3000 ms floor`);

  // max_parallel
  await put({ max_parallel: 2 });
  const par = await site();
  const pids = [];
  for (let i = 0; i < 6; i++) pids.push((await submit(c, spec(par.url + uniq('/slow?ms=400')))).id);
  await Promise.all(pids.map((id) => c.wait(id, 10_000)));
  assert.equal(par.stats.peak, 2);

  // back to the defaults
  r = await fetch(`${c.hub.url}/v1/hosts/127.0.0.1`, { method: 'DELETE', headers: { authorization: `Bearer ${c.clientKey}` } });
  assert.equal(r.status, 200);
  assert.deepEqual(await getRule(), { site: '127.0.0.1', gap_floor_ms: 0, max_parallel: 1, note: null, custom: false });
  const one = await site();
  const oids = [];
  for (let i = 0; i < 4; i++) oids.push((await submit(c, spec(one.url + uniq('/slow?ms=200')))).id);
  await Promise.all(oids.map((id) => c.wait(id, 10_000)));
  assert.equal(one.stats.peak, 1);

  // bad rules and keys
  assert.equal((await put({ max_parallel: 0 })).status, 400);
  assert.equal((await put({ gap_floor_ms: -1 })).status, 400);
  assert.equal((await put({ nope: 1 })).status, 400);
  assert.equal((await put({}, c.workerKey)).status, 403);
  assert.equal((await fetch(`${c.hub.url}/v1/hosts/not%20a%20host`, { headers: { authorization: `Bearer ${c.clientKey}` } })).status, 400);
});

test('AC-05.6 3 blocked in a row bench the IP on that site only: the fleet shows it within 1 s, A goes to the other IP, B still runs on the benched one', { timeout: 12000 }, async () => {
  const a = await site('127.0.0.1');
  const b = await site('127.0.0.2');
  const c = await hub();
  await worker(c, 'wa', IP1);
  for (let i = 0; i < 3; i++) {
    const j = await run(c, spec(a.url + uniq('/status/403')));
    assert.equal(j.error.class, 'blocked');
    if (i < 2) assert.equal(benchedOn(await fleetOf(c), 'wa', '127.0.0.1'), false, `benched after ${i + 1} blocks`);
  }
  const f = await fleetWhen(c, (f) => benchedOn(f, 'wa', '127.0.0.1'), 1000, c.dead);
  const entry = wk(f, 'wa').exits[0].benched[0];
  assert.equal(entry.site, '127.0.0.1');
  assert.ok(Date.parse(entry.until) - Date.now() > 3_000_000, 'benched for about an hour');
  await worker(c, 'wb', IP2);
  const jobs = await Promise.all(Array.from({ length: 4 }, () => run(c, spec(a.url + uniq('/static')))));
  for (const j of jobs) assert.deepEqual([j.status, ipsOf(j)], ['done', [IP2]]);
  await workers[workers.length - 1].kill('SIGTERM'); // only the benched IP is left
  const bj = await run(c, spec(b.url + uniq('/static')));
  assert.deepEqual([bj.status, ipsOf(bj), bj.error], ['done', [IP1], null]);
  assert.equal(benchedOn(await fleetOf(c), 'wa', '127.0.0.2'), false);
});

test('AC-05.6 an ok between blocks resets the streak', { timeout: 11000 }, async () => {
  const a = await site();
  const c = await hub();
  await worker(c, 'wa', IP1);
  const block = () => run(c, spec(a.url + uniq('/status/403')));
  const ok = () => run(c, spec(a.url + uniq('/static')));
  await block();
  await block();
  assert.equal((await ok()).status, 'done');
  await block();
  await block();
  await sleep(300);
  assert.equal(benchedOn(await fleetOf(c), 'wa', '127.0.0.1'), false, 'two blocks after an ok must not bench');
  await block();
  await fleetWhen(c, (f) => benchedOn(f, 'wa', '127.0.0.1'), 1000, c.dead);
});

test('trap: max_parallel 1 per IP, so a burned site gets 3 blocks, not one per slot (SLOTS=4, 6 jobs)', { timeout: 10000 }, async () => {
  const a = await site();
  const c = await hub();
  await worker(c, 'wa', IP1, { SLOTS: '4' });
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await submit(c, spec(a.url + uniq('/status/403')))).id);
  await fleetWhen(c, (f) => benchedOn(f, 'wa', '127.0.0.1'), 5000, c.dead);
  await sleep(500);
  assert.equal(a.times.length, 3, `${a.times.length} requests reached the site: slots must not absorb blocks past the bench`);
});

test('AC-05.7 blocked on IP1: the retry runs on IP2 only (and not before another IP exists); stub workers', { timeout: 7000 }, async () => {
  const c = await hub();
  const k2 = key(c.hub.dataDir, 'worker', 'w2').key!;
  const { id } = await submit(c, spec('http://127.0.0.1:9/x', { retry: { count: 2 } }));
  const first = (await claimAs(c, c.workerKey, [IP1])).jobs;
  assert.equal(first.length, 1);
  assert.equal(first[0].exit.public_ip, IP1);
  assert.deepEqual((await claimAs(c, k2, [IP2])).jobs, []); // IP2 is online now
  assert.equal((await reply(c, c.workerKey, first[0].attempt_id, 'blocked')).applied, true);
  assert.equal((await (await c.get(id)).json()).status, 'queued');
  assert.deepEqual((await claimAs(c, c.workerKey, [IP1])).jobs, [], 'a block must not retry on the same IP');
  const retry = (await claimAs(c, k2, [IP2])).jobs;
  assert.equal(retry.length, 1);
  assert.equal(retry[0].job.id, id);
  assert.equal(retry[0].exit.public_ip, IP2);
  await reply(c, k2, retry[0].attempt_id, 'ok');
  const job = await c.wait(id);
  assert.deepEqual([job.status, job.attempts.map((x: any) => x.outcome), ipsOf(job)], ['done', ['blocked', 'ok'], [IP1, IP2]]);
});

test('AC-05.7 timeout / network / http_5xx retry on any exit (the same one too); count exhausted → failed with the last outcome and every attempt', { timeout: 6000 }, async () => {
  const c = await hub();
  const k = c.workerKey;
  for (const outcome of ['timeout', 'network', 'http_5xx']) {
    const { id } = await submit(c, spec(`http://127.0.0.1:9/${outcome}`, { retry: { count: 2 } }));
    const a1 = (await claimAs(c, k, [IP1])).jobs[0];
    await reply(c, k, a1.attempt_id, outcome);
    const a2 = (await claimAs(c, k, [IP1])).jobs[0];
    assert.equal(a2.job.id, id, `${outcome} must be retried`);
    await reply(c, k, a2.attempt_id, 'ok');
    const job = await c.wait(id);
    assert.deepEqual([job.status, job.attempts.map((x: any) => x.outcome), ipsOf(job)], ['done', [outcome, 'ok'], [IP1, IP1]]);
  }
  const { id } = await submit(c, spec('http://127.0.0.1:9/never', { retry: { count: 2 } }));
  for (let i = 0; i < 3; i++) {
    const got = (await claimAs(c, k, [IP1])).jobs[0];
    assert.equal(got.job.id, id, `attempt ${i + 1}`);
    await reply(c, k, got.attempt_id, 'http_5xx', { http_status: 503, error: `boom ${i}` });
  }
  assert.deepEqual((await claimAs(c, k, [IP1])).jobs, []);
  const job = await c.wait(id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.class, 'http_5xx');
  assert.equal(job.result.outcome, 'http_5xx');
  assert.deepEqual(job.attempts.map((x: any) => [x.n, x.outcome]), [[1, 'http_5xx'], [2, 'http_5xx'], [3, 'http_5xx']]);
});

test('AC-05.7 no retry: retry.on without blocked; http_4xx even when listed; script_error and refused; retry.count 0', { timeout: 6500 }, async () => {
  const c = await hub();
  const k2 = key(c.hub.dataDir, 'worker', 'w2').key!;
  await claimAs(c, k2, [IP2]); // a second IP is there, so a block could be retried
  const cases: [string, object][] = [
    ['blocked', { retry: { count: 2, on: ['timeout'] } }],
    ['http_4xx', { retry: { count: 2, on: ['http_4xx', 'timeout'] } }],
    ['script_error', { retry: { count: 2 } }],
    ['refused', { retry: { count: 2 } }],
    ['timeout', { retry: { count: 0 } }],
  ];
  for (const [outcome, extra] of cases) {
    const { id } = await submit(c, spec(`http://127.0.0.1:9/${outcome}`, extra));
    const got = (await claimAs(c, c.workerKey, [IP1])).jobs[0];
    await reply(c, c.workerKey, got.attempt_id, outcome);
    const job = await c.wait(id, 3000);
    assert.equal(job.status, 'failed', outcome);
    assert.equal(job.error.class, outcome);
    assert.equal(job.attempts.length, 1, `${outcome} was retried`);
  }
});

test('AC-05.7 end to end: a block on one IP is retried on the other within 2 s; a timeout is retried and succeeds', { timeout: 12000 }, async () => {
  const a = await site();
  const s3 = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1);
  await worker(c, 'wb', IP2);
  await run(c, spec(s3.url + uniq('/static')));
  const t0 = Date.now();
  const job = await run(c, spec(a.url + '/flaky?key=k1', { retry: { count: 2 } }), 5000);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(job.status, 'done');
  assert.ok(job.result.html.includes('flaky ok'));
  assert.deepEqual(job.attempts.map((x: any) => x.outcome), ['blocked', 'ok']);
  assert.notEqual(ipsOf(job)[0], ipsOf(job)[1]);
  // timeout: slow only on its first hit; the 200 ms deadline ends the first attempt
  const t = await run(c, spec(a.url + '/slow?ms=2000&key=t1', { retry: { count: 2 }, wait: { timeout_ms: 300 } }), 6000);
  assert.deepEqual([t.status, t.attempts.map((x: any) => x.outcome)], ['done', ['timeout', 'ok']]);
});

test('AC-05.8 one IP: a blocked job ends failed / blocked after one attempt within 3 s; once the IP is benched on A a new A job fails no_capable_worker at submit', { timeout: 9000 }, async () => {
  const a = await site('127.0.0.1');
  const b = await site('127.0.0.2');
  const c = await hub();
  await worker(c, 'wa', IP1);
  const t0 = Date.now();
  const first = await run(c, spec(a.url + uniq('/status/403'), { retry: { count: 2 } }), 3000);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.equal(first.status, 'failed');
  assert.equal(first.error.class, 'blocked');
  assert.equal(first.attempts.length, 1);
  for (let i = 0; i < 2; i++) await run(c, spec(a.url + uniq('/status/403'), { retry: { count: 2 } }), 3000);
  await fleetWhen(c, (f) => benchedOn(f, 'wa', '127.0.0.1'), 1000, c.dead);
  const t = await submit(c, spec(a.url + uniq('/static')));
  assert.equal(t.status, 'failed');
  assert.equal(t.error?.class, 'no_capable_worker');
  const job = await (await c.get(t.id)).json();
  assert.deepEqual([job.status, job.error.class, job.attempts], ['failed', 'no_capable_worker', []]);
  // inside a batch too, and another site is fine
  const batch = await (await c.submit({ jobs: [spec(a.url + uniq('/static')), spec(b.url + uniq('/static'))] })).json();
  assert.deepEqual(batch.tickets.map((x: any) => x.status), ['failed', 'queued']);
  assert.equal((await c.wait(batch.tickets[1].id)).status, 'done');
  // a cached answer is still served from a benched site: no execution needed
});

test('AC-05.9 a priority job for a site in its gap starts when the gap ends (±100 ms), ahead of bulk jobs for that site', { timeout: 25000 }, async () => {
  const a = await site();
  const s3 = await site('127.0.0.3');
  const c = await hub();
  await worker(c, 'wa', IP1);
  await run(c, spec(s3.url + uniq('/static')));
  const p = { pacing: { gap_ms: [2000, 2000] } };
  const first = await submit(c, spec(a.url + '/static?j=first', p));
  await sleep(300); // first has started; the gap is running
  const bulk = [await submit(c, spec(a.url + '/static?j=bulk1', p)), await submit(c, spec(a.url + '/static?j=bulk2', p))];
  const prio = await submit(c, spec(a.url + '/static?j=prio', { ...p, priority: 'priority' }));
  await Promise.all([first, ...bulk, prio].map((t) => c.wait(t.id, 10_000)));
  const at = (j: string) => a.times[a.requests.findIndex((r) => r.includes(`j=${j}`))];
  assert.deepEqual(a.requests.map((r) => r.match(/j=(\w+)/)![1]), ['first', 'prio', 'bulk1', 'bulk2']);
  const g = at('prio') - at('first');
  assert.ok(g >= 1850 && g <= 2150, `the priority job started ${g} ms after the first (gap 2000)`);
});

test('AC-05.10 only pacing-gated jobs queued: a worker sends at most 2 claims per gap opening (counting proxy, 10 s)', { timeout: 38000 }, async () => {
  const a = await site();
  const s3 = await site('127.0.0.3');
  const c = await hub();
  const proxy = await startFaultProxy(c.hub.url, []);
  closers.push(proxy.close);
  const echo = await startEcho(IP1);
  closers.push(echo.close);
  const w = await addWorker({ ...c, hub: { ...c.hub, url: proxy.url } } as Ctx, 'wa', echo.url);
  workers.push(w);
  c.mine.push(w);
  await run(c, spec(s3.url + uniq('/static')));
  const ids = [];
  const t0 = Date.now();
  const before = proxy.claims.length;
  for (let i = 0; i < 6; i++) ids.push((await submit(c, spec(a.url + uniq('/static'), { pacing: { gap_ms: [2000, 2000] } }))).id);
  await sleep(10_000 - (Date.now() - t0));
  const claims = proxy.claims.slice(before).filter((t) => t >= t0 && t < t0 + 10_000).length;
  const openings = a.times.filter((t) => t < t0 + 10_000).length; // one start per opening: 0, 2, 4, 6, 8 s
  assert.ok(openings >= 5, `only ${openings} jobs started`);
  assert.ok(claims <= 2 * openings, `${claims} claims for ${openings} gap openings`);
});

test('AC-05.11 ledger and host rules survive a hub restart (back within 5 s); a bench expires within 1 s of its end', { timeout: 32000 }, async () => {
  const a = await site();
  const c = await hub({ BENCH_MS: '2500' });
  await worker(c, 'wa', IP1);
  await fetch(`${c.hub.url}/v1/hosts/127.0.0.1`, { method: 'PUT', headers: { authorization: `Bearer ${c.clientKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ gap_floor_ms: 1234, max_parallel: 3, note: 'kept' }) });
  for (let i = 0; i < 3; i++) await run(c, spec(a.url + uniq('/status/403')));
  const f = await fleetWhen(c, (f) => benchedOn(f, 'wa', '127.0.0.1'), 1000, c.dead);
  const until = Date.parse(wk(f, 'wa').exits[0].benched[0].until);
  // the bench expires: gone from the fleet, and a new job for the site is accepted again
  const gone = await fleetWhen(c, (f) => !benchedOn(f, 'wa', '127.0.0.1'), 6000, c.dead);
  assert.ok(Date.now() - until < 1000, `the bench outlived its end by ${Date.now() - until} ms`);
  assert.deepEqual(wk(gone, 'wa').exits[0].benched, []);
  assert.equal((await run(c, spec(a.url + uniq('/static')))).status, 'done');
  // a long bench survives a restart
  const long = await hub({ BENCH_MS: '3600000' });
  await worker(long, 'wa', IP1);
  for (let i = 0; i < 3; i++) await run(long, spec(a.url + uniq('/status/403')));
  await fetch(`${long.hub.url}/v1/hosts/127.0.0.1`, { method: 'PUT', headers: { authorization: `Bearer ${long.clientKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ gap_floor_ms: 1234, max_parallel: 3, note: 'kept' }) });
  await fleetWhen(long, (f) => benchedOn(f, 'wa', '127.0.0.1'), 1000, long.dead);
  await long.hub.stop();
  const t0 = Date.now();
  const again = await startHub(long.hub.dataDir, { SSRF_ALLOW_HOSTS: HOSTS, MAX_PARALLEL: '1', BENCH_MS: '3600000' });
  hubs.push(again);
  assert.ok(Date.now() - t0 < 5000, `the hub took ${Date.now() - t0} ms to listen again`);
  const k = { headers: { authorization: `Bearer ${long.clientKey}` } };
  assert.deepEqual(await (await fetch(`${again.url}/v1/hosts/127.0.0.1`, k)).json(), { site: '127.0.0.1', gap_floor_ms: 1234, max_parallel: 3, note: 'kept', custom: true });
  const f2 = await (await fetch(`${again.url}/v1/fleet`, k)).json();
  assert.ok(benchedOn(f2, 'wa', '127.0.0.1'), 'the bench is gone after the restart');
  const res = await fetch(`${again.url}/v1/jobs`, { method: 'POST', headers: { ...k.headers, 'content-type': 'application/json' }, body: JSON.stringify(spec(a.url + uniq('/static'))) });
  assert.equal((await res.json()).error.class, 'no_capable_worker');
});

test('AC-05.12 the worker re-checks its public IP every EXIT_CHECK_MS: a changed answer shows in the fleet within 2 x EXIT_CHECK_MS + 1 s', { timeout: 9000 }, async () => {
  const c = await hub();
  const w = await worker(c, 'wa', IP1, { EXIT_CHECK_MS: '500' });
  await fleetWhen(c, (f) => wk(f, 'wa')?.exits[0]?.public_ip === IP1, 2000, c.dead);
  (w.echo as Echo).set(IP2);
  const t0 = Date.now();
  await fleetWhen(c, (f) => wk(f, 'wa').exits[0].public_ip === IP2, 2000, c.dead);
  assert.ok(Date.now() - t0 <= 2000, `took ${Date.now() - t0} ms`);
});

test('N1 (slice 01 QA) a target answering 407 is blocked, not network', { timeout: 7500 }, async () => {
  const a = await site();
  const c = await hub();
  await worker(c, 'wa', IP1);
  const job = await run(c, spec(a.url + uniq('/status/407')));
  assert.deepEqual([job.status, job.error.class, job.attempts[0].outcome], ['failed', 'blocked', 'blocked']);
  assert.equal(job.result.http_status, 407);
  assert.ok(MARKER);
});
