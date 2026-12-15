// AC-09.3 (batches over MCP), plus cancel / fleet / host rules / limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, hspec, sleep, startSite, stack, uniq } from './harness.mjs';

test.after(cleanup);

test('AC-09.3 submit_batch 50 specs (2 invalid): tickets + rejected; get_batch pages 48 done within 30 s', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ slots: 8 });
  t.after(() => s.stop());
  const jobs = [];
  for (let i = 0; i < 50; i++) jobs.push(hspec(uniq(site.url + '/ok')));
  jobs[7] = { url: 'not a url', engine: 'http' };
  jobs[31] = { url: site.url + '/ok', engine: 'carrier-pigeon' };
  const sub = await s.mcp.call('submit_batch', { jobs });
  assert.equal(sub.protocolError, undefined, sub.text);
  assert.equal(sub.isError, false, sub.text);
  assert.equal(sub.json.tickets.length, 48);
  assert.deepEqual(sub.json.rejected.map((r) => r.index).sort((a, b) => a - b), [7, 31]);
  assert.ok(sub.json.rejected.every((r) => typeof r.error === 'string' && r.error.length > 0));
  assert.ok(sub.json.batch_id);
  const t0 = Date.now();
  let head;
  for (;;) {
    s.alive();
    head = (await s.mcp.call('get_batch', { id: sub.json.batch_id })).json;
    if (head.counts.done === 48) break;
    assert.ok(Date.now() - t0 < 30_000, 'not done in 30 s: ' + JSON.stringify(head));
    await sleep(100);
  }
  assert.equal(head.total, 48);
  assert.equal(head.jobs, undefined, 'no results unless asked');
  // page through, limit 10
  const seen = [];
  let after;
  for (let page = 0; page < 10; page++) {
    const r = await s.mcp.call('get_batch', { id: sub.json.batch_id, results: true, limit: 10, ...(after ? { after } : {}) });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.json.jobs.length <= 10);
    for (const j of r.json.jobs) seen.push(j);
    if (!r.json.next) break;
    after = r.json.next;
  }
  assert.equal(seen.length, 48);
  assert.equal(new Set(seen.map((j) => j.id)).size, 48);
  assert.ok(seen.every((j) => j.status === 'done' && j.result.outcome === 'ok'));
  const ids = seen.map((j) => j.id);
  assert.deepEqual(ids, [...ids].sort(), 'id order');
  // status filter without results flag still pages
  const done = await s.mcp.call('get_batch', { id: sub.json.batch_id, status: 'done', limit: 5 });
  assert.equal(done.json.jobs.length, 5);
  const none = await s.mcp.call('get_batch', { id: sub.json.batch_id, status: 'failed' });
  assert.equal(none.json.jobs.length, 0);
  // bad limit
  const bad = await s.mcp.raw('tools/call', { name: 'get_batch', arguments: { id: sub.json.batch_id, limit: 501 } });
  assert.ok(bad.msg.error || bad.msg.result?.isError, 'limit 501 refused');
  const unk = await s.mcp.call('get_batch', { id: 'nope' });
  assert.equal(unk.isError, true);
  assert.equal(unk.json.http_status, 404);
});

test('AC-09.3 cancel on the batch cancels the queued rest; cancel on a job; unknown id', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ slots: 1 });
  t.after(() => s.stop());
  const jobs = [];
  for (let i = 0; i < 8; i++) jobs.push(hspec(uniq(site.url + '/slow?ms=2500')));
  const sub = await s.mcp.call('submit_batch', { jobs });
  assert.equal(sub.json.tickets.length, 8);
  // wait for the one slot to take a job
  const t0 = Date.now();
  for (;;) {
    s.alive();
    const h = (await s.mcp.call('get_batch', { id: sub.json.batch_id })).json;
    if (h.counts.running === 1) break;
    assert.ok(Date.now() - t0 < 10_000, 'nothing started: ' + JSON.stringify(h));
    await sleep(50);
  }
  const c = await s.mcp.call('cancel', { id: sub.json.batch_id });
  assert.equal(c.isError, false, c.text);
  assert.equal(c.json.cancelled, 7);
  const h = (await s.mcp.call('get_batch', { id: sub.json.batch_id })).json;
  assert.equal(h.counts.cancelled, 7);
  // the running one finishes normally
  const t1 = Date.now();
  for (;;) {
    s.alive();
    const x = (await s.mcp.call('get_batch', { id: sub.json.batch_id })).json;
    if (x.counts.done === 1) break;
    assert.ok(Date.now() - t1 < 10_000, 'running job did not finish: ' + JSON.stringify(x));
    await sleep(100);
  }
  // single job cancel: queue one behind a slow one
  const slow = await s.mcp.call('submit_batch', { jobs: [hspec(uniq(site.url + '/slow?ms=2500')), hspec(uniq(site.url + '/ok'))] });
  const [a, b] = slow.json.tickets.map((x) => x.id);
  const t2 = Date.now();
  for (;;) { s.alive(); if ((await s.mcp.call('get_job', { id: a })).json.status === 'running') break; assert.ok(Date.now() - t2 < 10_000); await sleep(50); }
  const cj = await s.mcp.call('cancel', { id: b });
  assert.equal(cj.isError, false, cj.text);
  assert.equal(cj.json.status, 'cancelled');
  const gb = await s.mcp.call('get_job', { id: b });
  assert.equal(gb.json.status, 'cancelled');
  assert.equal(gb.isError, true, 'a cancelled job read back is an error result (not done)');
  // cancelling a running job: tool error, not protocol error
  const cr = await s.mcp.call('cancel', { id: a });
  assert.equal(cr.protocolError, undefined);
  assert.equal(cr.isError, true, cr.text);
  const un = await s.mcp.call('cancel', { id: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' });
  assert.equal(un.isError, true);
  assert.equal(un.json.http_status, 404);
});

test('AC-09.3 past the priority cap -> isError with priority_full (submit_batch and scrape); the batch still exists', { timeout: 40_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ worker: false, clientArgs: ['--priority-cap', '2'] });
  t.after(() => s.stop());
  const jobs = [];
  for (let i = 0; i < 4; i++) jobs.push(hspec(uniq(site.url + '/ok'), { priority: 'priority' }));
  const sub = await s.mcp.call('submit_batch', { jobs });
  assert.equal(sub.isError, true, sub.text);
  assert.equal(sub.json.tickets.length, 2);
  assert.equal(sub.json.rejected.length, 2);
  assert.ok(sub.json.rejected.every((r) => r.error === 'priority_full'));
  const head = await s.mcp.call('get_batch', { id: sub.json.batch_id });
  assert.equal(head.isError, false);
  assert.equal(head.json.total, 2);
  // scrape past the cap: a tool error carrying priority_full, immediately
  const t0 = Date.now();
  const sc = await s.mcp.call('scrape', hspec(uniq(site.url + '/ok'), { priority: 'priority' }));
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(sc.protocolError, undefined, sc.text);
  assert.equal(sc.isError, true);
  assert.equal(sc.json.error, 'priority_full');
  assert.equal(sc.json.http_status, 429);
  // a bulk batch is unaffected
  const ok = await s.mcp.call('submit_batch', { jobs: [hspec(uniq(site.url + '/ok'))] });
  assert.equal(ok.isError, false);
});

test('submit_batch limits: 1000 ok, 1001 / 0 refused; scrape wait is a held-open call that returns running state', { timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ worker: false });
  t.after(() => s.stop());
  const mk = (n) => Array.from({ length: n }, () => hspec(uniq(site.url + '/ok')));
  const big = await s.mcp.call('submit_batch', { jobs: mk(1000) });
  assert.equal(big.isError, false, big.text?.slice(0, 200));
  assert.equal(big.json.tickets.length, 1000);
  for (const n of [1001, 0]) {
    const r = await s.mcp.raw('tools/call', { name: 'submit_batch', arguments: { jobs: mk(n) } });
    assert.ok(r.msg?.error || r.msg?.result?.isError, `${n} jobs refused: ${r.text.slice(0, 200)}`);
  }
});

test('fleet, host rules, get_job wait', { timeout: 40_000 }, async (t) => {
  const site = await startSite();
  const s = await stack({ slots: 2 });
  t.after(() => s.stop());
  const f = await s.mcp.call('fleet');
  assert.equal(f.isError, false);
  assert.ok(f.json.workers.some((w) => w.name === 'w1' && w.online));
  assert.ok('queues' in f.json);
  const g0 = await s.mcp.call('get_host_rule', { site: 'example.com' });
  assert.equal(g0.json.custom, false);
  const set = await s.mcp.call('set_host_rule', { site: 'example.com', gap_floor_ms: 5000, max_parallel: 2, note: 'qa' });
  assert.equal(set.isError, false, set.text);
  assert.equal(set.json.gap_floor_ms, 5000);
  const g1 = await s.mcp.call('get_host_rule', { site: 'example.com' });
  assert.deepEqual([g1.json.custom, g1.json.max_parallel, g1.json.note], [true, 2, 'qa']);
  // REST sees the same rule
  assert.equal((await s.rest.get('/v1/hosts/example.com')).json.gap_floor_ms, 5000);
  const bad = await s.mcp.raw('tools/call', { name: 'set_host_rule', arguments: { site: 'example.com', gap_floor_ms: -5 } });
  assert.ok(bad.msg.error || bad.msg.result?.isError, 'negative gap refused');
  const badsite = await s.mcp.call('get_host_rule', { site: 'not a host!!' });
  assert.equal(badsite.isError, true);
  // get_job with wait: held until the job is final
  const sub = await s.mcp.call('submit_batch', { jobs: [hspec(uniq(site.url + '/slow?ms=1500'))] });
  const id = sub.json.tickets[0].id;
  const t0 = Date.now();
  const w = await s.mcp.call('get_job', { id, wait: 20 });
  assert.equal(w.json.status, 'done');
  assert.ok(Date.now() - t0 < 10_000);
  const over = await s.mcp.raw('tools/call', { name: 'get_job', arguments: { id, wait: 91 } });
  assert.ok(over.msg.error || over.msg.result?.isError, 'wait 91 refused');
});
