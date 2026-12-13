// QA slice 01: AC-01.1 (validation), AC-01.2 (defaults), AC-01.11 (auth). Hub only, no SSRF allow list.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHub, mkKey, api, cleanup } from './harness.mjs';

let hub, A, B, W, ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
before(async () => {
  hub = await startHub();
  A = api(hub.url, mkKey(hub, 'client', 'alpha'));
  B = api(hub.url, mkKey(hub, 'client', 'beta'));
  W = api(hub.url, mkKey(hub, 'worker', 'wk'));
});
after(async () => { await hub.stop(); cleanup(); });

const msgs = (r) => (Array.isArray(r.json?.message) ? r.json.message : [r.json?.message]).join(' | ');
const ok = { url: 'http://93.184.216.34/page', engine: 'http' };

test('AC-01.1 control: a public IP url is accepted with 202 + ULID id + queued', async () => {
  const r = await A.submit(ok);
  assert.equal(r.status, 202, r.text);
  assert.match(r.json.id, ULID_RE);
  assert.equal(r.json.status, 'queued');
  const r2 = await A.submit(ok);
  assert.notEqual(r.json.id, r2.json.id, 'same url must not give same id');
  assert.ok(r.json.id < r2.json.id, 'ids sort in submit order');
});

test('AC-01.1 missing / malformed / non-http urls → 400 with a url reason', async () => {
  for (const [label, body] of [
    ['missing url', { engine: 'http' }],
    ['empty url', { url: '', engine: 'http' }],
    ['non-string url', { url: 42, engine: 'http' }],
    ['not a url', { url: 'not a url', engine: 'http' }],
    ['ftp', { url: 'ftp://example.com/f', engine: 'http' }],
    ['file', { url: 'file:///etc/passwd', engine: 'http' }],
    ['javascript', { url: 'javascript:alert(1)', engine: 'http' }],
    ['credentials user:pass', { url: 'http://user:pw@93.184.216.34/', engine: 'http' }],
    ['credentials user only', { url: 'http://user@93.184.216.34/', engine: 'http' }],
    ['url > 8 KB', { url: 'http://93.184.216.34/' + 'a'.repeat(9000), engine: 'http' }],
  ]) {
    const r = await A.submit(body);
    assert.equal(r.status, 400, `${label}: ${r.status} ${r.text}`);
    assert.ok(Array.isArray(r.json.message) && r.json.message.length >= 1, `${label}: message array`);
    assert.match(msgs(r), /url/i, `${label}: names the url field: ${msgs(r)}`);
  }
});

test('AC-01.1 every private / reserved target is refused, also via odd spellings and DNS', async () => {
  const targets = [
    '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '127.255.0.9',
    '169.254.169.254', '169.254.0.1', '100.64.0.1', '100.127.255.255', '224.0.0.1', '239.255.255.255', '255.255.255.255', '0.0.0.0',
    '[::1]', '[fc00::1]', '[fd12:3456::1]', '[fe80::1]', '[febf::1]', '[ff02::1]', '[::]', '[::ffff:10.0.0.1]', '[::ffff:7f00:1]', '[::ffff:a9fe:a9fe]',
    '2130706433', '0x7f.1', '017700000001', '127.1', 'localhost', 'LOCALHOST', 'localhost.',
  ];
  for (const t of targets) {
    const r = await A.submit({ url: `http://${t}/x`, engine: 'http' });
    assert.equal(r.status, 400, `${t}: ${r.status} ${r.text}`);
    assert.match(msgs(r), /url/i, t);
  }
  // just outside the private ranges stay public
  for (const t of ['172.32.0.1', '100.128.0.1', '172.15.255.255', '11.0.0.1', '169.253.0.1']) {
    const r = await A.submit({ url: `http://${t}/x`, engine: 'http' });
    assert.equal(r.status, 202, `${t} should pass: ${r.text}`);
  }
  // redirects of the same kind: userinfo trick
  assert.equal((await A.submit({ url: 'http://93.184.216.34@127.0.0.1/', engine: 'http' })).status, 400);
});

test('AC-01.1 schema rejections: http+script, unknown fields, big script, tags', async () => {
  let r = await A.submit({ ...ok, script: '1+1' });
  assert.equal(r.status, 400);
  assert.match(msgs(r), /script/);

  r = await A.submit({ ...ok, bogus: 1 });
  assert.equal(r.status, 400);
  assert.match(msgs(r), /bogus/);

  r = await A.submit({ ...ok, wait: { timeout_ms: 1000, nope: true } });
  assert.equal(r.status, 400, 'nested unknown field');

  // 256 KB = 262144 bytes: exactly that passes, one byte more fails; multi-byte chars count as bytes
  const exact = 'a'.repeat(262144);
  assert.equal((await A.submit({ url: ok.url, script: exact })).status, 202, 'exactly 256 KB passes');
  r = await A.submit({ url: ok.url, script: 'a'.repeat(262145) });
  assert.equal(r.status, 400);
  assert.match(msgs(r), /script/);
  r = await A.submit({ url: ok.url, script: 'é'.repeat(131073) }); // 262146 bytes, 131073 chars
  assert.equal(r.status, 400, 'bytes, not characters');

  const tags = (k) => Object.fromEntries(Array.from({ length: k }, (_, i) => [`k${i}`, 'v']));
  assert.equal((await A.submit({ ...ok, tags: tags(10) })).status, 202, '10 tags pass');
  r = await A.submit({ ...ok, tags: tags(11) });
  assert.equal(r.status, 400);
  assert.match(msgs(r), /tags/);
});

test('AC-01.1 more bad input never 500s: wrong types, junk bodies, bad enums', async () => {
  for (const body of [
    { ...ok, engine: 'curl' }, { ...ok, priority: 'urgent' }, { ...ok, wait: { timeout_ms: 'x' } }, { ...ok, wait: { timeout_ms: 5 } },
    { ...ok, accept_status: [] }, { ...ok, accept_status: ['9xx'] }, { ...ok, accept_status: [99] }, { ...ok, retry: { count: -1 } }, { ...ok, retry: { count: 99 } },
    { ...ok, pacing: { gap_ms: [5, 1] } }, { ...ok, return: ['everything'] }, { ...ok, proxy: 'a b c' }, { ...ok, tags: { a: 1 } }, { ...ok, max_age_s: -1 },
    { ...ok, client_ref: 5 }, { ...ok, browser: { headless: true } }, [], 'text', null, 42,
  ]) {
    const r = await A.call('POST', '/v1/jobs', body);
    assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 80)} → ${r.status} ${r.text.slice(0, 200)}`);
  }
  for (const raw of ['{not json', '', '{"url":']) {
    const r = await A.call('POST', '/v1/jobs', raw);
    assert.ok(r.status === 400, `raw ${JSON.stringify(raw)} → ${r.status}`);
  }
});

test('AC-01.2 GET shows the stored spec with every blueprint default (browser engine)', async () => {
  const r = await A.submit({ url: 'http://93.184.216.34/d' });
  assert.equal(r.status, 202, r.text);
  const j = (await A.get(r.json.id)).json;
  assert.equal(j.status, 'queued');
  assert.equal(j.id, r.json.id);
  const s = j.spec;
  assert.equal(s.url, 'http://93.184.216.34/d');
  assert.equal(s.engine, 'browser');
  assert.deepEqual(s.browser, { headless: false, device: 'desktop', user_agent: null, locale: null, timezone: null, geolocation: null, block: ['image', 'font', 'media'] });
  assert.deepEqual(s.request, { headers: {}, cookies: [] });
  assert.deepEqual(s.wait, { until: 'domcontentloaded', timeout_ms: 30000, selector: null, selector_timeout_ms: 10000 });
  assert.equal(s.script, null);
  assert.equal(s.script_timeout_ms, 15000);
  assert.deepEqual(s.return, ['html']);
  assert.equal(s.proxy, 'any');
  assert.deepEqual(s.accept_status, ['2xx']);
  assert.deepEqual(s.retry, { count: 2, on: ['timeout', 'network', 'blocked', 'http_5xx'] });
  assert.deepEqual(s.pacing, { gap_ms: [1000, 3000] });
  assert.equal(s.max_age_s, 86400);
  assert.equal(s.priority, 'bulk');
  assert.equal(s.deadline_s, null);
  assert.deepEqual(s.requires, []);
  assert.deepEqual(s.tags, {});
  assert.equal(s.client_ref, null);
  assert.equal(j.lane, 'bulk');
  assert.equal(j.result, null);
  assert.equal(j.error, null);
  assert.deepEqual(j.attempts, []);
});

test('AC-01.2 http engine: no browser block; return default depends on script; given values are kept', async () => {
  const r = await A.submit({ url: 'http://93.184.216.34/h', engine: 'http' });
  const s = (await A.get(r.json.id)).json.spec;
  assert.equal(s.engine, 'http');
  assert.ok(s.browser === undefined || s.browser === null, 'no browser block for http');
  assert.deepEqual(s.return, ['html']);

  const r2 = await A.submit({ url: 'http://93.184.216.34/s', script: '(async()=>1)()' });
  assert.deepEqual((await A.get(r2.json.id)).json.spec.return, []);

  const given = { url: 'http://93.184.216.34/g', engine: 'http', priority: 'priority', max_age_s: 0, accept_status: [404, '5xx'], retry: { count: 0 }, tags: { project: 'x' }, client_ref: 'c:1', return: ['headers'], wait: { timeout_ms: 1234 } };
  const g = (await A.get((await A.submit(given)).json.id)).json.spec;
  assert.equal(g.priority, 'priority');
  assert.equal(g.max_age_s, 0);
  assert.deepEqual(g.accept_status, [404, '5xx']);
  assert.deepEqual(g.retry, { count: 0, on: ['timeout', 'network', 'blocked', 'http_5xx'] });
  assert.deepEqual(g.tags, { project: 'x' });
  assert.equal(g.client_ref, 'c:1');
  assert.deepEqual(g.return, ['headers']);
  assert.equal(g.wait.timeout_ms, 1234);
  assert.equal(g.wait.until, 'domcontentloaded');
});

test('AC-01.11 auth: wrong key kind on either side, no/garbage key, unknown id, other client', async () => {
  const j = (await A.submit(ok)).json.id;

  // client key on worker routes, worker key on client routes → 401/403
  for (const [m, p, body] of [['POST', '/v1/worker/claim', { free: 1, labels: ['http'], version: 'x' }], ['POST', '/v1/worker/lease', { attempt_ids: [] }], ['POST', '/v1/worker/result', { attempt_id: 'x' }]]) {
    const r = await A.call(m, p, body);
    assert.ok([401, 403].includes(r.status), `client key on ${p}: ${r.status}`);
  }
  for (const [m, p, body] of [['POST', '/v1/jobs', ok], ['GET', `/v1/jobs/${j}`], ['DELETE', `/v1/jobs/${j}`]]) {
    const r = await W.call(m, p, body);
    assert.ok([401, 403].includes(r.status), `worker key on ${m} ${p}: ${r.status}`);
  }
  // the worker key did not cancel it
  assert.equal((await A.get(j)).json.status, 'queued');

  // no key, garbage key, malformed header
  for (const key of [undefined, 'shk_nope', 'shw_nope', 'garbage']) {
    const r = await api(hub.url, key).submit(ok);
    assert.ok([401, 403].includes(r.status), `key ${key}: ${r.status}`);
    const w = await api(hub.url, key).call('POST', '/v1/worker/claim', { free: 1, labels: ['http'], version: 'x' });
    assert.ok([401, 403].includes(w.status), `worker route key ${key}: ${w.status}`);
  }
  const bad = await fetch(hub.url + '/v1/jobs', { method: 'POST', headers: { authorization: 'Basic abc', 'content-type': 'application/json' }, body: JSON.stringify(ok) });
  assert.ok([401, 403].includes(bad.status));

  // unknown ids: well-formed ULID and junk
  for (const id of ['01HZZZZZZZZZZZZZZZZZZZZZZZ', 'nope', '../../etc', '%00']) {
    assert.equal((await A.get(id)).status, 404, `GET ${id}`);
    assert.equal((await A.del(id)).status, 404, `DELETE ${id}`);
  }
  // another client's job: 404 on GET and DELETE, and it is untouched
  assert.equal((await B.get(j)).status, 404);
  assert.equal((await B.del(j)).status, 404);
  assert.equal((await A.get(j)).json.status, 'queued');
  // B can submit its own and A cannot see it
  const bj = (await B.submit(ok)).json.id;
  assert.equal((await A.get(bj)).status, 404);
  assert.equal((await B.get(bj)).status, 200);
});

test('AC-01.11 revoked client key → 401 on jobs (client keys stay the identity)', async () => {
  const k = mkKey(hub, 'client', 'gamma');
  const G = api(hub.url, k);
  assert.equal((await G.submit(ok)).status, 202);
  const { spawnSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { ROOT } = await import('./harness.mjs');
  const r = spawnSync('node', [join(ROOT, 'dist/src/hub/key-cli.js'), 'revoke', 'gamma'], { env: { ...process.env, DATA_DIR: hub.dataDir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((await G.submit(ok)).status, 401);
});
