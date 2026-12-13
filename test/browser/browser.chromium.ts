import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { sleep } from '../helpers/api.js';
import './pool.cases.js';
import './exam.cases.js'; // slice 06: real browser workers sitting the exam (one process with the other Chromium cases)
import { makeStack } from '../helpers/stack.js';
import { JS_MARKER, MARKER } from '../fixtures/site.js';
import { startFakeBq, until } from '../helpers/bq.js';
import { rmDir, tempDir } from '../helpers/hub.js';

const t = makeStack();
after(t.cleanup);
const { uniq, run } = t;

// One worker with one slot, shared by every test here (the "never clears" test starts its own, with a short budget).
const SCRIPT_PAGE = '/static';
let ctx: Awaited<ReturnType<typeof t.stack>>;
const setup = async () => (ctx ??= await t.stack());
const job = async (spec: object, ms?: number) => run(await setup(), { engine: 'browser', ...spec }, ms);

test('AC-02.1 a JS-rendered marker is in html with the browser engine and not with http', async () => {
  const s = await t.site();
  const browser = await job({ url: s.url + uniq('/js') });
  assert.equal(browser.result.outcome, 'ok', JSON.stringify(browser.result));
  assert.ok(browser.result.html.includes(JS_MARKER), browser.result.html);
  const http = await job({ engine: 'http', url: s.url + uniq('/js') });
  assert.equal(http.result.outcome, 'ok');
  assert.ok(!http.result.html.includes(JS_MARKER));
});

test('AC-02.2 script → data; async script; throw / function / node → script_error; timeout', async () => {
  const s = await t.site();
  const go = (script: string, extra: object = {}) => job({ url: s.url + uniq(SCRIPT_PAGE), script, ...extra });
  const ok = await go('({ a: 1, list: [1, 2], title: document.querySelector("h1").textContent })');
  assert.equal(ok.result.outcome, 'ok', JSON.stringify(ok.result));
  assert.deepEqual(ok.result.data, { a: 1, list: [1, 2], title: MARKER });
  assert.equal(ok.result.html, undefined, 'no html extra when a script is given and html is not requested');

  const t0 = Date.now();
  const slow = await go('(async () => { await new Promise((r) => setTimeout(r, 500)); return "late"; })()');
  assert.equal(slow.result.data, 'late');
  assert.ok(Date.now() - t0 >= 500);

  const bad = await go('(() => { throw new Error("kaboom") })()');
  assert.equal(bad.status, 'failed');
  assert.equal(bad.result.outcome, 'script_error');
  assert.match(bad.error.message, /kaboom/);
  assert.equal(bad.attempts.length, 1, 'a script_error is not retried');
  const rejected = await go('Promise.reject(new Error("nope"))');
  assert.equal(rejected.result.outcome, 'script_error');
  assert.match(rejected.error.message, /nope/);

  for (const [script, what] of [['(() => 1)', 'function'], ['document.body', 'node'], ['(() => {})()', 'undefined'], ['(() => { const o = {}; o.o = o; return o })()', 'circular']] as const) {
    const r = await go(script);
    assert.equal(r.result.outcome, 'script_error', what);
    assert.equal(r.status, 'failed', what);
  }

  const timeout = await go('new Promise(() => {})', { script_timeout_ms: 600 });
  assert.equal(timeout.result.outcome, 'timeout');
  assert.match(timeout.error.message, /script/);
  const next = await go('1 + 1'); // the slot and the browser still work
  assert.equal(next.result.data, 2);
});

test('AC-02.3 wait.selector: found on the 3 s page before the script runs; absent → timeout after selector_timeout_ms', async () => {
  const s = await t.site();
  const found = await job({ url: s.url + uniq('/late'), wait: { selector: '#late' }, script: 'document.querySelector("#late").textContent' });
  assert.equal(found.result.outcome, 'ok', JSON.stringify(found.result));
  assert.equal(found.result.data, `${MARKER} late`);
  const t0 = Date.now();
  const missing = await job({ url: s.url + uniq('/static'), wait: { selector: '#nope', selector_timeout_ms: 1500 }, script: '1' });
  assert.equal(missing.result.outcome, 'timeout');
  assert.equal(missing.status, 'failed');
  assert.ok(Date.now() - t0 >= 1500 && Date.now() - t0 < 6000, `${Date.now() - t0}`);
});

test('AC-02.4 settings reach the page: UA, headers, cookies, locale, timezone, geolocation, device', async () => {
  const s = await t.site();
  const echo = await job({
    url: s.url + uniq('/echo'),
    script: 'JSON.parse(document.body.innerText)',
    browser: { user_agent: 'ShubTest/1.0', locale: 'de-DE', block: [] },
    request: { headers: { 'x-shub': 'yes' }, cookies: [{ name: 'tok', value: 'abc' }] },
  });
  assert.equal(echo.result.outcome, 'ok', JSON.stringify(echo.result));
  const h = echo.result.data;
  assert.equal(h['user-agent'], 'ShubTest/1.0');
  assert.equal(h['x-shub'], 'yes');
  assert.match(h.cookie, /tok=abc/);
  assert.match(h['accept-language'], /^de-DE,de;q=0\.9/);

  // a header the job sets itself wins over the locale
  const own = await job({ url: s.url + uniq('/echo'), script: 'JSON.parse(document.body.innerText)', browser: { locale: 'de-DE' }, request: { headers: { 'Accept-Language': 'fr' } } });
  assert.equal(own.result.data['accept-language'], 'fr');

  const page = await job({
    url: s.url + uniq('/static'),
    browser: { locale: 'de-DE', timezone: 'Asia/Tokyo', geolocation: { latitude: 52.5, longitude: 13.4 }, device: 'mobile' },
    script: `new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      (p) => resolve(done({ lat: p.coords.latitude, lon: p.coords.longitude })), (e) => resolve(done({ geoError: e.message }))));
      function done(geo) { return { geo, lang: navigator.language, langs: navigator.languages, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, width: innerWidth, touch: navigator.maxTouchPoints } }`,
  });
  assert.equal(page.result.outcome, 'ok', JSON.stringify(page.result));
  const d = page.result.data;
  assert.deepEqual(d.geo, { lat: 52.5, lon: 13.4 });
  assert.equal(d.lang, 'de-DE');
  assert.deepEqual(d.langs, ['de-DE', 'de']);
  assert.equal(d.tz, 'Asia/Tokyo');
  assert.equal(d.width, 390);
  assert.ok(d.touch > 0);

  const desktop = await job({ url: s.url + uniq('/static'), script: '({ width: innerWidth, touch: navigator.maxTouchPoints })' });
  assert.equal(desktop.result.data.width, 1366);
  assert.equal(desktop.result.data.touch, 0);
  // a job's cookies do not leak into the next job in the same browser
  const after = await job({ url: s.url + uniq('/echo'), script: 'JSON.parse(document.body.innerText)' });
  assert.ok(!/tok=/.test(after.result.data.cookie ?? ''), after.result.data.cookie);
});

test('AC-02.5 block: ["image"] → the fixture never gets the image request; without it, it does', async () => {
  const s = await t.site();
  const blocked = await job({ url: s.url + uniq('/image-page'), browser: { block: ['image'] }, wait: { until: 'load' } });
  assert.equal(blocked.result.outcome, 'ok', JSON.stringify(blocked.result));
  await sleep(300);
  assert.ok(!s.requests.some((r) => r.includes('/img.png')), s.requests.join('\n'));
  const open = await job({ url: s.url + uniq('/image-page'), browser: { block: [] }, wait: { until: 'load' } });
  assert.equal(open.result.outcome, 'ok');
  assert.ok(s.requests.some((r) => r.includes('/img.png')), s.requests.join('\n'));
});

test('AC-02.6 a bot check clearing after 4 s → ok + warning + challenge_ms, as 200 and as 403; one that never clears → blocked, the next gives up fast', async () => {
  const s = await t.site();
  for (const status of [200, 403]) {
    const r = await job({ url: s.url + uniq(`/challenge-clears?status=${status}&key=k${status}`), accept_status: ['2xx'] }, 30_000);
    assert.equal(r.result.outcome, 'ok', `${status}: ${JSON.stringify(r.result)}`);
    assert.equal(r.result.http_status, 200);
    assert.ok(r.result.html.includes('cleared'));
    assert.ok(r.result.warnings.some((w: string) => /^bot check solved in \d/.test(w)), r.result.warnings.join());
    assert.ok(r.result.timings.challenge_ms > 2500 && r.result.timings.challenge_ms < 5500, `challenge_ms ${r.result.timings.challenge_ms}`);
  }
  // never clears: blocked after the budget; the next one on the same site gives up after 5 s, not the full budget
  const s2 = await t.site();
  const short = await t.stack({ CHALLENGE_BUDGET_MS: '9000' });
  const never = await run(short, { engine: 'browser', url: s2.url + uniq('/challenge') }, 60_000);
  assert.equal(never.result.outcome, 'blocked');
  assert.equal(never.status, 'failed');
  assert.ok(never.result.timings.challenge_ms >= 9000 && never.result.timings.challenge_ms < 10_500, `${never.result.timings.challenge_ms}`);
  const again = await run(short, { engine: 'browser', url: s2.url + uniq('/challenge') }, 60_000);
  assert.equal(again.result.outcome, 'blocked');
  assert.ok(again.result.timings.challenge_ms >= 5000 && again.result.timings.challenge_ms < 6500, `second ${again.result.timings.challenge_ms}`);
});

test('a 403/503 without bot-check markers gets one short re-read before it is judged', async () => {
  const s = await t.site();
  const r = await job({ url: s.url + uniq('/late-challenge') }, 30_000);
  // 503 + no marker at first read; the re-read sees the interstitial, waits it out, and the real page's status stands in for it
  assert.equal(r.result.outcome, 'ok', JSON.stringify(r.result));
  assert.ok(r.result.html.includes('cleared'));
  assert.ok(r.result.warnings.some((w: string) => /^bot check solved/.test(w)));
  const plain = await job({ url: s.url + uniq('/status/503') });
  assert.equal(plain.result.outcome, 'http_5xx');
});

test('the worker re-checks the target (SSRF) before it opens a tab', async () => {
  const s = await t.site();
  // the hub allows localhost at submit; this worker allows only 127.0.0.1
  const r = await job({ url: s.url.replace('127.0.0.1', 'localhost') + uniq('/static') });
  assert.equal(r.result.outcome, 'refused');
  assert.equal(r.status, 'failed');
});

test('AC-02.7 a JS redirect on DOMContentLoaded → the result comes from the target', async () => {
  const s = await t.site();
  for (const delay of [0, 0, 100]) { // 100: the redirect starts a moment after DOMContentLoaded
    const r = await job({ url: s.url + uniq(`/js-redirect?delay=${delay}`), script: 'document.body.textContent', return: ['html'] });
    assert.equal(r.result.outcome, 'ok', JSON.stringify(r.result));
    assert.match(r.result.final_url, /\/static\?from=js$/);
    assert.equal(r.result.data, MARKER);
    assert.ok(r.result.html.includes(MARKER) && !r.result.html.includes('first page'));
  }
});

test('AC-02.8 a never-loading page → timeout within timeout_ms + 2 s, and the slot runs the next job within 5 s', async () => {
  const s = await t.site();
  await job({ url: s.url + uniq('/static') }); // warm-up: the browser is up
  const t0 = Date.now();
  const hang = await job({ url: s.url + uniq('/hang'), wait: { timeout_ms: 2000 } });
  assert.equal(hang.result.outcome, 'timeout');
  assert.equal(hang.status, 'failed');
  assert.ok(Date.now() - t0 < 2000 + 2000 + 500, `hang took ${Date.now() - t0}`); // + the hub / poll round trip
  const t1 = Date.now();
  const next = await job({ url: s.url + uniq('/static') });
  assert.equal(next.result.outcome, 'ok');
  assert.ok(Date.now() - t1 < 5000, `next took ${Date.now() - t1}`);
});

test('AC-02.13 / AC-05b.1-2 navigator.webdriver is false in pages; launch args: AutomationControlled off, GPU off, never --no-sandbox; no process holds /dev/dri', async () => {
  const s = await t.site();
  const c = await setup();
  const r = await job({ url: s.url + uniq('/static'), script: 'navigator.webdriver' });
  assert.equal(r.result.data, false);
  const hl = await job({ url: s.url + uniq('/static'), browser: { headless: true }, script: 'navigator.webdriver' }); // jobs are headful by default: cover both
  assert.equal(hl.result.data, false);
  const { browsersOf } = await import('../helpers/procs.js');
  const mains = browsersOf(c.worker.pid);
  assert.ok(mains.length >= 2, 'headful and headless browsers');
  for (const m of mains) {
    assert.ok(m.cmd.includes('--disable-blink-features=AutomationControlled'), m.cmd);
    assert.ok(!m.cmd.includes('--no-sandbox'), m.cmd);
    assert.ok(m.cmd.split(' ').includes('--disable-gpu'), m.cmd); // AC-05b.2: Fedora's wrapper would drive the nouveau GPU
  }
  // AC-05b.1: no process of the browser tree (GPU process, renderers, ...) has a DRM render node open
  const { descendants, holdsDri } = await import('../helpers/procs.js');
  const holders = descendants(c.worker.pid).filter((p) => holdsDri(p.pid));
  assert.deepEqual(holders.map((p) => p.cmd.slice(0, 120)), []);
});

test('AC-02.14 extras appear only when requested', async () => {
  const s = await t.site();
  const none = await job({ url: s.url + uniq('/console'), script: '1' });
  for (const k of ['html', 'headers', 'cookies', 'console']) assert.equal(none.result[k], undefined, k);
  const html = await job({ url: s.url + uniq('/console') }); // no script: html by default
  assert.ok(html.result.html.includes('<body>c'));
  assert.equal(html.result.console, undefined);
  const all = await job({ url: s.url + uniq('/echo'), return: ['html', 'headers', 'cookies', 'console'] });
  assert.ok(all.result.html.includes('user-agent'));
  assert.equal(all.result.headers['x-fixture'], 'yes');
  assert.ok(all.result.cookies.some((c: { name: string; value: string }) => c.name === 'seen' && c.value === '1'), JSON.stringify(all.result.cookies));
  assert.deepEqual(all.result.console, []);
  const logs = await job({ url: s.url + uniq('/console'), return: ['console'] });
  assert.ok(logs.result.console.some((m: { text: string }) => m.text === 'hello-log'), JSON.stringify(logs.result.console));
  assert.ok(logs.result.console.some((m: { type: string; text: string }) => m.type === 'warning' && m.text === 'hello-warn'), JSON.stringify(logs.result.console));
  assert.equal(logs.result.html, undefined);
  const err = await job({ url: s.url + uniq('/throws'), return: ['console'] });
  assert.equal(err.result.outcome, 'ok');
  assert.ok(err.result.console.some((m: { type: string; text: string }) => m.type === 'error' && /page boom/.test(m.text)), JSON.stringify(err.result.console));
});

test('AC-08.6 fleet rows count the worker\'s browsers and Chromium processes (and the page bytes reach the attempts row)', { timeout: 40_000 }, async (tc) => {
  const dir = tempDir();
  const f = await startFakeBq(dir);
  tc.after(async () => (await f.close(), rmDir(dir)));
  const s = await t.site();
  const c = await t.stack(
    { GIT_SHA: 'abc1234' },
    { BQ_PROJECT: 'p', BQ_DATASET: 'd', BQ_API: f.api, BQ_TOKEN_URL: f.tokenUrl, GOOGLE_APPLICATION_CREDENTIALS: f.saFile, BQ_FLUSH_MS: '100', FLEET_EVERY_MS: '500' },
  );
  const r = await run(c, { engine: 'browser', url: s.url + uniq('/static'), return: ['html'] });
  assert.equal(r.result.outcome, 'ok', JSON.stringify(r.result));
  // the browser stays open after the job (idle close is minutes away): a snapshot after the worker's next stats scan shows it
  const row = await until('a fleet row with the open browser', () => f.rows('fleet').find((x) => x.worker === 'w1' && x.browsers >= 1 && x.chromium >= 1), 10_000, c.dead).catch((e) => {
    throw new Error(`${e.message}\nfleet rows: ${JSON.stringify(f.rows('fleet').slice(-4))}`);
  });
  assert.deepEqual([row.kind, row.sha, row.slots], ['worker', 'abc1234', 1]);
  assert.ok(row.rss_bytes > 100_000_000, `rss ${row.rss_bytes}: the worker and its Chromium`);
  const attempt = await until('the attempts row', () => f.rows('attempts').find((x) => x.job === r.id), 5000, c.dead);
  assert.deepEqual([attempt.engine, attempt.headless, attempt.outcome, attempt.exit, attempt.worker_sha], ['browser', false, 'ok', 'direct', 'abc1234']);
  assert.ok(attempt.bytes > 0 && attempt.nav_ms > 0 && attempt.total_ms >= attempt.nav_ms, JSON.stringify(attempt));
});
