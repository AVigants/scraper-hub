import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, JobSpec, ulid, validateUrl, WorkerResult } from '../src/contract/index.js';
import { classify } from '../src/worker/http-engine.js';

const parse = (o: object) => JobSpec.safeParse(o);

test('AC-01.2 every blueprint default is filled in (browser engine)', () => {
  const s = JobSpec.parse({ url: 'https://example.com/' });
  assert.deepEqual(s, {
    url: 'https://example.com/',
    engine: 'browser',
    browser: { headless: false, device: 'desktop', user_agent: null, locale: null, timezone: null, geolocation: null, block: ['image', 'font', 'media'] },
    request: { headers: {}, cookies: [] },
    wait: { until: 'domcontentloaded', timeout_ms: 30000, selector: null, selector_timeout_ms: 10000 },
    script: null,
    script_timeout_ms: 15000,
    return: ['html'],
    proxy: 'any',
    accept_status: ['2xx'],
    retry: { count: 2, on: ['timeout', 'network', 'blocked', 'http_5xx'] },
    pacing: { gap_ms: [1000, 3000] },
    max_age_s: 86400,
    priority: 'bulk',
    deadline_s: null,
    requires: [],
    tags: {},
    client_ref: null,
  });
});

test('AC-01.2 http engine has no browser block; return defaults by script; parsing a stored spec changes nothing', () => {
  const http = JobSpec.parse({ url: 'https://example.com/', engine: 'http' });
  assert.equal(http.browser, undefined);
  assert.deepEqual(http.return, ['html']);
  assert.deepEqual(JobSpec.parse(http), http);
  const withScript = JobSpec.parse({ url: 'https://example.com/', script: '1' });
  assert.deepEqual(withScript.return, []);
  assert.deepEqual(JobSpec.parse(withScript), withScript);
  assert.deepEqual(JobSpec.parse({ url: 'https://example.com/', return: ['headers'] }).return, ['headers']);
});

test('AC-01.1 schema rejections: unknown fields (also nested), http+script, http+browser, big script, many tags', () => {
  const base = { url: 'https://example.com/' };
  assert.equal(parse({ ...base, bogus: 1 }).success, false);
  assert.equal(parse({ ...base, wait: { nope: 1 } }).success, false);
  assert.equal(parse({ ...base, engine: 'http', script: '1' }).success, false);
  assert.equal(parse({ ...base, engine: 'http', browser: {} }).success, false);
  assert.equal(parse({ ...base, script: 'x'.repeat(256 * 1024) }).success, true);
  assert.equal(parse({ ...base, script: 'x'.repeat(256 * 1024 + 1) }).success, false);
  const tags = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, 'v']));
  assert.equal(parse({ ...base, tags: tags(10) }).success, true);
  assert.equal(parse({ ...base, tags: tags(11) }).success, false);
  assert.equal(parse({ ...base, accept_status: ['2xx', 404] }).success, true);
  assert.equal(parse({ ...base, accept_status: ['9xx'] }).success, false);
});

test('ULIDs are sortable, unique and monotonic inside one millisecond (never a hash of the URL)', () => {
  const ids = Array.from({ length: 2000 }, () => ulid());
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), ids);
  assert.match(ids[0], /^[0-9A-HJKMNP-TV-Z]{26}$/);
  const a = ulid();
  assert.ok(ulid(Date.now() - 60_000) > a, 'a clock that steps back never produces a smaller id');
});

test('AC-01.1 isPrivateIp covers the reserved ranges, including IPv4-mapped IPv6 in hex form', () => {
  const priv = ['0.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'febf::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe'];
  for (const ip of priv) assert.equal(isPrivateIp(ip), true, ip);
  const pub = ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '::ffff:808:808'];
  for (const ip of pub) assert.equal(isPrivateIp(ip), false, ip);
});

test('AC-01.1 validateUrl: scheme, credentials, literals, localhost by DNS, allow list is matched before DNS', async () => {
  const bad = ['ftp://example.com/', 'http://user:pw@example.com/', 'http://10.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://localhost/', 'file:///etc/passwd', 'nonsense'];
  for (const u of bad) assert.equal((await validateUrl(u)).ok, false, u);
  assert.equal((await validateUrl('http://127.0.0.1:9/')).ok, false);
  assert.equal((await validateUrl('http://127.0.0.1:9/', ['127.0.0.1'])).ok, true);
  assert.equal((await validateUrl('http://localhost:9/', ['127.0.0.1'])).ok, false);
  assert.equal((await validateUrl('http://8.8.8.8/')).ok, true);
});

test('AC-01.4 classify: the body and block-shaped statuses decide, accept_status never rescues a block', () => {
  const html = '<html>hello</html>';
  const challenge = '<title>Just a moment...</title>';
  assert.equal(classify(200, html, ['2xx']), 'ok');
  assert.equal(classify(404, html, [404]), 'ok');
  assert.equal(classify(404, html, ['2xx']), 'http_4xx');
  assert.equal(classify(500, html, ['2xx']), 'http_5xx');
  assert.equal(classify(200, challenge, ['2xx']), 'blocked');
  assert.equal(classify(503, challenge, ['2xx']), 'blocked');
  for (const s of [401, 402, 403, 407, 429]) assert.equal(classify(s, html, [s, '4xx']), 'blocked', String(s));
});

test('AC-01.14 worker results only take ISO 8601 UTC timestamps', () => {
  const base = { attempt_id: 'a', outcome: 'ok' };
  assert.equal(WorkerResult.safeParse({ ...base, scraped_at: new Date().toISOString() }).success, true);
  assert.equal(WorkerResult.safeParse({ ...base, scraped_at: '7/30/2026, 5:16:36 PM' }).success, false);
  assert.equal(WorkerResult.safeParse({ ...base, scraped_at: '2026-07-30T17:16:36+02:00' }).success, false);
});
