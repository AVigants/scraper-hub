import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ISO_UTC, sleep, setup, type Ctx } from './helpers/api.js';
import { key, rmDir, startHub, startWorker, tempDir, type Hub, type Worker } from './helpers/hub.js';
import { startFaultProxy } from './helpers/proxy.js';
import { BIG_BYTES, closedPort, MARKER, startSite, type Site } from './fixtures/site.js';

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

const site = async (): Promise<Site> => {
  const s = await startSite();
  closers.push(s.close);
  return s;
};
// Hub (127.0.0.1 and localhost allowed at submit) + one worker named w1 (127.0.0.1 allowed only).
async function stack(hubEnv: Record<string, string> = {}, workerEnv: Record<string, string> = {}) {
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1,localhost', ...hubEnv });
  hubs.push(c.hub);
  workers.push(await startWorker(c.hub.url, c.workerKey, { WORKER_NAME: 'w1', SSRF_ALLOW_HOSTS: '127.0.0.1', ...workerEnv }));
  return c;
}
const run = async (c: Ctx, spec: object) => {
  const res = await c.submit({ engine: 'http', ...spec });
  assert.equal(res.status, 202, await res.clone().text());
  return c.wait((await res.json()).id);
};

test('AC-01.3 happy path: hub + worker (SLOTS=2) + fixture, done within 5 s; AC-01.5 html by default', async () => {
  const s = await site();
  const c = await stack({}, { SLOTS: '2' });
  const t0 = Date.now();
  const [a, b] = await Promise.all([run(c, { url: s.url + uniq('/static') }), run(c, { url: s.url + uniq('/static') })]);
  assert.ok(Date.now() - t0 < 5000);
  for (const job of [a, b]) {
    assert.equal(job.status, 'done');
    assert.equal(job.result.outcome, 'ok');
    assert.equal(job.result.http_status, 200);
    assert.ok(job.result.html.includes(MARKER));
    assert.match(job.result.final_url, /\/static\?n=\d+$/);
    assert.match(job.result.scraped_at, ISO_UTC);
    assert.ok(job.result.timings.total_ms > 0);
    assert.equal(job.result.worker, 'w1');
    assert.equal(job.attempts.length, 1);
    assert.equal(job.attempts[0].outcome, 'ok');
    assert.equal(job.error, null);
  }
});

test('AC-01.4 classification on the fixture', async () => {
  const s = await site();
  const c = await stack();
  const expect = async (path: string, spec: object, status: string, outcome: string) => {
    const job = await run(c, { url: s.url + uniq(path), ...spec });
    assert.equal(job.status, status, path);
    assert.equal(job.result.outcome, outcome, `${path} ${JSON.stringify(job.result)}`);
    if (status === 'failed') assert.equal(job.error.class, outcome);
    return job;
  };
  await expect('/status/404', {}, 'failed', 'http_4xx');
  await expect('/status/500', {}, 'failed', 'http_5xx');
  await expect('/status/403', {}, 'failed', 'blocked');
  await expect('/status/429', { accept_status: [429, '4xx'] }, 'failed', 'blocked');
  await expect('/challenge', {}, 'failed', 'blocked');
  await expect('/challenge?status=403', {}, 'failed', 'blocked');
  await expect('/challenge', { accept_status: [200, '2xx'] }, 'failed', 'blocked');
  await expect('/status/404', { accept_status: [404] }, 'done', 'ok');
  await expect('/status/403', { accept_status: [403] }, 'failed', 'blocked');
  await expect('/slow?ms=3000', { wait: { timeout_ms: 300 } }, 'failed', 'timeout');
  const port = await closedPort();
  const job = await run(c, { url: `http://127.0.0.1:${port}/x` });
  assert.equal(job.status, 'failed');
  assert.equal(job.result.outcome, 'network');
});

test('AC-01.5 return: ["headers"] gives lowercased headers and no html; request headers and cookies reach the site', async () => {
  const s = await site();
  const c = await stack();
  const job = await run(c, { url: s.url + uniq('/echo'), return: ['headers', 'cookies'], request: { headers: { 'X-Custom': 'hello' }, cookies: [{ name: 'sid', value: 'abc' }] } });
  assert.equal(job.status, 'done');
  assert.equal('html' in job.result, false);
  assert.equal(job.result.headers['x-fixture'], 'yes');
  assert.ok(Object.keys(job.result.headers).every((k) => k === k.toLowerCase()));
  assert.deepEqual(job.result.cookies, [{ name: 'seen', value: '1' }]);
  const seen = await run(c, { url: s.url + uniq('/echo'), request: { headers: { 'X-Custom': 'hello', 'User-Agent': 'my-agent/1' }, cookies: [{ name: 'sid', value: 'abc' }] } });
  const echoed = JSON.parse(seen.result.html);
  assert.equal(echoed['x-custom'], 'hello');
  assert.equal(echoed['user-agent'], 'my-agent/1');
  assert.equal(echoed.cookie, 'sid=abc');
});

test('redirects are followed; a redirect into private space is refused (SSRF re-check on every hop)', async () => {
  const s = await site();
  const c = await stack();
  const job = await run(c, { url: s.url + uniq('/redirect/3') });
  assert.equal(job.status, 'done');
  assert.match(job.result.final_url, /\/static$/);
  const bad = await run(c, { url: s.url + uniq('/redirect-to?to=http://169.254.169.254/latest/meta-data/') });
  assert.equal(bad.result.outcome, 'refused');
  assert.equal(bad.attempts.length, 1);
});

test('AC-01.8 a 5 MB page goes worker → hub gzipped and comes back intact (sha256)', async () => {
  const s = await site();
  const c = await stack();
  const job = await run(c, { url: s.url + uniq('/big') });
  assert.equal(job.status, 'done');
  assert.equal(job.result.html.length, BIG_BYTES);
  const direct = await (await fetch(s.url + '/big')).text();
  assert.equal(createHash('sha256').update(job.result.html).digest('hex'), createHash('sha256').update(direct).digest('hex'));
});

test('AC-01.12 worker SSRF re-check: hub lets localhost pass, the worker refuses it; the site sees nothing; no retry', async () => {
  const s = await site();
  const c = await stack();
  const before = s.requests.length;
  const job = await run(c, { url: `http://localhost:${s.port}${uniq('/static')}`, retry: { count: 3 } });
  assert.equal(job.status, 'failed');
  assert.equal(job.result.outcome, 'refused');
  assert.equal(job.error.class, 'refused');
  assert.equal(job.attempts.length, 1);
  await sleep(300);
  assert.equal(s.requests.length, before);
});

test('AC-01.6 SIGKILL the worker mid-job: the lease expires, the job is queued again, a second worker finishes it', async () => {
  const s = await site();
  const c = await setup(dir(), { LEASE_MS: '2000', SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(c.hub);
  const w1 = await startWorker(c.hub.url, c.workerKey, { WORKER_NAME: 'w1', SSRF_ALLOW_HOSTS: '127.0.0.1' });
  workers.push(w1);
  const slowKey = `k${n + 1}`;
  const { id } = await (await c.submit({ url: s.url + uniq(`/slow?ms=30000&key=${slowKey}`), engine: 'http', wait: { timeout_ms: 60000 } })).json();
  await c.waitFor(id, (j) => j.status === 'running');
  // kill only once w1 is really inside the slow request: a kill before the first keyed hit would hand w2 the slow one
  for (let i = 0; i < 100 && !s.requests.some((r) => r.includes(`key=${slowKey}`)); i++) await sleep(50);
  assert.ok(s.requests.some((r) => r.includes(`key=${slowKey}`)), 'w1 never reached /slow');
  await w1.kill('SIGKILL');
  const t0 = Date.now();
  await c.waitFor(id, (j) => j.status === 'queued', 6000);
  assert.ok(Date.now() - t0 < 4500, `requeued after ${Date.now() - t0} ms`);
  const key2 = key(c.hub.dataDir, 'worker', 'w2').key!;
  workers.push(await startWorker(c.hub.url, key2, { WORKER_NAME: 'w2', SSRF_ALLOW_HOSTS: '127.0.0.1' }));
  const job = await c.wait(id, 10_000);
  assert.equal(job.status, 'done');
  assert.deepEqual(job.attempts.map((a: any) => [a.worker, a.outcome]), [['w1', 'lost'], ['w2', 'ok']]);
  assert.equal(job.result.worker, 'w2');
});

test('AC-01.9 result POSTs answered 502 (one lost on the way, one after it was applied): same attempt_id, one ok attempt', async () => {
  const s = await site();
  const c = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(c.hub);
  const proxy = await startFaultProxy(c.hub.url, ['after', 'drop']);
  closers.push(proxy.close);
  workers.push(await startWorker(proxy.url, c.workerKey, { WORKER_NAME: 'w1', SSRF_ALLOW_HOSTS: '127.0.0.1' }));
  const job = await run(c, { url: s.url + uniq('/static') });
  assert.equal(job.status, 'done');
  assert.equal(job.attempts.length, 1);
  assert.equal(job.attempts[0].outcome, 'ok');
  // the first POST was applied but its answer lost: the job is already done while the worker still retries
  for (let i = 0; i < 100 && proxy.resultPosts.length < 3; i++) await sleep(50);
  assert.equal(proxy.resultPosts.length, 3);
  assert.equal(new Set(proxy.resultPosts).size, 1);
});

test('worker renews its lease while a job outlasts LEASE_MS', async () => {
  const s = await site();
  const c = await stack({ LEASE_MS: '1200' });
  const job = await run(c, { url: s.url + uniq('/slow?ms=3000'), wait: { timeout_ms: 10000 } });
  assert.equal(job.status, 'done');
  assert.equal(job.attempts.length, 1);
});
