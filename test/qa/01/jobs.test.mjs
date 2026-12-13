// QA slice 01: AC-01.3, 01.4, 01.5, 01.8 (real page), 01.10, 01.14, concurrency. Hub + worker (SLOTS=2) + own fixture.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, startWorker, startSite, closedPort, mkKey, api, spec, uniq, sleep, cleanup, MARKER } from './harness.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
let hub, site, A, worker;
before(async () => {
  site = await startSite();
  hub = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '300', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', TZ: 'Europe/Berlin' } });
  A = api(hub.url, mkKey(hub, 'client', 'alpha'));
  worker = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'qa-worker-1'), name: 'qa-worker-1', slots: 2, env: { LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', TZ: 'Europe/Berlin' } });
});
after(async () => { await worker.stop(); await hub.stop(); await site.close(); cleanup(); });

const run = async (path, extra = {}) => {
  const r = await A.submit(spec(uniq(site.url + path), extra));
  assert.equal(r.status, 202, r.text);
  return A.until(r.json.id);
};

test('AC-01.3 happy path: 202, done within 5 s with the full result shape', async () => {
  const t0 = Date.now();
  const r = await A.submit(spec(uniq(site.url + '/static'))); // slice 05: a default 1-3 s gap here would hold the next test's first job
  assert.equal(r.status, 202);
  assert.deepEqual(Object.keys(r.json).sort(), ['id', 'status']);
  assert.equal(r.json.status, 'queued');
  const j = await A.until(r.json.id, ['done', 'failed'], 5000);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(j.status, 'done');
  assert.equal(j.result.outcome, 'ok');
  assert.equal(j.result.http_status, 200);
  assert.ok(j.result.html.includes(MARKER));
  assert.match(j.result.final_url, /\/static\?n=\d+$/);
  assert.match(j.result.scraped_at, ISO);
  assert.ok(j.result.timings.total_ms > 0, JSON.stringify(j.result.timings));
  assert.equal(j.result.worker, 'qa-worker-1');
  assert.equal(j.attempts.length, 1);
  assert.equal(j.attempts[0].n, 1);
  assert.equal(j.attempts[0].outcome, 'ok');
  assert.equal(j.attempts[0].worker, 'qa-worker-1');
  assert.match(j.created_at, ISO);
  assert.match(j.finished_at, ISO);
  assert.equal(j.error, null);
});

test('AC-01.3 two slots work in parallel (two 1.2 s pages finish together)', async () => {
  const t0 = Date.now();
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await A.submit(spec(uniq(site.url + '/slow?ms=1200')))).json.id);
  await Promise.all(ids.map((id) => A.until(id)));
  const took = Date.now() - t0;
  assert.ok(took < 2300, `two slots should overlap, took ${took} ms`);
});

test('AC-01.4 classification on the fixture', async () => {
  const cases = [
    ['/status/404', {}, 'failed', 'http_4xx', 404],
    ['/status/410', {}, 'failed', 'http_4xx', 410],
    ['/status/500', {}, 'failed', 'http_5xx', 500],
    ['/status/503', {}, 'failed', 'http_5xx', 503],
    ['/status/403', {}, 'failed', 'blocked', 403],
    ['/status/401', {}, 'failed', 'blocked', 401],
    ['/status/402', {}, 'failed', 'blocked', 402],
    // 407 is block-shaped in the spec, but node's fetch throws on any 407 (see verdict note), so it is not asserted here
    ['/status/429', {}, 'failed', 'blocked', 429],
    ['/challenge', {}, 'failed', 'blocked', 200],
    ['/challenge?status=403', {}, 'failed', 'blocked', 403],
    ['/challenge?status=503', {}, 'failed', 'blocked', 503],
    ['/challenge', { accept_status: [200] }, 'failed', 'blocked', 200],
    ['/status/404', { accept_status: [404] }, 'done', 'ok', 404],
    ['/status/404', { accept_status: ['4xx'] }, 'done', 'ok', 404],
    ['/status/500', { accept_status: ['5xx'] }, 'done', 'ok', 500],
    ['/status/403', { accept_status: [403] }, 'failed', 'blocked', 403],
    ['/status/403', { accept_status: ['4xx'] }, 'failed', 'blocked', 403],
    ['/status/429', { accept_status: [429, '2xx'] }, 'failed', 'blocked', 429],
    ['/status/404', { accept_status: [500] }, 'failed', 'http_4xx', 404],
    ['/static', {}, 'done', 'ok', 200],
    ['/redirect-to?to=/static', {}, 'done', 'ok', 200],
  ];
  const jobs = await Promise.all(cases.map(async ([path, extra]) => run(path, extra)));
  cases.forEach(([path, extra, status, outcome, http], i) => {
    const j = jobs[i];
    const label = `${path} ${JSON.stringify(extra)}`;
    assert.equal(j.status, status, label);
    assert.equal(j.result.outcome, outcome, label);
    assert.equal(j.result.http_status, http, label);
    assert.equal(j.attempts.length, 1, label + ' attempts');
    assert.equal(j.attempts[0].outcome, outcome, label + ' attempt outcome');
    if (status === 'failed') assert.equal(j.error.class, outcome, label + ' error class');
  });
  const redir = jobs[cases.length - 1];
  assert.match(redir.result.final_url, /\/static\?n=\d+$|\/static$/, 'redirect followed to final_url');
});

test('AC-01.4 /slow beyond wait.timeout_ms → timeout; closed port → network', async () => {
  const t0 = Date.now();
  const j = await run('/slow?ms=6000', { wait: { timeout_ms: 600 } });
  assert.equal(j.status, 'failed');
  assert.equal(j.result.outcome, 'timeout');
  assert.equal(j.error.class, 'timeout');
  assert.ok(Date.now() - t0 < 4000, 'timeout fired near wait.timeout_ms');
  assert.equal(j.attempts[0].outcome, 'timeout');

  const port = await closedPort();
  const r = await A.submit(spec(`http://127.0.0.1:${port}/x`));
  const n = await A.until(r.json.id);
  assert.equal(n.status, 'failed');
  assert.equal(n.result.outcome, 'network');
  assert.equal(n.error.class, 'network');

  // DNS failure also network (allow-listed host that does not exist would be refused by hub DNS; use a closed port with another path)
  const n2 = await A.until((await A.submit(spec(`http://127.0.0.1:${port}/y`))).json.id);
  assert.equal(n2.result.outcome, 'network');
});

test('AC-01.5 no script → html; return ["headers"] → lowercased headers and no html', async () => {
  const d = await run('/echo');
  assert.equal(d.status, 'done');
  assert.ok(typeof d.result.html === 'string' && d.result.html.length > 0);
  assert.equal(d.result.headers, undefined);

  const h = await run('/echo', { return: ['headers'] });
  assert.equal(h.status, 'done');
  assert.equal(h.result.html, undefined, 'no html when only headers asked');
  assert.ok(h.result.headers && typeof h.result.headers === 'object');
  for (const k of Object.keys(h.result.headers)) assert.equal(k, k.toLowerCase(), k);
  assert.equal(h.result.headers['x-mixed-case'], 'Yes');
  assert.match(h.result.headers['content-type'], /json/);

  const both = await run('/echo', { return: ['html', 'headers'] });
  assert.ok(both.result.html && both.result.headers);
});

test('AC-01.5 request headers, cookies and user agent reach the site', async () => {
  const j = await run('/echo', { request: { headers: { 'X-Custom': 'abc', 'User-Agent': 'QA-UA/1' }, cookies: [{ name: 'sid', value: '42' }] } });
  assert.equal(j.status, 'done');
  const echoed = JSON.parse(j.result.html);
  assert.equal(echoed['x-custom'], 'abc');
  assert.equal(echoed['user-agent'], 'QA-UA/1');
  assert.match(echoed.cookie, /sid=42/);
});

test('AC-01.8 a real 5 MB page comes back through the worker intact (sha256)', async () => {
  const j = await run('/big', { wait: { timeout_ms: 30000 } });
  assert.equal(j.status, 'done');
  assert.equal(Buffer.byteLength(j.result.html), site.bigBytes);
  const { sha256 } = await import('./harness.mjs');
  assert.equal(sha256(j.result.html), site.bigSha);
});

test('AC-01.10 cancel: queued → cancelled and never dispatched; running / finished → 409', async () => {
  // a second hub without worker so the job stays queued deterministically
  const hub2 = await startHub({ env: { SSRF_ALLOW_HOSTS: '127.0.0.1', CLAIM_HOLD_MS: '300' } });
  try {
    const C = api(hub2.url, mkKey(hub2, 'client', 'c'));
    const wkey = mkKey(hub2, 'worker', 'late');
    const q = await C.submit(spec(uniq(site.url + '/static')));
    const d = await C.del(q.json.id);
    assert.equal(d.status, 200, d.text);
    assert.equal(d.json.status, 'cancelled');
    assert.equal((await C.get(q.json.id)).json.status, 'cancelled');
    assert.equal((await C.del(q.json.id)).status, 409, 'cancelling twice');
    const before = site.hits('/static');
    const W = api(hub2.url, wkey);
    const claim = await W.call('POST', '/v1/worker/claim', { free: 5, labels: ['http'], version: 'qa' });
    assert.equal(claim.status, 200);
    assert.deepEqual(claim.json.jobs, [], 'cancelled job is not dispatched');
    assert.equal(site.hits('/static'), before);
    const g = (await C.get(q.json.id)).json;
    assert.equal(g.status, 'cancelled');
    assert.deepEqual(g.attempts, []);
  } finally { await hub2.stop(); }

  // running → 409 (real worker, slow page)
  const r = await A.submit(spec(uniq(site.url + '/slow?ms=2000')));
  await A.until(r.json.id, ['running']);
  const d = await A.del(r.json.id);
  assert.equal(d.status, 409, d.text);
  const fin = await A.until(r.json.id);
  assert.equal(fin.status, 'done', 'a 409 delete leaves the job running to completion');
  assert.equal((await A.del(r.json.id)).status, 409, 'finished → 409');
  assert.equal((await A.get(r.json.id)).json.status, 'done');
});

test('AC-01.14 every timestamp on the wire is ISO 8601 UTC, also with a de_DE locale and Berlin TZ', async () => {
  const j = await run('/static');
  const seen = [];
  const walk = (o, path = '') => {
    if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (o && typeof o === 'object') return Object.entries(o).forEach(([k, v]) => walk(v, `${path}.${k}`));
    if (typeof o === 'string' && /(_at$|^created|^finished|^scraped|^started)/.test(path.split('.').pop())) seen.push([path, o]);
  };
  walk(j);
  assert.ok(seen.length >= 3, JSON.stringify(seen));
  for (const [p, v] of seen) assert.match(v, ISO, p);
  // the claim response (worker side) also carries no locale dates: manual claim on a fresh job
  const hub3 = await startHub({ env: { LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', TZ: 'Asia/Tokyo' } });
  try {
    const C = api(hub3.url, mkKey(hub3, 'client', 'c'));
    const W = api(hub3.url, mkKey(hub3, 'worker', 'w'));
    const id = (await C.submit(spec('http://93.184.216.34/'))).json.id;
    const claim = await W.call('POST', '/v1/worker/claim', { free: 1, labels: ['http'], version: 'v' });
    for (const s of JSON.stringify(claim.json).match(/"[^"]*\d{1,4}[-./]\d{1,2}[-./]\d{1,4}[^"]*"/g) ?? []) assert.match(JSON.parse(s), ISO, s);
    const running = (await C.get(id)).json;
    for (const k of ['created_at', 'finished_at']) if (running[k] !== null) assert.match(running[k], ISO);
    assert.match(running.created_at, ISO);
  } finally { await hub3.stop(); }
});

test('concurrency: 30 jobs over 2 slots, each fetched exactly once with exactly one attempt', async () => {
  const urls = Array.from({ length: 30 }, (_, i) => `${site.url}/static?c=${i}`);
  const ids = await Promise.all(urls.map(async (u) => (await A.submit(spec(u))).json.id));
  assert.equal(new Set(ids).size, 30);
  const done = await Promise.all(ids.map((id) => A.until(id, ['done', 'failed'], 30000)));
  for (const j of done) { assert.equal(j.status, 'done'); assert.equal(j.attempts.length, 1); }
  for (let i = 0; i < 30; i++) assert.equal(site.requests.filter((r) => r === `GET /static?c=${i}`).length, 1, `url ${i} fetched once`);
});

test('two jobs with the identical url both finish with their own id', async () => {
  const u = site.url + '/static?same=1';
  const a = (await A.submit(spec(u))).json.id;
  const b = (await A.submit(spec(u))).json.id;
  assert.notEqual(a, b);
  const [ja, jb] = await Promise.all([A.until(a), A.until(b)]);
  assert.equal(ja.status, 'done');
  assert.equal(jb.status, 'done');
});

test('concurrency: two workers racing over 24 jobs never double-dispatch (one attempt, one fetch per job)', async () => {
  const w2 = startWorker({ hubUrl: hub.url, key: mkKey(hub, 'worker', 'qa-worker-2'), name: 'qa-worker-2', slots: 3 });
  try {
    const ids = await Promise.all(Array.from({ length: 24 }, async (_, i) => (await A.submit(spec(`${site.url}/slow?ms=150&race2=${i}`))).json.id));
    const done = await Promise.all(ids.map((id) => A.until(id, ['done', 'failed'], 30000)));
    for (const j of done) { assert.equal(j.status, 'done'); assert.equal(j.attempts.length, 1); }
    for (let i = 0; i < 24; i++) assert.equal(site.requests.filter((r) => r.endsWith(`race2=${i}`)).length, 1, `job ${i} fetched once`);
    assert.ok(new Set(done.map((j) => j.result.worker)).size >= 1);
  } finally { await w2.stop(); }
});
