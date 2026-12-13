import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity, JobSpec } from '../src/contract/index.js';

const id = (o: object) => identity(JobSpec.parse({ url: 'http://Example.com:80/p?b=1&a=2#frag', ...o }));
const BASE = id({});

test('AC-04.1 same identity: key order, implicit vs written-out defaults, host case / default port / fragment', () => {
  assert.equal(id({ url: 'HTTP://EXAMPLE.COM/p?b=1&a=2' }), BASE);
  assert.equal(id({ url: 'http://example.com:80/p?b=1&a=2#other' }), BASE);
  assert.equal(id({ proxy: 'any', accept_status: ['2xx'], return: ['html'], engine: 'browser', script: null }), BASE);
  assert.equal(id({ wait: { selector_timeout_ms: 10000, timeout_ms: 30000, until: 'domcontentloaded' }, request: { cookies: [], headers: {} } }), BASE);
  assert.equal(id({ browser: { block: ['media', 'font', 'image'], headless: false } }), BASE);
  assert.equal(id({ tags: { a: 'b' }, priority: 'priority', retry: { count: 0 }, client_ref: 'x', max_age_s: 5, deadline_s: 9, pacing: { gap_ms: [0, 0] } }), BASE);
  assert.equal(id({ request: { headers: { b: '2', a: '1' } } }), id({ request: { headers: { a: '1', b: '2' } } }));
});

test('AC-04.1 different identity: script, headers, cookies, return, proxy, accept_status, engine, query, wait, browser', () => {
  const other = new Set([
    BASE,
    id({ script: 'return 1' }),
    id({ request: { headers: { a: '1' } } }),
    id({ request: { headers: { a: '2' } } }),
    id({ request: { cookies: [{ name: 'a', value: '1', url: 'http://example.com/' }] } }),
    id({ return: ['html', 'headers'] }),
    id({ proxy: 'direct' }),
    id({ accept_status: ['2xx', 404] }),
    id({ engine: 'http' }),
    id({ url: 'http://example.com/p?a=2&b=1' }),
    id({ url: 'http://example.com:81/p?b=1&a=2' }),
    id({ wait: { selector: '#x' } }),
    id({ browser: { headless: true } }),
  ]);
  assert.equal(other.size, 13);
});
