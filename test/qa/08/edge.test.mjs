// Every way a ticket ends writes exactly one jobs row; every finished attempt one attempts row (cancel, deadline, joined, lost lease, no_capable_worker, batch, worker_error, restart)
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, mkKey, outbox, sleep, spec, startFake, startHub, startSite, stack, uniq, until, api, } from './harness.mjs';

test.after(cleanup);

const exits = [{ name: 'direct', pool: 'direct', country: null, public_ip: '127.0.0.9' }];
const stubOf = (hub, key) => {
  const post = async (path, body) => {
    const r = await fetch(hub.url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  return {
    post,
    claim: (free = 1, labels = ['http']) => post('/v1/worker/claim', { free, labels, exits, version: 'stub', hold_ms: 0 }),
    result: (attempt_id, outcome = 'ok', extra = {}) => post('/v1/worker/result', { attempt_id, outcome, http_status: outcome === 'ok' ? 200 : null, final_url: 'http://127.0.0.2/x', scraped_at: new Date().toISOString(), error: outcome === 'ok' ? null : outcome, ...extra }),
  };
};
const jobsRows = (f) => f.rows('jobs');
const byTicket = (f) => {
  const m = new Map();
  for (const r of jobsRows(f)) m.set(r.ticket, [...(m.get(r.ticket) ?? []), r]);
  return m;
};

test('cancelled, deadline, no_capable_worker, joined, batch: one jobs row each, none doubled', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, workers: 0, env: { BQ_FLUSH_MS: '200' } });
  t.after(() => s.stop());
  const stub = stubOf(s.hub, mkKey(s.hub.dataDir, 'worker', 'stub'));
  await stub.claim(0, ['http', 'gpu']); // online, no free slot
  const sub = async (extra, path = '/ok') => (await s.c.submit(spec(site.url + uniq(path), extra))).json;

  // cancelled while queued (needs a label only the stub holds, so it stays queued)
  const q = await sub({ requires: ['gpu'] });
  assert.equal((await s.c.del(q.id)).status, 200);
  // no capable worker at submit
  const n = await sub({ requires: ['tpu'] });
  assert.equal(n.status, 'failed');
  // a batch of 3, then one of its tickets cancelled
  const b = await s.c.call('POST', '/v1/jobs', { jobs: [1, 2, 3].map(() => spec(site.url + uniq('/ok'), { requires: ['gpu'] })) });
  assert.equal(b.status, 202);
  await s.c.del(b.json.tickets[0].id);
  // the other two are run by the stub
  for (let i = 0; i < 2; i++) {
    const c = await stub.claim(1, ['http', 'gpu']);
    assert.equal(c.json.jobs.length, 1);
    assert.equal((await stub.result(c.json.jobs[0].attempt_id)).json.applied, true);
  }
  // deadline while queued (after the stub's claims, so nobody takes it)
  const d = await sub({ requires: ['gpu'], deadline_s: 1 });
  // joined tickets: two identical jobs in flight -> one execution, two tickets
  const u = uniq('/dup');
  const j1 = (await s.c.submit(spec(site.url + u))).json;
  const j2 = (await s.c.submit(spec(site.url + u))).json;
  const c = await stub.claim(4);
  assert.equal(c.json.jobs.length, 1, 'one execution for two identical tickets');
  await stub.result(c.json.jobs[0].attempt_id);
  await until('deadline job failed', async () => (await s.c.get(d.id)).json.status === 'failed', 6000);
  await until('all rows', () => jobsRows(f).length >= 8, 5000);
  await sleep(1000);
  const rows = byTicket(f);
  for (const [id, rs] of rows) assert.equal(rs.length, 1, `ticket ${id} has ${rs.length} jobs rows`);
  const row = (id) => rows.get(id)[0];
  assert.equal(row(q.id).outcome, 'cancelled');
  assert.equal(row(q.id).attempts, 0);
  assert.equal(row(d.id).outcome, 'deadline');
  assert.equal(row(n.id).outcome, 'no_capable_worker');
  assert.equal(row(b.json.tickets[0].id).outcome, 'cancelled');
  for (const tk of b.json.tickets) assert.equal(row(tk.id).batch, b.json.batch_id);
  for (const tk of b.json.tickets.slice(1)) assert.equal(row(tk.id).outcome, 'ok');
  assert.equal(row(j1.id).outcome, 'ok');
  assert.equal(row(j2.id).outcome, 'ok');
  assert.equal(row(j1.id).client, 'qa');
  // 8 tickets: q, d, n, 3 batch, j1, j2
  assert.equal(rows.size, 8);
  // attempts: the 2 batch jobs + the one shared execution = 3
  const att = f.rows('attempts');
  assert.equal(att.length, 3, JSON.stringify(att.map((r) => [r.job, r.outcome])));
  assert.equal(new Set(att.map((r) => r.job)).size, 3);
  assert.equal(new Set([...f.ids('jobs'), ...f.ids('attempts')]).size, f.ids('jobs').length + f.ids('attempts').length);
  assert.equal(jobsRows(f).length, 8);
});

test('lost lease and worker_error: attempts rows for each, job row once', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, workers: 0, env: { BQ_FLUSH_MS: '200', LEASE_MS: '1500' } });
  t.after(() => s.stop());
  const stub = stubOf(s.hub, mkKey(s.hub.dataDir, 'worker', 'stub'));
  const id = (await s.c.submit(spec(site.url + uniq('/ok')))).json.id;
  const c1 = await stub.claim(1);
  assert.equal(c1.json.jobs.length, 1);
  // never renew: the lease expires, the job is queued again
  const c2 = await until('re-dispatch after the lease ran out', async () => {
    const c = await stub.claim(1);
    return c.json.jobs.length ? c : null;
  }, 8000);
  assert.notEqual(c2.json.jobs[0].attempt_id, c1.json.jobs[0].attempt_id);
  // second attempt: a worker_error (free retry), third: ok
  assert.equal((await stub.result(c2.json.jobs[0].attempt_id, 'worker_error')).json.applied, true);
  const c3 = await until('re-queued after worker_error', async () => {
    const c = await stub.claim(1);
    return c.json.jobs.length ? c : null;
  }, 5000);
  assert.equal((await stub.result(c3.json.jobs[0].attempt_id, 'ok')).json.applied, true);
  // a repeated POST of the same result changes nothing
  assert.equal((await stub.result(c3.json.jobs[0].attempt_id, 'ok')).json.applied, false);
  await until('rows', () => f.rows('jobs').length >= 1 && f.rows('attempts').length >= 3, 4000);
  await sleep(1000);
  const att = f.rows('attempts').filter((r) => r.job === id).sort((a, b) => a.n - b.n);
  assert.deepEqual(att.map((r) => r.outcome), ['lost', 'worker_error', 'ok'], JSON.stringify(att.map((r) => [r.n, r.outcome])));
  assert.equal(att[0].worker, 'stub');
  assert.deepEqual([att[0].exit, att[0].exit_ip, att[2].exit_ip], ['direct', '127.0.0.9', '127.0.0.9']);
  assert.equal(f.rows('jobs').length, 1);
  assert.equal(f.rows('jobs')[0].attempts, 3);
  assert.equal(f.rows('jobs')[0].worker_errors, 1);
  assert.equal(f.rows('jobs')[0].outcome, 'ok');
  assert.equal(f.rows('attempts').length, 3);
  // the lost attempt's row is not written twice when the hub restarts
  const ids = f.ids('attempts');
  assert.equal(new Set(ids).size, 3);
});

test('hub restart with a running job whose lease expired: the lost attempt is logged once; rows from before are not repeated', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, workers: 0, env: { BQ_FLUSH_MS: '200', LEASE_MS: '1500' } });
  t.after(() => s.stop());
  const stub = stubOf(s.hub, mkKey(s.hub.dataDir, 'worker', 'stub'));
  const done = (await s.c.submit(spec(site.url + uniq('/ok')))).json.id;
  const c0 = await stub.claim(1);
  await stub.result(c0.json.jobs[0].attempt_id);
  const id = (await s.c.submit(spec(site.url + uniq('/ok')))).json.id;
  const c1 = await stub.claim(1);
  assert.equal(c1.json.jobs.length, 1);
  await until('first rows sent', () => f.rows('jobs').length >= 1 && f.rows('attempts').length >= 1, 4000);
  await s.hub.kill();
  await sleep(1800); // lease runs out while the hub is down
  const hub2 = await startHub({ dataDir: s.hub.dataDir, env: f.env({ BQ_FLUSH_MS: '200', LEASE_MS: '1500' }) });
  t.after(() => hub2.stop());
  await until('the lost attempt row', () => f.rows('attempts').some((r) => r.job === id && r.outcome === 'lost'), 8000);
  await sleep(1500);
  const lost = f.rows('attempts').filter((r) => r.outcome === 'lost');
  assert.equal(lost.length, 1, 'one lost row');
  assert.equal(f.rows('attempts').filter((r) => r.job === done).length, 1);
  assert.equal(f.rows('jobs').filter((r) => r.ticket === done).length, 1);
  assert.equal(new Set(f.ids('attempts')).size, f.ids('attempts').length);
  assert.equal(new Set(f.ids('jobs')).size, f.ids('jobs').length);
});
