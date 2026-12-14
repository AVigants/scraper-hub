// AC-06.9 enrollment: the hub route, and a worker that enrolls itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { stack, api, tmp, sleep, wOf, startWorker, term } from './harness.mjs';

const TOKEN = 'qa-enroll-token-xyz';
const enroll = (S, bearer, body = { name: 'box1' }) => S.api.call('POST', '/v1/worker/enroll', body, bearer === undefined ? {} : { authorization: `Bearer ${bearer}` });
const claim = (url, key) => api(url, key).call('POST', '/v1/worker/claim', { free: 1, labels: ['http'], exits: [], version: 'qa', hold_ms: 0 });
const keyHash = (hub, name) => { const db = new DatabaseSync(join(hub.dataDir, 'hub.db'), { readOnly: true }); const r = db.prepare('SELECT key_hash FROM workers WHERE name = ?').get(name); db.close(); return r?.key_hash; };

test('AC-06.9 the route: right token -> key; wrong/no token 401; no ENROLL_TOKEN 404; re-enroll replaces the key', { timeout: 10_000 }, async (t) => {
  const S = await stack(t, { site: false, hubEnv: { ENROLL_TOKEN: TOKEN } });
  S.api = api(S.hub.url, undefined);
  const ok = await enroll(S, TOKEN);
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.json.key, /^shw_\S+/);
  assert.equal(ok.json.name, 'box1');
  assert.equal((await claim(S.hub.url, ok.json.key)).status, 200, 'the key works');
  assert.ok(!ok.text.includes(TOKEN));
  // hash stored, not the key
  assert.ok(keyHash(S.hub, 'box1') && keyHash(S.hub, 'box1') !== ok.json.key);
  // wrong token, none, wrong scheme, a client key
  assert.equal((await enroll(S, 'wrong')).status, 401);
  assert.equal((await enroll(S, '')).status, 401);
  assert.equal((await enroll(S, undefined)).status, 401);
  assert.equal((await enroll(S, TOKEN.slice(0, -1))).status, 401);
  assert.equal((await enroll(S, TOKEN + 'x')).status, 401);
  assert.equal((await S.api.call('POST', '/v1/worker/enroll', { name: 'box1' }, { authorization: `Basic ${TOKEN}` })).status, 401);
  // bad body after a right token
  assert.equal((await enroll(S, TOKEN, {})).status, 400);
  assert.equal((await enroll(S, TOKEN, { name: '../x' })).status, 400);
  assert.equal((await enroll(S, TOKEN, { name: 'a', extra: 1 })).status, 400);
  // a stranger learns nothing from validation
  assert.equal((await enroll(S, 'wrong', {})).status, 401);
  // re-enrolling: the old key dies, the new one works
  const again = await enroll(S, TOKEN);
  assert.equal(again.status, 200);
  assert.notEqual(again.json.key, ok.json.key);
  assert.equal((await claim(S.hub.url, ok.json.key)).status, 401, 'old key refused');
  assert.equal((await claim(S.hub.url, again.json.key)).status, 200);
  // enrolling does not make a worker (or any caller) an admin: the enroll token is no API key
  assert.equal((await api(S.hub.url, TOKEN).call('GET', '/v1/fleet')).status, 401);
  // exactly one worker row for the name
  const db = new DatabaseSync(join(S.hub.dataDir, 'hub.db'), { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM workers WHERE name = 'box1'").get().c, 1);
  db.close();
});

test('AC-06.9 no ENROLL_TOKEN -> 404, even with a token header', { timeout: 10_000 }, async (t) => {
  const S = await stack(t, { site: false });
  S.api = api(S.hub.url, undefined);
  assert.equal((await enroll(S, TOKEN)).status, 404);
  assert.equal((await enroll(S, undefined)).status, 404);
  assert.equal((await enroll(S, '')).status, 404);
  const g = await S.api.call('GET', '/v1/worker/enroll');
  assert.ok([404, 401, 405].includes(g.status));
});

test('AC-06.9 a worker enrolls by itself, keeps its key in DATA_DIR and survives a restart without enrolling again', { timeout: 10_000 }, async (t) => {
  const S = await stack(t, { site: false, hubEnv: { ENROLL_TOKEN: TOKEN } });
  const wdir = tmp();
  const env = { ENROLL_TOKEN: TOKEN, DATA_DIR: wdir, CHROME_PATH: '/nonexistent' };
  const w1 = S.startWorker({ name: 'self', noKey: true, env });
  // the fleet needs the client key: make one
  const { mkKey } = await import('./harness.mjs');
  S.api = api(S.hub.url, mkKey(S.hub, 'client', 'c2'));
  let f = await S.api.fleetUntil((x) => wOf(x, 'self')?.online, 8000, S.alive(w1));
  await S.api.fleetUntil((x) => wOf(x, 'self').exam_at, 10000, S.alive(w1));
  const keyFile = join(wdir, 'worker-key');
  const key = readFileSync(keyFile, 'utf8').trim();
  assert.match(key, /^shw_/);
  assert.equal(statSync(keyFile).mode & 0o077, 0, 'key file private');
  const h1 = keyHash(S.hub, 'self');
  assert.ok(h1);
  assert.ok(!w1.out().includes(key), 'the key is not logged');
  // restart: same DATA_DIR, still has ENROLL_TOKEN: it must not enroll again (the key hash is unchanged)
  await w1.stop();
  const w2 = S.startWorker({ name: 'self', noKey: true, env });
  const t0 = Date.now();
  f = await S.api.fleetUntil((x) => wOf(x, 'self').online && Date.parse(wOf(x, 'self').last_seen) > t0 - 500, 5000, S.alive(w2));
  assert.ok(Date.now() - t0 <= 5000);
  assert.equal(keyHash(S.hub, 'self'), h1, 'no second enrollment');
  assert.equal(readFileSync(keyFile, 'utf8').trim(), key);
  // and without ENROLL_TOKEN at all, the saved key is enough
  await w2.stop();
  const w3 = S.startWorker({ name: 'self', noKey: true, env: { DATA_DIR: wdir, CHROME_PATH: '/nonexistent' } });
  const t3 = Date.now();
  await S.api.fleetUntil((x) => wOf(x, 'self').online && Date.parse(wOf(x, 'self').last_seen) > t3 - 500, 5000, S.alive(w3));
  assert.equal(keyHash(S.hub, 'self'), h1);
});

test('AC-06.9 a worker with a wrong ENROLL_TOKEN exits at once (does not hang); with no key and no token it exits', { timeout: 10_000 }, async (t) => {
  const S = await stack(t, { site: false, hubEnv: { ENROLL_TOKEN: TOKEN } });
  const run = (env) => { const w = startWorker({ hubUrl: S.hub.url, key: undefined, name: 'bad', env }); S.workers.push(w); return new Promise((res, rej) => { const tm = setTimeout(() => rej(new Error('worker did not exit in 8 s')), 8000); w.child.once('exit', (c) => (clearTimeout(tm), res({ code: c, out: w.out() }))); }); };
  const a = await run({ ENROLL_TOKEN: 'nope', DATA_DIR: tmp() });
  assert.notEqual(a.code, 0, a.out);
  assert.match(a.out, /enroll/i);
  const b = await run({ DATA_DIR: tmp() });
  assert.notEqual(b.code, 0);
});
