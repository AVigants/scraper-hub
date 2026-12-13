// AC-02.1 .2 .3 .4 .5 .7 .13 .14: one hub + one headless worker (2 slots), black-box over HTTP.
// `script` is an expression evaluated in the page (blueprint job spec), a promise is awaited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stack, bspec, hspec, JSMARK, sleep } from './harness.mjs';

let S;
test('setup', async (t) => { S = await stack(t, { slots: 2 }); });
const run = (extra, path) => S.api.run(bspec(S.u(path), extra));
const echoed = (html) => JSON.parse(html.match(/<pre[^>]*>(.*?)<\/pre>/s)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

test('AC-02.1 JS-rendered marker only with engine browser', async () => {
  const b = await run({}, '/js');
  assert.equal(b.result.outcome, 'ok');
  assert.ok(b.result.html.includes(JSMARK), 'browser html has the rendered marker');
  const h = await S.api.run(hspec(S.u('/js')));
  assert.equal(h.result.outcome, 'ok');
  assert.ok(!h.result.html.includes(JSMARK), 'http html must not have it');
});

test('AC-02.2 script → data; async 500 ms; throw → script_error (no retry); function / node → script_error; timeout', async () => {
  let j = await run({ script: '({a: 1, b: [1,2], c: "x"})' }, '/static');
  assert.equal(j.result.outcome, 'ok');
  assert.deepEqual(j.result.data, { a: 1, b: [1, 2], c: 'x' });
  assert.ok(!('html' in j.result), 'script and no return → no html');
  const t0 = Date.now();
  j = await run({ script: '(async () => { await new Promise(r => setTimeout(r, 500)); return "waited" })()' }, '/static');
  assert.equal(j.result.data, 'waited');
  assert.ok(Date.now() - t0 >= 500);
  const before = S.site.hits('/static');
  j = await S.api.run(bspec(S.u('/static'), { script: '(() => { throw new Error("custom-boom") })()', retry: { count: 2 } }));
  assert.equal(j.result.outcome, 'script_error');
  assert.match(JSON.stringify(j), /custom-boom/, 'the message reaches the caller');
  assert.equal(j.attempts.length, 1, 'script_error is not retried');
  assert.equal(S.site.hits('/static') - before, 1);
  j = await run({ script: '(function () {})' }, '/static');
  assert.equal(j.result.outcome, 'script_error', 'function');
  j = await run({ script: 'document.body' }, '/static');
  assert.equal(j.result.outcome, 'script_error', 'DOM node');
  j = await run({ script: '(() => 1)' }, '/static');
  assert.equal(j.result.outcome, 'script_error', 'arrow function');
  const t1 = Date.now();
  j = await run({ script: 'new Promise(r => setTimeout(() => r(1), 8000))', script_timeout_ms: 1000 }, '/static');
  assert.equal(j.result.outcome, 'timeout');
  assert.ok(Date.now() - t1 < 6000, 'ends near script_timeout_ms, not 8 s');
  j = await run({ script: '7' }, '/static');
  assert.equal(j.result.data, 7, 'worker fine afterwards');
});

test('AC-02.3 wait.selector found on the 3 s page before the script; never-appearing → timeout', async () => {
  const t0 = Date.now();
  let j = await run({ wait: { selector: '#late' }, script: 'document.querySelector("#late").textContent' }, '/late');
  assert.equal(j.result.outcome, 'ok');
  assert.equal(j.result.data, 'LATE-OK');
  assert.ok(Date.now() - t0 >= 2500);
  const t1 = Date.now();
  j = await run({ wait: { selector: '#nope', selector_timeout_ms: 1500 } }, '/never-sel');
  assert.equal(j.result.outcome, 'timeout');
  const dt = Date.now() - t1;
  assert.ok(dt >= 1400 && dt < 6000, 'timeout after selector_timeout_ms, got ' + dt);
});

test('AC-02.4 UA, headers, cookies, locale, timezone reach the page', async () => {
  const j = await run({
    return: ['html'],
    browser: { user_agent: 'QA-UA/9.9 (test)', locale: 'de-DE', timezone: 'Europe/Berlin' },
    request: { headers: { 'X-QA': 'hello' }, cookies: [{ name: 'qa', value: 'cookie1' }] },
    script: '({lang: navigator.language, langs: navigator.languages, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, ua: navigator.userAgent, cookie: document.cookie})',
  }, '/echo');
  assert.equal(j.result.outcome, 'ok');
  assert.equal(j.result.data.lang, 'de-DE');
  assert.equal(j.result.data.langs[0], 'de-DE');
  assert.equal(j.result.data.tz, 'Europe/Berlin');
  assert.equal(j.result.data.ua, 'QA-UA/9.9 (test)');
  assert.match(j.result.data.cookie, /qa=cookie1/);
  const e = echoed(j.result.html);
  assert.equal(e['user-agent'], 'QA-UA/9.9 (test)');
  assert.equal(e['x-qa'], 'hello');
  assert.match(e['accept-language'], /^de-DE/);
  assert.match(e.cookie, /qa=cookie1/);
  const j2 = await run({ return: ['html'], browser: { locale: 'de-DE' }, request: { headers: { 'accept-language': 'fr-FR' } } }, '/echo');
  assert.match(echoed(j2.result.html)['accept-language'], /^fr-FR/, 'an explicit header beats locale');
});

test('AC-02.4 geolocation and mobile device', async () => {
  let j = await run({
    browser: { geolocation: { latitude: 52.52, longitude: 13.405, accuracy: 10 } },
    script: 'new Promise(r => navigator.geolocation.getCurrentPosition(p => r({lat: p.coords.latitude, lng: p.coords.longitude}), e => r({err: e.message})))',
  }, '/static');
  assert.deepEqual(j.result.data, { lat: 52.52, lng: 13.405 });
  j = await run({ browser: { device: 'mobile' }, script: '({w: window.innerWidth, touch: navigator.maxTouchPoints, ontouch: "ontouchstart" in window})' }, '/static');
  assert.equal(j.result.data.w, 390);
  assert.ok(j.result.data.touch > 0 || j.result.data.ontouch, 'touch: ' + JSON.stringify(j.result.data));
  j = await run({ script: '({w: window.innerWidth, touch: navigator.maxTouchPoints})' }, '/static');
  assert.equal(j.result.data.w, 1366);
  assert.equal(j.result.data.touch, 0);
});

test('AC-02.5 block image: the fixture never gets the image request, and does without block', async () => {
  let id = 'blk' + Date.now();
  let j = await run({ browser: { block: ['image'] } }, '/img-page?id=' + id);
  assert.equal(j.result.outcome, 'ok');
  await sleep(500);
  assert.equal(S.site.hits('/img.png?id=' + id), 0, 'blocked');
  id = 'open' + Date.now();
  await run({ browser: { block: [] } }, '/img-page?id=' + id);
  await sleep(500);
  assert.equal(S.site.hits('/img.png?id=' + id), 1, 'not blocked');
});

test('AC-02.7 JS redirect on DOMContentLoaded → target page, final_url = target', async () => {
  for (const p of ['/jsredirect', '/jsredirect-late']) {
    const j = await run({ return: ['html'] }, p);
    assert.equal(j.result.outcome, 'ok', p);
    assert.ok(j.result.html.includes('TARGET-PAGE'), p + ': ' + j.result.html.slice(0, 200));
    assert.match(j.result.final_url, /\/target\?from=/, p);
  }
});

test('AC-02.13 navigator.webdriver false; launch args', async () => {
  const j = await run({ script: 'navigator.webdriver' }, '/static');
  assert.strictEqual(j.result.data, false);
  const mains = S.worker.browsers();
  assert.equal(mains.length, 1, 'one browser: ' + mains.map((m) => m.cmd).join('|'));
  assert.match(mains[0].cmd, /--disable-blink-features=AutomationControlled/);
  for (const p of S.worker.tree()) assert.doesNotMatch(p.cmd, /--no-sandbox/);
  // headful as well
  const h = await S.api.run(bspec(S.u('/static'), { browser: { headless: false }, script: 'navigator.webdriver' }));
  assert.strictEqual(h.result.data, false);
  for (const p of S.worker.browsers()) { assert.match(p.cmd, /AutomationControlled/); assert.doesNotMatch(p.cmd, /--no-sandbox/); }
});

test('AC-02.14 extras only when requested', async () => {
  const keys = (r) => ['html', 'headers', 'cookies', 'console'].filter((k) => k in r);
  let j = await run({}, '/console');
  assert.deepEqual(keys(j.result), ['html'], 'default = html only');
  j = await run({ script: '1', return: [] }, '/console');
  assert.deepEqual(keys(j.result), []);
  j = await run({ return: ['headers'] }, '/echo');
  assert.deepEqual(keys(j.result), ['headers']);
  assert.equal(j.result.headers['x-qa-resp'], 'yes', 'main document response headers');
  j = await run({ return: ['cookies'] }, '/cookie-set');
  assert.deepEqual(keys(j.result), ['cookies']);
  const names = j.result.cookies.map((c) => c.name);
  assert.ok(names.includes('a') && names.includes('b'), JSON.stringify(j.result.cookies));
  j = await run({ return: ['console'] }, '/console');
  assert.deepEqual(keys(j.result), ['console']);
  const txt = JSON.stringify(j.result.console);
  assert.ok(txt.includes('hello-log') && txt.includes('hello-warn') && txt.includes('hello-error'), txt);
  j = await run({ return: ['html', 'headers', 'cookies', 'console'] }, '/console');
  assert.deepEqual(keys(j.result), ['html', 'headers', 'cookies', 'console']);
});
