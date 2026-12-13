// AC-04.9 retention: a tiny RETENTION_HOURS deletes old finished rows and extras files; queued/running jobs stay; the cache can't serve deleted results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stack, spec, sleep, api as apiOf, mkKey } from './harness.mjs';

const count = (dir, sql) => {
  const db = new DatabaseSync(join(dir, 'hub.db'), { readOnly: true });
  try { return db.prepare(sql).get().c; } finally { db.close(); }
};
const extras = (dir) => (existsSync(join(dir, 'extras')) ? readdirSync(join(dir, 'extras')).length : 0);

test('AC-04.9 old rows and extras files go; the cache cannot serve them; queued and running jobs are untouched', async (t) => {
  const { site, api, hub } = await stack(t, { hubEnv: { RETENTION_HOURS: '0.0006' }, slots: 2 }); // ~2.2 s
  const dir = hub.dataDir;
  const old = [];
  for (let i = 0; i < 3; i++) old.push((await api.until((await api.submit(spec(`${site.url}/count?k=ret${i}`, { return: ['html', 'headers'] }))).json.id)).id);
  const failed = (await api.until((await api.submit(spec(`${site.url}/status/404?k=ret`))).json.id)).id;
  assert.ok(extras(dir) >= 3, 'extras files exist: ' + extras(dir));
  const oldFiles = readdirSync(join(dir, 'extras')); // the running job below may add its own file later
  // a queued job nobody can take stays queued; a running job outlives the retention period
  // AC-06.5: jobs no online worker can run fail at submit; a worker that holds `nope` and is busy (free 0) keeps this one queued
  await apiOf(hub.url, mkKey(hub, 'worker', 'holder')).call('POST', '/v1/worker/claim', { free: 0, labels: ['http', 'nope'], version: 'qa', hold_ms: 0 });
  const queued = (await api.submit(spec(`${site.url}/count?k=q`, { requires: ['nope'] }))).json.id;
  const running = (await api.submit(spec(`${site.url}/slow?ms=5000&k=run`))).json.id;
  await api.until(running, ['running']);
  const end = Date.now() + 15000;
  // each row ages out on its own: wait for all of them, not just the first (one sweep can fall between them)
  const gone = async () => (await Promise.all([...old, failed].map((id) => api.get(id)))).every((r) => r.status === 404);
  while (Date.now() < end && !(await gone())) await sleep(250);
  for (const id of [...old, failed]) assert.equal((await api.get(id)).status, 404, id);
  assert.equal(count(dir, "SELECT COUNT(*) c FROM jobs WHERE id IN ('" + [...old, failed].join("','") + "')"), 0);
  const left = existsSync(join(dir, 'extras')) ? readdirSync(join(dir, 'extras')) : [];
  assert.deepEqual(oldFiles.filter((f) => left.includes(f)), [], 'extras files of the old jobs deleted');
  assert.equal(count(dir, 'SELECT COUNT(*) c FROM attempts WHERE job_id IN (' + [...old, failed].map((x) => `'${x}'`).join(',') + ')'), 0);
  // the cache can't serve a deleted result: an identical submit scrapes again
  const again = await api.until((await api.submit(spec(`${site.url}/count?k=ret0`, { return: ['html', 'headers'] }))).json.id);
  assert.equal(again.cached, false);
  assert.ok(again.result.html.includes('count-ret0-2'));
  // queued and running are untouched
  assert.equal((await api.get(queued)).json.status, 'queued');
  const r = (await api.get(running)).json;
  assert.ok(['running', 'done'].includes(r.status), r.status);
  assert.equal((await api.until(running)).status, 'done', 'a job that outlived the retention period finishes normally');
  assert.equal((await api.get(queued)).json.status, 'queued');
});

test('AC-04.9 default retention keeps recent rows and cache', async (t) => {
  const { site, api } = await stack(t);
  const a = await api.until((await api.submit(spec(`${site.url}/count?k=keep`))).json.id);
  await sleep(2500);
  assert.equal((await api.get(a.id)).status, 200);
  assert.equal((await api.get((await api.submit(spec(`${site.url}/count?k=keep`))).json.id)).json.cached, true);
});

test('AC-04.9 joined tickets of a retained leader do not break the sweep', async (t) => {
  const { site, api, hub, startWorker } = await stack(t, { hubEnv: { RETENTION_HOURS: '0.0006' }, worker: false });
  const u = `${site.url}/count?k=jr`;
  const tk = [];
  for (let i = 0; i < 3; i++) tk.push((await api.submit(spec(u))).json.id);
  startWorker();
  for (const id of tk) await api.until(id);
  const end = Date.now() + 15000;
  while (Date.now() < end && (await api.get(tk[0])).status !== 404) await sleep(250);
  for (const id of tk) assert.equal((await api.get(id)).status, 404);
  assert.equal(count(hub.dataDir, 'SELECT COUNT(*) c FROM jobs'), 0);
  assert.ok(!/sweep failed/.test(hub.out()), hub.out());
  const x = await api.until((await api.submit(spec(u))).json.id);
  assert.equal(x.status, 'done');
});
