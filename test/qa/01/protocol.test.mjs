// QA slice 01: AC-01.7 (idempotent results), AC-01.8 (5 MB gzip result), lease route, result validation. Raw worker protocol, no real worker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { startHub, mkKey, api, spec, sleep, sha256, cleanup, MARKER } from './harness.mjs';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
let hub, C, W1, W2;
before(async () => {
  hub = await startHub({ env: { LEASE_MS: '1500', CLAIM_HOLD_MS: '300' } });
  C = api(hub.url, mkKey(hub, 'client', 'c'));
  W1 = api(hub.url, mkKey(hub, 'worker', 'w1'));
  W2 = api(hub.url, mkKey(hub, 'worker', 'w2'));
});
after(async () => { await hub.stop(); cleanup(); });

const url = (i) => `http://93.184.216.34/p${i}`;
let seq = 0;
const claim = async (W, free = 1) => (await W.call('POST', '/v1/worker/claim', { free, labels: ['http'], version: 'qa' })).json;
const result = (id, extra = {}) => ({ attempt_id: id, outcome: 'ok', http_status: 200, final_url: 'http://93.184.216.34/x', scraped_at: new Date().toISOString(), html: `<p>${MARKER}</p>`, ...extra });
const gz = (W, body) => W.call('POST', '/v1/worker/result', gzipSync(JSON.stringify(body)), { 'content-encoding': 'gzip' });
// each test submits its own job and claims it; earlier tests leave nothing queued
const submitAndClaim = async (W) => {
  const id = (await C.submit(spec(url(++seq)))).json.id;
  const c = await claim(W);
  assert.equal(c.jobs.length, 1, JSON.stringify(c));
  assert.equal(c.jobs[0].job.id, id, 'oldest queued job is dispatched');
  return { id, attempt: c.jobs[0].attempt_id, spec: c.jobs[0].job.spec };
};

test('claim: returns attempt + the job spec with defaults; job is running; empty claim answers at once', async () => {
  const t0 = Date.now();
  assert.deepEqual((await claim(W1)).jobs, [], 'nothing queued');
  assert.ok(Date.now() - t0 < 1000, 'empty claim returns at the (small) CLAIM_HOLD_MS, not 25 s');
  const { id, attempt, spec: s } = await submitAndClaim(W1);
  assert.equal(s.url, url(seq));
  assert.equal(s.engine, 'http');
  assert.deepEqual(s.return, ['html']);
  assert.equal((await C.get(id)).json.status, 'running');
  const att = (await C.get(id)).json.attempts;
  assert.equal(att.length, 1);
  assert.equal(att[0].worker, 'w1');
  assert.equal(att[0].outcome, null);
  // labels gate dispatch: a worker with only 'browser' gets no http job
  const id2 = (await C.submit(spec(url(++seq)))).json.id;
  const none = await W2.call('POST', '/v1/worker/claim', { free: 3, labels: ['browser'], version: 'qa' });
  assert.deepEqual(none.json.jobs, []);
  const none2 = await W2.call('POST', '/v1/worker/claim', { free: 0, labels: ['http'], version: 'qa' });
  assert.deepEqual(none2.json.jobs, [], 'free 0 gets nothing');
  const got = await claim(W2, 3);
  assert.equal(got.jobs[0].job.id, id2);
  assert.ok(got.jobs.length === 1);
  // finish both so later tests start clean
  await W1.call('POST', '/v1/worker/result', result(attempt));
  await W2.call('POST', '/v1/worker/result', result(got.jobs[0].attempt_id));
});

test('claim: oldest first, up to free', async () => {
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await C.submit(spec(url(++seq)))).json.id);
  const c = await claim(W1, 3);
  assert.deepEqual(c.jobs.map((j) => j.job.id), ids.slice(0, 3));
  const rest = await claim(W2, 3);
  assert.deepEqual(rest.jobs.map((j) => j.job.id), ids.slice(3));
  for (const j of [...c.jobs, ...rest.jobs]) await (j === rest.jobs[0] ? W2 : W1).call('POST', '/v1/worker/result', result(j.attempt_id));
});

test('AC-01.7 the same result posted twice → second is { applied: false }, job unchanged', async () => {
  const { id, attempt } = await submitAndClaim(W1);
  const first = await W1.call('POST', '/v1/worker/result', result(attempt, { html: '<p>first</p>' }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { applied: true });
  const snap = (await C.get(id)).json;
  assert.equal(snap.status, 'done');
  assert.equal(snap.result.html, '<p>first</p>');
  const second = await W1.call('POST', '/v1/worker/result', result(attempt, { html: '<p>second</p>', outcome: 'http_5xx', http_status: 500 }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, { applied: false });
  const after = (await C.get(id)).json;
  assert.deepEqual(after, snap, 'nothing changed');
  // gzip repeat as well
  const third = await gz(W1, result(attempt));
  assert.deepEqual(third.json, { applied: false });
  assert.deepEqual((await C.get(id)).json, snap);
});

test('AC-01.7 unknown attempt, other worker\'s attempt → { applied: false } and nothing changes', async () => {
  const unknown = await W1.call('POST', '/v1/worker/result', result('01HZZZZZZZZZZZZZZZZZZZZZZZ'));
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.json, { applied: false });
  const { id, attempt } = await submitAndClaim(W1);
  const foreign = await W2.call('POST', '/v1/worker/result', result(attempt));
  assert.equal(foreign.status, 200);
  assert.deepEqual(foreign.json, { applied: false }, 'a worker cannot finish another worker\'s attempt');
  assert.equal((await C.get(id)).json.status, 'running');
  assert.deepEqual((await W1.call('POST', '/v1/worker/result', result(attempt))).json, { applied: true });
});

test('AC-01.7 a result for an expired attempt that was re-dispatched → { applied: false }; the new attempt wins', async () => {
  const { id, attempt: a1 } = await submitAndClaim(W1);
  // lease is 1000 ms and nobody renews it: the sweeper puts the job back
  const j = await C.until(id, ['queued'], 6000);
  assert.deepEqual(j.attempts.map((a) => a.outcome), ['lost']);
  const c2 = await claim(W2);
  assert.equal(c2.jobs[0].job.id, id);
  const a2 = c2.jobs[0].attempt_id;
  assert.notEqual(a1, a2);
  // late result from the first attempt (same worker, and from the new worker) → ignored
  for (const W of [W1, W2]) {
    const late = await W.call('POST', '/v1/worker/result', result(a1, { html: '<p>stale</p>' }));
    assert.equal(late.status, 200);
    assert.deepEqual(late.json, { applied: false });
  }
  const mid = (await C.get(id)).json;
  assert.equal(mid.status, 'running');
  assert.equal(mid.result, null);
  assert.deepEqual(mid.attempts.map((a) => a.outcome), ['lost', null]);
  // the live attempt still applies
  assert.deepEqual((await W2.call('POST', '/v1/worker/result', result(a2, { html: '<p>fresh</p>' }))).json, { applied: true });
  const fin = (await C.get(id)).json;
  assert.equal(fin.status, 'done');
  assert.equal(fin.result.html, '<p>fresh</p>');
  assert.deepEqual(fin.attempts.map((a) => a.outcome), ['lost', 'ok']);
  // stale one more time after completion
  assert.deepEqual((await W1.call('POST', '/v1/worker/result', result(a1))).json, { applied: false });
  assert.equal((await C.get(id)).json.result.html, '<p>fresh</p>');
});

test('AC-01.7 a lost attempt whose lease expired but job NOT yet re-dispatched is also not applied', async () => {
  const { id, attempt } = await submitAndClaim(W1);
  await C.until(id, ['queued'], 6000);
  const late = await W1.call('POST', '/v1/worker/result', result(attempt));
  assert.deepEqual(late.json, { applied: false });
  const j = (await C.get(id)).json;
  assert.equal(j.status, 'queued');
  assert.equal(j.result, null);
  // and it dispatches again normally
  const c = await claim(W1);
  assert.equal(c.jobs[0].job.id, id);
  await W1.call('POST', '/v1/worker/result', result(c.jobs[0].attempt_id));
});

test('lease route renews live attempts only and keeps a job running past LEASE_MS', async () => {
  const { id, attempt } = await submitAndClaim(W1);
  for (let i = 0; i < 6; i++) {
    await sleep(400);
    const r = await W1.call('POST', '/v1/worker/lease', { attempt_ids: [attempt, '01HZZZZZZZZZZZZZZZZZZZZZZZ'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.renewed, [attempt]);
  }
  assert.equal((await C.get(id)).json.status, 'running', 'still running after 2.4 s with a 1.5 s lease');
  const foreign = await W2.call('POST', '/v1/worker/lease', { attempt_ids: [attempt] });
  assert.deepEqual(foreign.json.renewed, [], 'another worker cannot renew it');
  await W1.call('POST', '/v1/worker/result', result(attempt));
  const done = await W1.call('POST', '/v1/worker/lease', { attempt_ids: [attempt] });
  assert.deepEqual(done.json.renewed, [], 'a finished attempt is not renewed');
});

// AC-01.8 runs on its own hub with a long lease: building and posting 5 MB must not race the 1.5 s lease of the shared hub,
// and a failure here cannot leave a lost / re-queued job behind for the other tests' submitAndClaim.
const bigHub = async (fn) => {
  const h = await startHub({ env: { LEASE_MS: '60000', CLAIM_HOLD_MS: '300' } });
  try {
    const c = api(h.url, mkKey(h, 'client', 'c'));
    const w = api(h.url, mkKey(h, 'worker', 'w'));
    const id = (await c.submit(spec(url(++seq)))).json.id;
    const got = await claim(w);
    assert.equal(got.jobs[0].job.id, id);
    await fn({ c, w, id, attempt: got.jobs[0].attempt_id });
  } finally {
    await h.stop();
  }
};

test('AC-01.8 a 5 MB html result posted gzipped is stored and returned intact (sha256)', async () => {
  let html = '';
  let x = 12345;
  while (html.length < 5 * 1024 * 1024) { x = (x * 1103515245 + 12345) & 0x7fffffff; html += x.toString(36); }
  html = html.slice(0, 5 * 1024 * 1024) + 'é✓';
  await bigHub(async ({ c, w, id, attempt }) => {
    const body = JSON.stringify(result(attempt, { html }));
    const wire = gzipSync(body);
    assert.ok(wire.length < body.length);
    const r = await w.call('POST', '/v1/worker/result', wire, { 'content-encoding': 'gzip' });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(r.json, { applied: true });
    const j = (await c.get(id)).json;
    assert.equal(j.status, 'done');
    assert.equal(sha256(j.result.html), sha256(html));
    assert.equal(j.result.html.length, html.length);
  });
});

test('AC-01.8 a 5 MB result posted plain (not gzipped) also works', async () => {
  const html = 'x'.repeat(5 * 1024 * 1024);
  await bigHub(async ({ c, w, id, attempt }) => {
    const r = await w.call('POST', '/v1/worker/result', result(attempt, { html }));
    assert.deepEqual(r.json, { applied: true });
    assert.equal(sha256((await c.get(id)).json.result.html), sha256(html));
  });
});

test('result validation: bad bodies are 400 and change nothing; non-ISO scraped_at is refused', async () => {
  const { id, attempt } = await submitAndClaim(W1);
  for (const [label, body] of [
    ['missing attempt_id', { outcome: 'ok', scraped_at: new Date().toISOString() }],
    ['unknown outcome', result(attempt, { outcome: 'great' })],
    ['server-only outcome', result(attempt, { outcome: 'cancelled' })],
    ['unknown field', result(attempt, { bogus: 1 })],
    ['locale date', result(attempt, { scraped_at: '13/12/2026, 10:00:00' })],
    ['date with offset', result(attempt, { scraped_at: '2026-12-13T10:00:00+01:00' })],
    ['date string', result(attempt, { scraped_at: 'Sun Dec 13 2026 10:00:00 GMT+0100' })],
  ]) {
    const r = await W1.call('POST', '/v1/worker/result', body);
    assert.equal(r.status, 400, `${label}: ${r.status} ${r.text.slice(0, 150)}`);
  }
  const bad = await W1.call('POST', '/v1/worker/result', Buffer.from('not gzip at all'), { 'content-encoding': 'gzip' });
  assert.ok(bad.status >= 400 && bad.status < 500, `bad gzip → ${bad.status}`);
  assert.equal((await C.get(id)).json.status, 'running', 'job untouched by bad posts');
  assert.deepEqual((await W1.call('POST', '/v1/worker/result', result(attempt, { outcome: 'http_5xx', http_status: 500, html: undefined, error: 'HTTP 500' }))).json, { applied: true });
  const j = (await C.get(id)).json;
  assert.equal(j.status, 'failed');
  assert.equal(j.result.outcome, 'http_5xx');
  assert.equal(j.error.class, 'http_5xx');
  assert.match(j.result.scraped_at, ISO);
});

test('result extras: headers / html stored and returned inline; unrequested extras absent', async () => {
  const { id, attempt } = await submitAndClaim(W1);
  await W1.call('POST', '/v1/worker/result', result(attempt, { html: undefined, headers: { 'x-a': '1' } }));
  const j = (await C.get(id)).json;
  assert.deepEqual(j.result.headers, { 'x-a': '1' });
  assert.equal(j.result.html, undefined);
  const { readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  assert.ok(readdirSync(join(hub.dataDir, 'extras')).some((f) => f.endsWith('.gz')), 'extras stored gzipped under DATA_DIR/extras');
});
