// AC-08.6 (fleet rows), AC-08.9 (tokens: service account, ADC, 401 refresh, no secrets in logs/outbox/rows)
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, mkKey, outbox, sleep, spec, startFake, startSite, stack, tmp, uniq, until } from './harness.mjs';

test.after(cleanup);

const exits = [{ name: 'direct', pool: 'direct', country: null, public_ip: '127.0.0.9' }];
const stubPost = (hub, key) => async (path, body) => {
  const r = await fetch(hub.url + path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

test('AC-08.6 each interval: one row per online worker + one hub row, within interval + 1 s', { timeout: 50_000 }, async (t) => {
  const EVERY = 1000;
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, workers: 2, slots: 2, env: { FLEET_EVERY_MS: String(EVERY), BQ_FLUSH_MS: '200' } });
  t.after(() => s.stop());
  const stub = stubPost(s.hub, mkKey(s.hub.dataDir, 'worker', 'stub'));
  assert.equal((await stub('/v1/worker/claim', { free: 0, labels: ['http', 'gpu'], exits, version: 'stubv', hold_ms: 0 })).status, 200);
  // wait until both real workers are online (a job finishes on each)
  for (let i = 0; i < 3; i++) assert.equal((await s.c.until((await s.c.submit(spec(site.url + uniq('/ok')))).json.id, undefined, 10_000, s.dead)).status, 'done');
  // 3 jobs wait for the gpu label (only the stub holds it, no free slot); one slow job keeps a slot busy
  for (const priority of ['bulk', 'bulk', 'priority']) assert.equal((await s.c.submit(spec(site.url + uniq('/ok'), { requires: ['gpu'], priority }))).status, 202);
  const slow = (await s.c.submit(spec(site.url + uniq('/slow?ms=4000')))).json.id;
  const groups = () => {
    const by = new Map();
    for (const r of f.stored.filter((x) => x.table === 'fleet')) by.set(r.json.ts, [...(by.get(r.json.ts) ?? []), r]);
    return [...by.entries()].map(([ts, g]) => ({ ts, rows: g.map((x) => x.json), at: Math.max(...g.map((x) => x.at)) }));
  };
  const full = (g) => g.rows.length === 4; // w1, w2, stub, hub
  const g = await until('a snapshot with a busy slot and queued jobs', () => groups().find((x) => full(x) && x.rows.some((r) => r.busy === 1) && x.rows.some((r) => r.kind === 'hub' && r.queued_bulk === 2)), 6000, s.dead).catch((e) => {
    throw new Error(e.message + ' ' + JSON.stringify(groups().slice(-2)));
  });
  const hubRow = g.rows.filter((r) => r.kind === 'hub');
  assert.equal(hubRow.length, 1);
  assert.equal(hubRow[0].queued_bulk, 2);
  assert.equal(hubRow[0].queued_priority, 1);
  assert.equal(hubRow[0].queued_exam ?? 0, 0);
  assert.equal(hubRow[0].workers_online, 3);
  assert.ok(hubRow[0].oldest_queued_s >= 0);
  const wr = g.rows.filter((r) => r.kind === 'worker');
  assert.deepEqual(wr.map((r) => r.worker).sort(), ['stub', 'w1', 'w2']);
  for (const r of wr.filter((x) => x.worker !== 'stub')) {
    assert.equal(r.slots, 2, JSON.stringify(r));
    assert.ok(r.busy === 0 || r.busy === 1);
    assert.equal(r.browsers, 0);
    assert.equal(r.chromium, 0);
    assert.ok(r.rss_bytes > 20_000_000, 'rss ' + r.rss_bytes);
    assert.ok(typeof r.version === 'string' && r.version.length > 0);
    assert.equal(r.sha, 'qa08sha');
  }
  assert.equal(wr.filter((r) => r.busy === 1).length, 1, 'exactly one worker holds the slow job');
  // the oldest queued job ages: a later snapshot shows >= 1 s
  const later = await until('an older snapshot', () => groups().find((x) => full(x) && x.rows.some((r) => r.kind === 'hub' && r.oldest_queued_s >= 2)), 6000, s.dead);
  assert.ok(later);
  // cadence: consecutive snapshots EVERY apart, each arrives within interval + 1 s of its ts
  await sleep(2500);
  const gs = groups().sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).filter(full);
  assert.ok(gs.length >= 4, `${gs.length} complete snapshots`);
  for (let i = 1; i < gs.length; i++) {
    const gap = Date.parse(gs[i].ts) - Date.parse(gs[i - 1].ts);
    assert.ok(gap >= EVERY - 150 && gap <= EVERY + 400, `snapshot gap ${gap}`);
  }
  for (const x of gs) assert.ok(x.at - Date.parse(x.ts) <= EVERY + 1000, `snapshot arrived ${x.at - Date.parse(x.ts)} ms after its ts`);
  await s.c.until(slow, undefined, 10_000, s.dead);
});

const noSecrets = (f, s, extra = []) => {
  const wire = JSON.stringify([f.stored, f.requests.map((r) => r.body)]);
  const ob = JSON.stringify(outbox(s.hub.dataDir));
  const log = s.hub.out() + s.workers.map((w) => w.out()).join('\n');
  const keyLine = f.privateKey.split('\n').filter((l) => l.length > 40)[1];
  const bad = ['qa-refresh-token', 'qa-client-secret', 'qa-client-id', keyLine, 'BEGIN PRIVATE KEY', 'qa-access-', ...extra];
  for (const b of bad) for (const [where, text] of [['exported rows', wire], ['outbox', ob], ['logs', log]]) assert.ok(!text.includes(b), `${where} contain "${b.slice(0, 20)}"`);
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/.test(log + ob + wire), 'a JWT shows up');
};

test('AC-08.9 service-account key: signed JWT, bearer on every call, no secret anywhere', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, env: { BQ_FLUSH_MS: '200' } });
  t.after(() => s.stop());
  const j = (await s.c.submit(spec(site.url + uniq('/ok'), { request: { headers: { authorization: 'Bearer JOBSECRETTOKEN' }, cookies: [{ name: 'sess', value: 'JOBCOOKIEVAL', domain: '127.0.0.2', path: '/' }] } }))).json.id;
  await s.c.until(j, undefined, 10_000, s.dead);
  await until('rows', () => f.rows('jobs').length >= 1 && f.rows('attempts').length >= 1, 4000, s.dead);
  assert.ok(f.jwtOk.length >= 1 && f.jwtOk.every((x) => x.ok), 'JWT signed with the key');
  assert.match(f.jwtOk[0].claim.scope, /bigquery/);
  assert.equal(f.jwtOk[0].claim.iss, 'qa@example.iam.gserviceaccount.com');
  assert.ok(f.requests.every((r) => r.auth === 'Bearer qa-access-1'));
  assert.equal(f.tokenReqs.length, 1, 'one token for the whole run');
  noSecrets(f, s, ['JOBSECRETTOKEN', 'JOBCOOKIEVAL']);
});

test('AC-08.9 gcloud ADC authorized_user (file named by env, and the default path)', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, env: { GOOGLE_APPLICATION_CREDENTIALS: f.adcFile } });
  t.after(() => s.stop());
  await s.c.until((await s.c.submit(spec(site.url + uniq('/ok')))).json.id, undefined, 10_000, s.dead);
  await until('rows', () => f.rows('jobs').length >= 1, 4000, s.dead);
  assert.ok(f.tokenReqs.length >= 1);
  assert.ok(f.tokenReqs.every((x) => new URLSearchParams(x.body).get('grant_type') === 'refresh_token'));
  noSecrets(f, s);

  // the default ADC path under $HOME
  const f2 = await startFake();
  const home = tmp();
  mkdirSync(join(home, '.config/gcloud'), { recursive: true });
  copyFileSync(f2.adcFile, join(home, '.config/gcloud/application_default_credentials.json'));
  const s2 = await stack({ fake: f2, env: { GOOGLE_APPLICATION_CREDENTIALS: '', HOME: home } });
  t.after(() => s2.stop());
  await s2.c.until((await s2.c.submit(spec(site.url + uniq('/ok')))).json.id, undefined, 10_000, s2.dead);
  await until('rows via default ADC', () => f2.rows('jobs').length >= 1, 4000, s2.dead);
  noSecrets(f2, s2);
});

test('AC-08.9 401 after a stale token: refreshed once, insert retried within one flush interval', { timeout: 40_000 }, async (t) => {
  const FLUSH = 500;
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, env: { BQ_FLUSH_MS: String(FLUSH) } });
  t.after(() => s.stop());
  const run = async () => s.c.until((await s.c.submit(spec(site.url + uniq('/ok')))).json.id, undefined, 10_000, s.dead);
  await run();
  await until('first rows', () => f.rows('jobs').length >= 1, 4000, s.dead);
  assert.equal(f.tokenReqs.length, 1);
  f.revoke(); // the laptop slept: the cached token is dead
  const n0 = f.rows('jobs').length;
  const tokensBefore = f.tokenReqs.length;
  const t0 = Date.now();
  await run();
  await until('rows after the 401', () => f.rows('jobs').length > n0, FLUSH + 1500, s.dead);
  assert.ok(Date.now() - t0 < FLUSH + 1500);
  assert.equal(f.tokenReqs.length, tokensBefore + 1, 'exactly one refresh');
  assert.equal(f.requests.filter((r) => r.auth === 'Bearer qa-access-1' && r.path.endsWith('insertAll')).length >= 1, true);
  assert.ok(f.requests.some((r) => r.auth === 'Bearer qa-access-2' && r.path.endsWith('insertAll')));
  // a refresh that itself fails: rows wait, the hub stays up, nothing loops, then it recovers
  f.revoke();
  f.tokenStatus = 500;
  await run();
  const tr = f.tokenReqs.length;
  await sleep(3 * FLUSH + 100);
  assert.ok(f.tokenReqs.length - tr <= 8, `token requests while Google is down: ${f.tokenReqs.length - tr}`);
  const n1 = f.rows('jobs').length;
  assert.ok(outbox(s.hub.dataDir, "sent_at IS NULL AND tbl = 'jobs'").length >= 1);
  f.tokenStatus = 200;
  await until('rows after the token endpoint is back', () => f.rows('jobs').length > n1, 3000, s.dead);
  assert.equal(new Set(f.ids('jobs')).size, f.ids('jobs').length);
  noSecrets(f, s);
});

test('missing credentials file: dispatch works, rows wait, hub stays up', { timeout: 40_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({ fake: f, env: { GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/creds.json' } });
  t.after(() => s.stop());
  const id = (await s.c.submit(spec(site.url + uniq('/ok')))).json.id;
  assert.equal((await s.c.until(id, undefined, 10_000, s.dead)).status, 'done');
  await sleep(900);
  assert.equal(f.requests.length, 0);
  assert.ok(outbox(s.hub.dataDir, 'sent_at IS NULL').length >= 2);
  // the log says once, not on every tick
  const lines = s.hub.out().split('\n').filter((l) => /bigquery/i.test(l));
  assert.ok(lines.length >= 1 && lines.length <= 3, lines.length + ' log lines');
});
