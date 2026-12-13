import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bind, ISO_UTC, setup, sleep, type Ctx } from './helpers/api.js';
import { key, rmDir, startHub, tempDir, type Hub } from './helpers/hub.js';

const dirs: string[] = [];
const hubs: Hub[] = [];
const dir = () => dirs[dirs.push(tempDir()) - 1];
let n = 0;
const url = (host = '127.0.0.1') => `http://${host}/p?n=${++n}`;
// Hub with 127.0.0.1 allowed (these tests never fetch anything: raw claims and results by hand).
const make = async (extra: Record<string, string> = {}): Promise<Ctx> => {
  const ctx = await setup(dir(), { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '200', ...extra });
  hubs.push(ctx.hub);
  return ctx;
};

after(async () => {
  await Promise.all(hubs.map((h) => h.stop()));
  dirs.forEach(rmDir);
});

test('AC-01.1 invalid jobs get 400 with field-level reasons', async () => {
  const c = await make({ SSRF_ALLOW_HOSTS: '' });
  const reject = async (spec: object, field: string) => {
    const res = await c.submit(spec);
    assert.equal(res.status, 400, JSON.stringify(spec).slice(0, 80));
    const body = await res.json();
    assert.ok(body.message.some((m: string) => m.startsWith(field)), `${field} in ${JSON.stringify(body.message)}`);
  };
  await reject({ engine: 'http' }, 'url');
  await reject({ url: 'ftp://example.com/x', engine: 'http' }, 'url');
  await reject({ url: 'http://user:pw@8.8.8.8/', engine: 'http' }, 'url');
  for (const host of ['10.0.0.1', '172.16.5.5', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '[::1]', '[fc00::1]', '[fe80::1]', '[::ffff:7f00:1]', 'localhost'])
    await reject({ url: `http://${host}/x`, engine: 'http' }, 'url');
  await reject({ url: 'http://8.8.8.8/', engine: 'http', script: '1' }, 'script');
  await reject({ url: 'http://8.8.8.8/', engine: 'http', browser: {} }, 'browser');
  await reject({ url: 'http://8.8.8.8/', engine: 'http', surprise: true }, '');
  await reject({ url: 'http://8.8.8.8/', script: 'x'.repeat(256 * 1024 + 1) }, 'script');
  await reject({ url: 'http://8.8.8.8/', engine: 'http', tags: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`t${i}`, 'v'])) }, 'tags');
  assert.equal((await c.submit({ url: 'http://8.8.8.8/', engine: 'http' })).status, 202);
});

test('AC-01.2 GET shows the stored spec with the defaults filled in; ids are ULIDs; timestamps are ISO UTC', async () => {
  const c = await make();
  const u = url();
  const a = await c.submit({ url: u, engine: 'http' });
  assert.equal(a.status, 202);
  const ticket = await a.json();
  assert.equal(ticket.status, 'queued');
  assert.match(ticket.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  const job = await (await c.get(ticket.id)).json();
  assert.equal(job.status, 'queued');
  assert.equal(job.result, null);
  assert.equal(job.error, null);
  assert.deepEqual(job.attempts, []);
  assert.match(job.created_at, ISO_UTC);
  assert.equal(job.finished_at, null);
  assert.equal(job.spec.url, u);
  assert.deepEqual(job.spec.retry, { count: 2, on: ['timeout', 'network', 'blocked', 'http_5xx'] });
  assert.deepEqual(job.spec.pacing, { gap_ms: [1000, 3000] });
  assert.deepEqual(job.spec.wait, { until: 'domcontentloaded', timeout_ms: 30000, selector: null, selector_timeout_ms: 10000 });
  assert.equal(job.spec.max_age_s, 86400);
  assert.deepEqual(job.spec.return, ['html']);
  // the same URL twice is two jobs, two ids (ids are never a hash of the URL)
  const again = await (await c.submit({ url: u, engine: 'http' })).json();
  assert.notEqual(again.id, ticket.id);
});

test('AC-01.3/01.14 claim → result: job done, every timestamp ISO UTC, worker name from the key, extras stored gzipped', async () => {
  const c = await make();
  const { id } = await (await c.submit({ url: url(), engine: 'http' })).json();
  const claim = await c.claim(1);
  assert.equal(claim.jobs.length, 1);
  assert.equal(claim.jobs[0].job.id, id);
  assert.equal(claim.jobs[0].job.spec.engine, 'http');
  assert.equal((await c.get(id).then((r) => r.json())).status, 'running');
  assert.deepEqual(await c.result(claim.jobs[0].attempt_id), { applied: true });
  const job = await (await c.get(id)).json();
  assert.equal(job.status, 'done');
  assert.equal(job.result.outcome, 'ok');
  assert.equal(job.result.html, '<p>x</p>');
  assert.equal(job.result.worker, 'w1');
  assert.match(job.result.scraped_at, ISO_UTC);
  assert.match(job.finished_at, ISO_UTC);
  assert.ok(job.result.timings.queue_ms >= 0);
  assert.equal(job.attempts.length, 1);
  const extras = readdirSync(join(c.hub.dataDir, 'extras'));
  assert.deepEqual(extras.map((f) => f.endsWith('.json.gz')), [true]);
  // a locale-formatted date is refused on the wire
  const next = await (await c.submit({ url: url(), engine: 'http' })).json();
  const att = (await c.claim(1)).jobs[0];
  const bad = await c.post('/v1/worker/result', { attempt_id: att.attempt_id, outcome: 'ok', scraped_at: '7/30/2026, 5:16:36 PM' });
  assert.equal(bad.status, 400);
  assert.equal((await (await c.get(next.id)).json()).status, 'running');
});

test('dispatch v0: oldest first, only engines the worker declares, never more than free', async () => {
  const c = await make();
  const browser = await (await c.submit({ url: url(), engine: 'browser' })).json();
  const h1 = await (await c.submit({ url: url(), engine: 'http' })).json();
  const h2 = await (await c.submit({ url: url(), engine: 'http' })).json();
  const h3 = await (await c.submit({ url: url(), engine: 'http' })).json();
  assert.deepEqual((await c.claim(0)).jobs, []);
  assert.deepEqual((await c.claim(1, [])).jobs, []);
  const first = await c.claim(2, ['http']);
  assert.deepEqual(first.jobs.map((j) => j.job.id), [h1.id, h2.id]);
  const rest = await c.claim(5, ['http', 'browser']);
  assert.deepEqual(rest.jobs.map((j) => j.job.id), [browser.id, h3.id]);
  assert.deepEqual((await c.claim(5, ['http', 'browser'])).jobs, []);
});

test('AC-01.7 the same result twice → applied:false, job unchanged; a stale attempt after re-dispatch → applied:false', async () => {
  const c = await make({ LEASE_MS: '800' });
  const { id } = await (await c.submit({ url: url(), engine: 'http' })).json();
  const a1 = (await c.claim(1)).jobs[0].attempt_id;
  assert.deepEqual(await c.result(a1), { applied: true });
  const before = await (await c.get(id)).json();
  assert.deepEqual(await c.result(a1, { outcome: 'blocked', html: '<p>other</p>' }), { applied: false });
  assert.deepEqual(await (await c.get(id)).json(), before);
  assert.deepEqual(await c.result('01NOSUCHATTEMPT0000000000'), { applied: false });

  // lease expires → job back in the queue → a second attempt; the first one's late result changes nothing
  const second = await (await c.submit({ url: url(), engine: 'http' })).json();
  const old = (await c.claim(1)).jobs[0].attempt_id;
  await c.waitFor(second.id, (j) => j.status === 'queued', 5000);
  assert.deepEqual(await c.result(old), { applied: false }, 'result for a lost attempt');
  const fresh = (await c.claim(1)).jobs[0];
  assert.equal(fresh.job.id, second.id);
  assert.notEqual(fresh.attempt_id, old);
  assert.deepEqual(await c.result(old), { applied: false }, 'result for an attempt that was re-dispatched');
  assert.equal((await (await c.get(second.id)).json()).status, 'running');
  assert.deepEqual(await c.result(fresh.attempt_id), { applied: true });
  const job = await (await c.get(second.id)).json();
  assert.deepEqual(job.attempts.map((a: any) => a.outcome), ['lost', 'ok']);
});

test('AC-01.7 a worker cannot post a result for another worker\'s attempt', async () => {
  const c = await make();
  const other = key(c.hub.dataDir, 'worker', 'w2').key!;
  await c.submit({ url: url(), engine: 'http' });
  const att = (await c.claim(1)).jobs[0].attempt_id;
  const res = await c.post('/v1/worker/result', { attempt_id: att, outcome: 'ok', scraped_at: new Date().toISOString() }, { key: other });
  assert.deepEqual(await res.json(), { applied: false });
});

test('AC-01.8 a 5 MB html result posted gzipped is stored and returned intact', async () => {
  const c = await make();
  const { id } = await (await c.submit({ url: url(), engine: 'http' })).json();
  const att = (await c.claim(1)).jobs[0].attempt_id;
  const html = randomBytes(3.75 * 1024 * 1024).toString('base64'); // 5 MB of text, poorly compressible
  assert.equal(html.length, 5 * 1024 * 1024);
  assert.deepEqual(await c.result(att, { html }), { applied: true });
  const job = await (await c.get(id)).json();
  assert.equal(createHash('sha256').update(job.result.html).digest('hex'), createHash('sha256').update(html).digest('hex'));
});

test('lease renewal keeps a job running past LEASE_MS; without it the job comes back with the attempt lost', async () => {
  const c = await make({ LEASE_MS: '900' });
  const { id } = await (await c.submit({ url: url(), engine: 'http' })).json();
  const att = (await c.claim(1)).jobs[0].attempt_id;
  for (let i = 0; i < 6; i++) {
    await sleep(350);
    assert.deepEqual(await (await c.post('/v1/worker/lease', { attempt_ids: [att] })).json(), { renewed: [att] });
  }
  assert.equal((await (await c.get(id)).json()).status, 'running'); // 2.1 s > LEASE_MS
  const job = await c.waitFor(id, (j) => j.status === 'queued', 5000);
  assert.equal(job.attempts[0].outcome, 'lost');
  assert.deepEqual(await (await c.post('/v1/worker/lease', { attempt_ids: [att] })).json(), { renewed: [] });
});

test('AC-01.10 DELETE: queued → cancelled and never dispatched; running or finished → 409', async () => {
  const c = await make();
  const q = await (await c.submit({ url: url(), engine: 'http' })).json();
  const del = await c.del(q.id);
  assert.equal(del.status, 200);
  assert.equal((await (await c.get(q.id)).json()).status, 'cancelled');
  assert.deepEqual((await c.claim(5)).jobs, []);
  assert.equal((await c.del(q.id)).status, 409);

  const r = await (await c.submit({ url: url(), engine: 'http' })).json();
  const att = (await c.claim(1)).jobs[0].attempt_id;
  assert.equal((await c.del(r.id)).status, 409);
  assert.equal((await (await c.get(r.id)).json()).status, 'running');
  await c.result(att);
  assert.equal((await c.del(r.id)).status, 409);
  assert.equal((await (await c.get(r.id)).json()).status, 'done');
});

test('AC-01.11 key kinds, unknown ids and other clients\' jobs', async () => {
  const c = await make();
  const other = key(c.hub.dataDir, 'client', 'other').key!;
  const { id } = await (await c.submit({ url: url(), engine: 'http' })).json();
  const body = { free: 1, labels: ['http'], version: 'x' };
  assert.equal((await c.post('/v1/worker/claim', body, { key: c.clientKey })).status, 403);
  assert.equal((await c.post('/v1/worker/claim', body, { key: 'nope' })).status, 401);
  assert.equal((await fetch(c.hub.url + '/v1/worker/claim', { method: 'POST' })).status, 401);
  assert.equal((await c.get(id, c.workerKey)).status, 403);
  assert.equal((await c.submit({ url: url(), engine: 'http' }, c.workerKey)).status, 403);
  assert.equal((await c.del(id, c.workerKey)).status, 403);
  assert.equal((await c.get(id, 'nope')).status, 401);
  assert.equal((await c.get('01ARZ3NDEKTSV4RRFFQ69G5FAV')).status, 404);
  assert.equal((await c.get('not-a-ulid')).status, 404);
  assert.equal((await c.get(id, other)).status, 404);
  assert.equal((await c.del(id, other)).status, 404);
  assert.equal((await c.get(id)).status, 200);
});

test('AC-01.13 hub killed (SIGKILL) with one job queued and one running: nothing is lost', async () => {
  const d = dir();
  const h1 = await startHub(d, { LEASE_MS: '1500', SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(h1);
  const c1 = bind(h1, d);
  const a = await (await c1.submit({ url: url(), engine: 'http' })).json();
  const b = await (await c1.submit({ url: url(), engine: 'http' })).json();
  const running = (await c1.claim(1)).jobs[0];
  assert.equal(running.job.id, a.id);
  process.kill(h1.pid, 'SIGKILL');
  await h1.stop();

  const h2 = await startHub(d, { LEASE_MS: '1500', SSRF_ALLOW_HOSTS: '127.0.0.1' });
  hubs.push(h2);
  const get = (id: string) => fetch(`${h2.url}/v1/jobs/${id}`, { headers: { authorization: `Bearer ${c1.clientKey}` } }).then((r) => r.json());
  const post = (path: string, body: object) => fetch(h2.url + path, { method: 'POST', headers: { authorization: `Bearer ${c1.workerKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  assert.ok(['running', 'queued'].includes((await get(a.id)).status));
  const claimed = new Map<string, string>();
  const end = Date.now() + 8000;
  while (claimed.size < 2 && Date.now() < end) {
    const r = await post('/v1/worker/claim', { free: 1, labels: ['http'], version: 'x' });
    for (const j of r.jobs) claimed.set(j.job.id, j.attempt_id);
    await sleep(100);
  }
  assert.deepEqual([...claimed.keys()].sort(), [a.id, b.id].sort());
  // the dead hub's attempt on the first job is lost, a second one ran
  assert.notEqual(claimed.get(a.id), running.attempt_id);
  for (const [, att] of claimed) {
    await post('/v1/worker/result', { attempt_id: att, outcome: 'ok', http_status: 200, scraped_at: new Date().toISOString(), html: '' });
  }
  const done = await get(a.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.attempts.map((x: any) => x.outcome), ['lost', 'ok']);
  assert.equal((await get(b.id)).status, 'done');
});
