// AC-04.6 .. AC-04.8, AC-04.10: in-flight dedup, priority join, cancel with dedup, ticket ownership, deadlines, restarts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, spec, sleep, uniq } from './harness.mjs';

const ids = (rs) => rs.map((r) => r.json.id);
const waitAll = (api, list) => Promise.all(list.map((id) => api.until(id)));

test('AC-04.6 10 identical submits while the first is queued: 10 tickets, 1 attempt, same result', async (t) => {
  const { site, api, startWorker } = await stack(t, { worker: false });
  const u = `${site.url}/count?k=d6`;
  const rs = [];
  for (let i = 0; i < 10; i++) rs.push(await api.submit(spec(u, { client_ref: String(i) })));
  const list = ids(rs);
  assert.equal(new Set(list).size, 10);
  for (const r of rs) assert.equal(r.json.status, 'queued');
  for (const id of list) assert.equal((await api.get(id)).json.status, 'queued');
  startWorker();
  const done = await waitAll(api, list);
  assert.equal(site.hits('/count?k=d6'), 1, 'exactly one scrape');
  for (const j of done) {
    assert.equal(j.status, 'done');
    assert.equal(j.attempts.length, 1);
    assert.equal(j.result.html, done[0].result.html);
    assert.equal(j.result.scraped_at, done[0].result.scraped_at);
    assert.equal(j.cached, false, 'joined tickets are not cache hits');
  }
  assert.equal(new Set(done.map((j) => j.id)).size, 10);
});

test('AC-04.6 across two clients: 1 attempt, each sees only its own tickets', async (t) => {
  const { site, apis, startWorker } = await stack(t, { clients: ['a', 'b'], worker: false });
  const u = `${site.url}/count?k=d6b`;
  const ra = [], rb = [];
  for (let i = 0; i < 5; i++) { ra.push(await apis.a.submit(spec(u))); rb.push(await apis.b.submit(spec(u))); }
  startWorker();
  const da = await waitAll(apis.a, ids(ra));
  const db = await waitAll(apis.b, ids(rb));
  assert.equal(site.hits('/count?k=d6b'), 1);
  for (const j of [...da, ...db]) assert.equal(j.status, 'done');
  assert.equal(da[0].result.html, db[0].result.html);
  for (const id of ids(rb)) assert.equal((await apis.a.get(id)).status, 404, 'A cannot read B');
  for (const id of ids(ra)) assert.equal((await apis.b.get(id)).status, 404, 'B cannot read A');
});

test('AC-04.6 joining a RUNNING execution: status mirrors, all done, one scrape', async (t) => {
  const { site, api } = await stack(t);
  const u = `${site.url}/slow?ms=2000&k=run`;
  const first = (await api.submit(spec(u))).json.id;
  await api.until(first, ['running']);
  const late = [];
  for (let i = 0; i < 3; i++) late.push((await api.submit(spec(u))).json);
  for (const l of late) {
    assert.equal(l.status, 'running');
    assert.equal((await api.get(l.id)).json.status, 'running');
    // cancelling a ticket that joined a running execution: only queued tickets can be cancelled
    assert.equal((await api.del(l.id)).status, 409);
  }
  const all = await waitAll(api, [first, ...late.map((l) => l.id)]);
  for (const j of all) { assert.equal(j.status, 'done'); assert.equal(j.attempts.length, 1); }
  assert.equal(site.hits('/slow?ms=2000&k=run'), 1);
});

test('AC-04.6 50 parallel identical submits against a live worker: one scrape', async (t) => {
  const { site, api } = await stack(t, { slots: 3 });
  const u = `${site.url}/count?k=par`;
  const rs = await Promise.all(Array.from({ length: 50 }, () => api.submit(spec(u))));
  for (const r of rs) assert.equal(r.status, 202);
  const done = await waitAll(api, ids(rs));
  assert.ok(done.every((j) => j.status === 'done'));
  assert.equal(site.hits('/count?k=par'), 1);
  assert.equal(new Set(done.map((j) => j.result.html)).size, 1);
});

test('AC-04.6 a batch of identical items shares one execution; distinct items still run', async (t) => {
  const { site, api, startWorker } = await stack(t, { worker: false });
  const u = `${site.url}/count?k=bat`;
  const jobs = [...Array.from({ length: 8 }, () => spec(u)), spec(`${site.url}/count?k=bat2`), spec(`${site.url}/count?k=bat3`)];
  const r = await api.call('POST', '/v1/jobs', { jobs });
  assert.equal(r.status, 202);
  assert.equal(r.json.tickets.length, 10);
  startWorker();
  await waitAll(api, r.json.tickets.map((x) => x.id));
  assert.equal(site.requests.filter((q) => q === 'GET /count?k=bat').length, 1, 'the 8 identical items ran once');
  assert.equal(site.hits('/count?k=bat2'), 1);
  assert.equal(site.hits('/count?k=bat3'), 1);
  const b = (await api.call('GET', `/v1/batches/${r.json.batch_id}?results=1`)).json;
  assert.equal(b.counts.done, 10);
  assert.equal(b.jobs.length, 10);
  assert.ok(b.jobs.every((j) => j.status === 'done' && j.result));
});

test('AC-04.7 identical priority submit joins the queued bulk execution: starts before older bulk jobs, counts in the cap', async (t) => {
  const { site, api, startWorker } = await stack(t, { worker: false, caps: { a: ['--priority-cap', '1'] } });
  const older = [];
  for (let i = 0; i < 4; i++) older.push((await api.submit(spec(uniq(`${site.url}/count?k=old`)))).json.id);
  const X = `${site.url}/count?k=target`;
  const bulk = (await api.submit(spec(X))).json.id;
  const newer = (await api.submit(spec(uniq(`${site.url}/count?k=newer`)))).json.id;
  const pri = await api.submit(spec(X, { priority: 'priority' }));
  assert.equal(pri.status, 202);
  assert.equal(pri.json.status, 'queued');
  // the cap counts the priority ticket: a second, different priority job is refused
  const second = await api.submit(spec(uniq(`${site.url}/count?k=p2`), { priority: 'priority' }));
  assert.equal(second.status, 429, second.text);
  assert.equal(second.json.error, 'priority_full');
  assert.equal((await api.get(pri.json.id)).json.lane, 'priority');
  startWorker();
  const all = await waitAll(api, [...older, bulk, newer, pri.json.id]);
  assert.ok(all.every((j) => j.status === 'done'));
  const order = site.starts.map((s) => s.path);
  assert.equal(order[0], '/count?k=target', 'the joined execution went first: ' + order.join(' '));
  assert.equal(site.hits('/count?k=target'), 1);
  // both tickets (bulk and priority) got the result
  assert.equal(all[4].result.html, all[all.length - 1].result.html);
  // the cap is free again
  assert.equal((await api.submit(spec(uniq(`${site.url}/count?k=p3`), { priority: 'priority' }))).status, 202);
});

test('AC-04.7 a priority ticket that is itself the cap holder: the cap is freed when it finishes, cancelled joined tickets free theirs', async (t) => {
  const { site, api } = await stack(t, { worker: false, caps: { a: ['--priority-cap', '2'] } });
  const X = `${site.url}/count?k=cap`;
  const b = await api.submit(spec(X));
  const p1 = await api.submit(spec(X, { priority: 'priority' }));
  const p2 = await api.submit(spec(X, { priority: 'priority' }));
  assert.equal(p2.status, 202);
  assert.equal((await api.submit(spec(X, { priority: 'priority' }))).status, 429, 'two priority tickets fill the cap of 2');
  assert.equal((await api.del(p1.json.id)).status, 200);
  assert.equal((await api.submit(spec(X, { priority: 'priority' }))).status, 202, 'cancelling frees a slot');
  void b;
});

test('AC-04.8 cancelling 1 of 3 joined tickets leaves the execution for the others (leader or follower)', async (t) => {
  for (const which of [0, 1, 2]) {
    const { site, api, startWorker } = await stack(t, { worker: false });
    const u = `${site.url}/count?k=can${which}`;
    const tk = [];
    for (let i = 0; i < 3; i++) tk.push((await api.submit(spec(u))).json.id);
    const d = await api.del(tk[which]);
    assert.equal(d.status, 200, d.text);
    assert.equal((await api.get(tk[which])).json.status, 'cancelled');
    assert.equal((await api.del(tk[which])).status, 409);
    for (const i of [0, 1, 2]) if (i !== which) assert.equal((await api.get(tk[i])).json.status, 'queued');
    startWorker();
    for (const i of [0, 1, 2]) {
      if (i === which) continue;
      const j = await api.until(tk[i]);
      assert.equal(j.status, 'done', `cancel #${which}: ticket ${i}: ` + JSON.stringify(j));
      assert.ok(j.result.html.includes('count-can'));
    }
    assert.equal((await api.get(tk[which])).json.status, 'cancelled');
    assert.equal(site.hits(`/count?k=can${which}`), 1);
  }
});

test('AC-04.8 cancelling all 3 cancels the queued execution and it is never dispatched', async (t) => {
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
    const { site, api, startWorker } = await stack(t, { worker: false });
    const u = `${site.url}/count?k=all${order.join('')}`;
    const tk = [];
    for (let i = 0; i < 3; i++) tk.push((await api.submit(spec(u))).json.id);
    for (const i of order) assert.equal((await api.del(tk[i])).status, 200);
    for (const id of tk) assert.equal((await api.get(id)).json.status, 'cancelled');
    startWorker();
    // a control job proves the worker is alive and has seen the queue
    const ctl = await api.until((await api.submit(spec(`${site.url}/count?k=ctl${order.join('')}`))).json.id);
    assert.equal(ctl.status, 'done');
    await sleep(500);
    assert.equal(site.hits(`/count?k=all${order.join('')}`), 0, 'never dispatched');
    // a new identical submit afterwards starts a fresh execution (nothing stale left behind)
    const again = await api.until((await api.submit(spec(u))).json.id);
    assert.equal(again.status, 'done');
    assert.equal(site.hits(`/count?k=all${order.join('')}`), 1);
  }
});

test('AC-04.8 cancel a batch holding joined tickets of other tickets: the others still complete', async (t) => {
  const { site, api, startWorker } = await stack(t, { worker: false });
  const u = `${site.url}/count?k=bc`;
  const outside = [(await api.submit(spec(u))).json.id, (await api.submit(spec(u))).json.id];
  const b = await api.call('POST', '/v1/jobs', { jobs: [spec(u), spec(u), spec(`${site.url}/count?k=bc-other`)] });
  const c = await api.call('DELETE', `/v1/batches/${b.json.batch_id}`);
  assert.equal(c.status, 200);
  assert.equal(c.json.cancelled, 3);
  startWorker();
  for (const id of outside) assert.equal((await api.until(id)).status, 'done');
  assert.equal(site.requests.filter((q) => q === 'GET /count?k=bc').length, 1);
  assert.equal(site.hits('/count?k=bc-other'), 0, 'the cancelled item was never dispatched');
});

test('AC-04.10 client B gets 404 for client A ticket ids even when they share an execution (get, wait, cancel, batch)', async (t) => {
  const { site, apis, startWorker } = await stack(t, { clients: ['a', 'b'], worker: false });
  const u = `${site.url}/count?k=own`;
  const ta = (await apis.a.submit(spec(u))).json.id;
  const tb = (await apis.b.submit(spec(u))).json.id;
  const ba = await apis.a.call('POST', '/v1/jobs', { jobs: [spec(u)] });
  for (const call of [() => apis.b.get(ta), () => apis.b.call('GET', `/v1/jobs/${ta}?wait=1`), () => apis.b.del(ta), () => apis.b.call('GET', `/v1/batches/${ba.json.batch_id}`), () => apis.b.call('DELETE', `/v1/batches/${ba.json.batch_id}`)]) {
    const r = await call();
    assert.equal(r.status, 404, r.text);
  }
  assert.equal((await apis.a.get(ta)).json.status, 'queued', 'B cancel attempt changed nothing');
  startWorker();
  assert.equal((await apis.a.until(ta)).status, 'done');
  assert.equal((await apis.b.until(tb)).status, 'done');
  // after completion and as cache hits
  assert.equal((await apis.b.get(ta)).status, 404);
  const hit = await apis.b.submit(spec(u));
  assert.equal((await apis.a.get(hit.json.id)).status, 404);
  assert.equal((await apis.b.get(hit.json.id)).status, 200);
  assert.equal((await apis.a.get(tb)).status, 404);
});

test('deadlines are per ticket: a short-deadline joined ticket fails, the execution goes on; a short-deadline leader hands over', async (t) => {
  const { site, api, startWorker } = await stack(t, { worker: false });
  const u = `${site.url}/count?k=dl`;
  const leader = (await api.submit(spec(u))).json.id;
  const short = (await api.submit(spec(u, { deadline_s: 1 }))).json.id;
  const j = await api.until(short, ['failed'], 8000);
  assert.equal(j.error.class, 'deadline');
  assert.equal((await api.get(leader)).json.status, 'queued');
  // leader with short deadline, follower with the default
  const u2 = `${site.url}/count?k=dl2`;
  const l2 = (await api.submit(spec(u2, { deadline_s: 1 }))).json.id;
  const f2 = (await api.submit(spec(u2))).json.id;
  assert.equal((await api.until(l2, ['failed'], 8000)).error.class, 'deadline');
  assert.equal((await api.get(f2)).json.status, 'queued');
  startWorker();
  assert.equal((await api.until(leader)).status, 'done');
  assert.equal((await api.until(f2)).status, 'done');
  assert.equal(site.requests.filter((q) => q === 'GET /count?k=dl').length, 1);
  assert.equal(site.requests.filter((q) => q === 'GET /count?k=dl2').length, 1);
  assert.equal((await api.get(l2)).json.status, 'failed');
});

test('restart: queued joined tickets survive a hub kill and still complete with one scrape', async (t) => {
  const s = await stack(t, { worker: false });
  const { site, api } = s;
  const u = `${site.url}/count?k=rs`;
  const tk = [];
  for (let i = 0; i < 4; i++) tk.push((await api.submit(spec(u, { priority: i === 3 ? 'priority' : 'bulk' }))).json.id);
  const dataDir = s.hub.dataDir;
  const { startHub, api: mkApi } = await import('./harness.mjs');
  await s.hub.stop();
  const hub2 = await startHub({ dataDir, env: { SSRF_ALLOW_HOSTS: '127.0.0.1' } });
  t.after(() => hub2.stop());
  const api2 = mkApi(hub2.url, s.keys.a);
  for (const id of tk) assert.equal((await api2.get(id)).json.status, 'queued');
  const { startWorker: sw } = await import('./harness.mjs');
  const w = sw({ hubUrl: hub2.url, key: s.wkey });
  t.after(() => w.stop());
  for (const id of tk) assert.equal((await api2.until(id)).status, 'done');
  assert.equal(site.hits('/count?k=rs'), 1);
});

test('worker killed mid-job: lease expires, joined tickets go back to queued and finish on another worker', async (t) => {
  const s = await stack(t, { hubEnv: { LEASE_MS: '1500' }, worker: false });
  const { site, api } = s;
  const u = `${site.url}/slow?ms=2500&k=lease`;
  const w1 = s.startWorker({ name: 'w1' });
  const first = (await api.submit(spec(u))).json.id;
  await api.until(first, ['running']);
  const joined = [(await api.submit(spec(u))).json.id, (await api.submit(spec(u))).json.id];
  assert.equal((await api.get(joined[0])).json.status, 'running');
  await w1.stop();
  const seen = new Set();
  const end = Date.now() + 8000;
  while (Date.now() < end && !seen.has('queued')) { seen.add((await api.get(joined[1])).json.status); await sleep(100); }
  assert.ok(seen.has('queued'), 'the joined ticket mirrored the lease expiry: ' + [...seen]);
  assert.equal((await api.get(joined[0])).json.status, 'queued');
  s.startWorker({ name: 'w2' });
  for (const id of [first, ...joined]) {
    const j = await api.until(id, undefined, 20000);
    assert.equal(j.status, 'done');
    assert.equal(j.attempts.length, 2, 'lost attempt + new attempt');
  }
});
