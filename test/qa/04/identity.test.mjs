// AC-04.1 identity: unit (dist/src/contract identity()) plus black-box through the cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { ROOT, stack, spec, uniq } from './harness.mjs';

const { identity, JobSpec } = await import(pathToFileURL(join(ROOT, 'dist/src/contract/index.js')).href);
const id = (s) => identity(JobSpec.parse(s));
const U = 'http://127.0.0.1:8080/p?a=1&b=2';
const base = { url: U, engine: 'http' };
const brow = { url: U, engine: 'browser' };

test('AC-04.1 same identity: key order, implicit defaults, host case, default port, fragment', () => {
  const ref = id(base);
  assert.equal(id({ engine: 'http', url: U }), ref);
  assert.equal(id({ ...base, return: ['html'], proxy: 'any', accept_status: ['2xx'], request: { headers: {}, cookies: [] }, wait: { until: 'domcontentloaded', timeout_ms: 30000, selector: null, selector_timeout_ms: 10000 } }), ref);
  assert.equal(id({ ...base, wait: { selector_timeout_ms: 10000, timeout_ms: 30000, until: 'domcontentloaded' } }), ref);
  assert.equal(id({ ...base, url: 'HTTP://127.0.0.1:8080/p?a=1&b=2#frag' }), ref);
  assert.equal(id({ ...base, url: 'http://127.0.0.1:8080/p?a=1&b=2#' }), ref);
  const a = id({ url: 'http://Example.COM/x?q=1', engine: 'http' });
  assert.equal(id({ url: 'http://example.com:80/x?q=1#top', engine: 'http' }), a);
  assert.equal(id({ url: 'https://EXAMPLE.com:443/x', engine: 'http' }), id({ url: 'https://example.com/x', engine: 'http' }));
  assert.equal(id({ url: 'http://example.com/x?q=1', engine: 'http' }), a);
  // defaults written out vs implicit for the browser engine
  assert.equal(id(brow), id({ ...brow, browser: { headless: false, device: 'desktop', user_agent: null, locale: null, timezone: null, geolocation: null, block: ['image', 'font', 'media'] } }));
  assert.equal(id(brow), id({ ...brow, return: ['html'] }));
});

test('AC-04.1 same identity: tags, priority, retry, client_ref, max_age_s, deadline_s, pacing', () => {
  const ref = id(base);
  for (const extra of [
    { tags: { a: 'b' } }, { priority: 'priority' }, { retry: { count: 0 } }, { retry: { count: 5, on: ['timeout'] } }, { client_ref: 'x' },
    { max_age_s: 0 }, { max_age_s: 5 }, { deadline_s: 10 }, { pacing: { gap_ms: [0, 0] } }, { pacing: { gap_ms: [5, 9] } },
  ]) assert.equal(id({ ...base, ...extra }), ref, JSON.stringify(extra));
});

test('AC-04.1 different identity: script, headers, cookies, return, proxy, accept_status, engine, url query, wait', () => {
  const ref = id(brow);
  const diff = (b, extra) => assert.notEqual(id({ ...b, ...extra }), id(b), JSON.stringify(extra));
  for (const extra of [
    { script: 'return 1' }, { request: { headers: { 'x-a': '1' } } }, { request: { cookies: [{ name: 'a', value: 'b', url: 'http://127.0.0.1:8080/' }] } },
    { return: ['html', 'headers'] }, { return: ['cookies'] }, { proxy: 'direct' }, { proxy: 'se' }, { accept_status: [404] }, { accept_status: ['2xx', '3xx'] },
    { url: 'http://127.0.0.1:8080/p?a=1&b=3' }, { url: 'http://127.0.0.1:8080/p?b=2&a=1' }, { url: 'http://127.0.0.1:8080/q?a=1&b=2' },
    { wait: { until: 'load' } }, { wait: { selector: '#x' } }, { browser: { headless: true } }, { browser: { device: 'mobile' } }, { browser: { user_agent: 'x' } },
  ]) diff(brow, extra);
  assert.notEqual(id(base), id({ ...base, engine: 'browser' }));
  assert.notEqual(id({ ...base, request: { headers: { a: '1' } } }), id({ ...base, request: { headers: { a: '2' } } }));
  assert.notEqual(ref, id({ ...brow, script: 'x', return: ['console'] }));
});

test('AC-04.1 black-box: variants of one spec share a cached result, changed ones scrape again', async (t) => {
  const s = await stack(t);
  const { site, api } = s;
  const u = `${site.url}/count?k=ident1`;
  const first = await api.submit(spec(u, { client_ref: 'one', tags: { t: '1' } }));
  assert.equal(first.status, 202);
  const done = await api.until(first.json.id);
  assert.equal(done.status, 'done');
  assert.equal(site.hits('/count?k=ident1'), 1);
  const upper = u.replace('127.0.0.1', '127.0.0.1').replace('http://', 'HTTP://');
  const variants = [
    spec(upper + '#frag', { priority: 'bulk', retry: { count: 1 } }),
    spec(u, { max_age_s: 100, deadline_s: 500, pacing: { gap_ms: [1, 2] } }),
    { engine: 'http', url: u, client_ref: 'zz', tags: { x: 'y' }, return: ['html'], accept_status: ['2xx'], proxy: 'any' },
  ];
  for (const v of variants) {
    const r = await api.submit(v);
    assert.equal(r.status, 202, r.text);
    const j = await api.get(r.json.id);
    assert.equal(j.json.status, 'done', 'born done: ' + j.text);
    assert.equal(j.json.cached, true);
    assert.ok(j.json.age_s >= 0);
    assert.equal(j.json.result.html, done.result.html);
  }
  assert.equal(site.hits('/count?k=ident1'), 1);
  // differing: headers, accept_status, return, proxy each run again
  const changed = [
    spec(u, { request: { headers: { 'x-qa': '1' } } }), spec(u, { accept_status: [200, 404] }), spec(u, { return: ['html', 'headers'] }),
    spec(u + '&z=1'),
  ];
  for (const v of changed) {
    const r = await api.submit(v);
    const j = await api.until(r.json.id);
    assert.equal(j.status, 'done', JSON.stringify(j));
    assert.equal(j.cached, false, JSON.stringify(v));
  }
  assert.equal(site.hits('/count?k=ident1'), 5);
});
