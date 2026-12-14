//========== IMPORTS ==========
import { type JobSpec, validateUrl } from '../contract/index.js';
import { type Page, openTab, recycle, releaseTab, type Tab } from './browsers.js';
import type { Route } from './exits.js';
import { classify, CHALLENGE, type EngineResult } from './http-engine.js';

//========== VARIABLES ==========
const CHALLENGE_BUDGET_MS = Number(process.env.CHALLENGE_BUDGET_MS) || 30_000;
const UNSOLVED_BUDGET_MS = 5000; // after one unsolved challenge on (exit, site), later ones wait this long at most
const CHALLENGE_POLL_MS = 500;
const SELECTOR_POLL_MS = 100;
const REREAD_MS = 1000; // a 403/503 without markers may be an interstitial that has not painted yet
const SETTLE_MS = 200; // domcontentloaded races client-side redirects: give one that started a moment to begin
const EXTRAS_BOUND_MS = 3000;

// (exit, site) pairs whose challenge beat the solver. shortcut: in memory, gone on restart, cleared when one is solved.
const UNSOLVED = new Set<string>();
const GONE = /execution context was destroyed|cannot find context|inspected target navigated/i;
// the browser (not the page or the job) failed: recycle it
const DEAD = /target closed|session closed|connection closed|protocol error|protocolerror|timed out|has disconnected|not connected|browser is closed|shutting down/i;

type Outcome = EngineResult['outcome'];
type Cdp = Awaited<ReturnType<Page['createCDPSession']>>;
class Done extends Error {
  constructor(readonly outcome: Outcome, message: string) {
    super(message);
  }
}

//========== HELPER FUNCTIONS ==========
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const firstLine = (s: string) => s.split('\n')[0].slice(0, 500);
// p, or fail() after ms; the timer never outlives the call
function within<T>(p: Promise<T>, ms: number, fail: () => Error): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(fail()), ms)))]).finally(() => clearTimeout(t));
}

// One retry when a client-side redirect destroys the execution context under a call.
async function retryGone<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!GONE.test((e as Error).message)) throw e;
    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
    return fn();
  }
}

// Polled, never page.waitForSelector: that wedged on pages that re-render.
async function waitSelector(page: Page, selector: string, ms: number) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await within(page.evaluate((s) => !!document.querySelector(s), selector), Math.max(1, deadline - Date.now()), () => new Error('poll')).catch(() => false);
    if (found) return true;
    if (Date.now() >= deadline) return false;
    await sleep(SELECTOR_POLL_MS);
  }
}

// Run the script as a CDP expression: it bypasses the page's CSP, and the remote object tells a function or a DOM node
// (not JSON) apart, which `returnByValue` would flatten to undefined / {}.
async function evalScript(cdp: Cdp, expression: string): Promise<unknown> {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: false });
  if (res.exceptionDetails) {
    const ex = res.exceptionDetails.exception;
    throw new Done('script_error', firstLine(ex?.description ?? String(ex?.value ?? res.exceptionDetails.text)));
  }
  const r = res.result;
  if (r.type === 'function' || r.subtype === 'node') throw new Done('script_error', `script returned ${r.type === 'function' ? 'a function' : 'a DOM node'}, not JSON`);
  if (r.type === 'undefined' || r.type === 'symbol' || r.type === 'bigint' || r.unserializableValue !== undefined) throw new Done('script_error', `script returned ${r.type === 'undefined' ? 'undefined' : (r.unserializableValue ?? r.type)}, not JSON`);
  if (r.type !== 'object' || r.subtype === 'null') return r.value ?? null;
  const json = await cdp.send('Runtime.callFunctionOn', { objectId: r.objectId, functionDeclaration: 'function () { return JSON.stringify(this); }', returnByValue: true });
  if (json.exceptionDetails || typeof json.result.value !== 'string') throw new Done('script_error', `script returned a value that is not JSON${json.exceptionDetails ? ': ' + firstLine(json.exceptionDetails.exception?.description ?? '') : ''}`);
  return JSON.parse(json.result.value);
}

//========== MAIN ==========
export async function runBrowser(spec: JobSpec, allowHosts: string[], route: Route): Promise<EngineResult> {
  const t0 = performance.now();
  const ms = () => Math.max(1, Math.ceil(performance.now() - t0));
  const out: EngineResult = {
    outcome: 'ok', http_status: null, final_url: null, scraped_at: new Date().toISOString(), error: null, data: null, warnings: [],
    timings: { queue_ms: 0, nav_ms: 0, challenge_ms: 0, script_ms: 0, total_ms: 0 },
  };
  // The first URL here; every later navigation and redirect hop is checked in the tab (see pipeline).
  const check = await validateUrl(spec.url, allowHosts);
  if (!check.ok) return { ...out, outcome: 'refused', error: `Refused by worker: ${check.error}`, final_url: spec.url, timings: { ...out.timings, total_ms: ms() } };

  const b = spec.browser!;
  let tab: Tab | undefined;
  try {
    tab = await openTab(route, b.headless, { userAgent: b.user_agent, cookies: spec.request.cookies });
    await pipeline(tab.page, spec, out, route, allowHosts);
  } catch (e) {
    const err = e as Error;
    if (err instanceof Done) Object.assign(out, { outcome: err.outcome, error: err.message });
    else {
      out.error = firstLine(err.message);
      if (/^cannot launch the browser/.test(err.message)) out.error = `browser_launch: ${out.error}`; // the hub takes the worker's browser labels away on this
      out.outcome = /^Navigation timeout/.test(err.message) ? 'timeout' : /^net::ERR_/.test(err.message) ? 'network' : 'worker_error';
      if (out.outcome === 'worker_error' && tab && DEAD.test(err.message)) await recycle(tab).catch(() => {});
    }
  } finally {
    if (tab) await releaseTab(tab); // the context (per UA and cookie set) keeps the cookies, and the worker keeps them in its jar
  }
  out.timings.total_ms = ms();
  return out;
}

async function pipeline(page: Page, spec: JobSpec, out: EngineResult, route: Route, allowHosts: string[]) {
  const b = spec.browser!;
  const site = `${route.exit.name}|${new URL(spec.url).host}`;
  let refused: string | null = null; // a navigation (main frame) the SSRF guard turned down
  const consoleLog: { type: string; text: string }[] = [];
  let navStatus: number | null = null;
  let navHeaders: Record<string, string> = {};

  // ---- tab setup
  // mobile = a 390 px wide touch viewport. isMobile: true would lay a page without <meta viewport> out at 980 px (innerWidth ≠ 390).
  await page.setViewport(b.device === 'mobile' ? { width: 390, height: 844, isMobile: false, hasTouch: true } : { width: 1366, height: 900 });
  if (b.user_agent) await page.setUserAgent(b.user_agent);
  const headers = { ...spec.request.headers };
  if (b.locale && !Object.keys(headers).some((h) => h.toLowerCase() === 'accept-language')) headers['Accept-Language'] = `${b.locale},${b.locale.split('-')[0]};q=0.9`;
  if (Object.keys(headers).length) await page.setExtraHTTPHeaders(headers);
  if (spec.request.cookies.length) await page.setCookie(...spec.request.cookies.map((c) => (c.domain ? c : { ...c, url: spec.url })));
  if (b.timezone) await page.emulateTimezone(b.timezone);
  if (b.geolocation) {
    await page.setGeolocation(b.geolocation);
    await page.browserContext().overridePermissions(new URL(spec.url).origin, ['geolocation']).catch(() => {});
  }
  if (b.locale) {
    await page.evaluateOnNewDocument((l: string) => {
      Object.defineProperty(navigator, 'language', { get: () => l });
      Object.defineProperty(navigator, 'languages', { get: () => [l, l.split('-')[0]] });
    }, b.locale);
  }
  // Every document request, redirect hops included, gets the http engine's SSRF check (DNS can answer differently than at submit, and a page may redirect anywhere).
  // A refused main-frame navigation fails the job `refused`; a refused sub-frame is only not loaded. Other requests: the job's `block` list.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    void (async () => {
      if (req.isNavigationRequest()) {
        const check = await validateUrl(req.url(), allowHosts);
        if (!check.ok) {
          if (req.frame() === page.mainFrame()) refused ??= `${req.url()}: ${check.error}`;
          return req.abort('blockedbyclient');
        }
      }
      return b.block.includes(req.resourceType() as never) ? req.abort() : req.continue();
    })().catch(() => {});
  });
  if (spec.return.includes('console')) {
    // rebrowser never calls Runtime.enable (it is a bot signal), so page.on('console') stays silent: own session, only for jobs that ask
    const cdp = await page.createCDPSession();
    const text = (a: { value?: unknown; description?: string; type: string }) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.description ?? a.type));
    cdp.on('Runtime.consoleAPICalled', (e) => consoleLog.push({ type: e.type, text: e.args.map(text).join(' ') }));
    cdp.on('Runtime.exceptionThrown', (e) => consoleLog.push({ type: 'error', text: firstLine(e.exceptionDetails.exception?.description ?? e.exceptionDetails.text) }));
    await cdp.send('Runtime.enable');
  }
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) [navStatus, navHeaders] = [r.status(), r.headers()];
  });
  page.on('dialog', (d) => void d.dismiss().catch(() => {})); // a JS dialog freezes every CDP call on the tab

  // ---- navigate
  const navStart = performance.now();
  try {
    await page.goto(spec.url, { waitUntil: spec.wait.until, timeout: spec.wait.timeout_ms });
  } catch (e) {
    const m = (e as Error).message;
    // superseded by a client-side redirect: the target page is what we want
    if (refused) throw new Done('refused', `Refused by worker: ${refused}`);
    if (!(/net::ERR_ABORTED/.test(m) || GONE.test(m)) || page.url() === 'about:blank') throw e;
  }
  out.timings.nav_ms = Math.ceil(performance.now() - navStart);
  await sleep(SETTLE_MS);
  if (refused) throw new Done('refused', `Refused by worker: ${refused}`); // goto itself finished, then a client-side redirect to a refused address

  let html = await retryGone(page, () => page.content());
  let status = navStatus ?? 200;

  // ---- challenge: the body decides; prb's turnstile solver works on its own clock while we poll
  if ((status === 403 || status === 503) && !CHALLENGE.test(html.slice(0, 4000))) {
    await sleep(REREAD_MS);
    html = await page.content().catch(() => html);
  }
  if (CHALLENGE.test(html.slice(0, 4000))) {
    const started = performance.now();
    const budget = UNSOLVED.has(site) ? Math.min(UNSOLVED_BUDGET_MS, CHALLENGE_BUDGET_MS) : CHALLENGE_BUDGET_MS;
    const deadline = Date.now() + budget;
    navStatus = null; // the status of the real page, not the challenge
    let solved = false;
    while (!solved && Date.now() < deadline) {
      await sleep(CHALLENGE_POLL_MS);
      const now = await page.content().catch(() => null); // null mid-reload: not solved, not an answer either
      if (now !== null && !CHALLENGE.test(now.slice(0, 4000))) [solved, html] = [true, now];
    }
    out.timings.challenge_ms = Math.ceil(performance.now() - started);
    if (!solved) {
      UNSOLVED.add(site);
      out.http_status = status;
      out.final_url = page.url();
      throw new Done('blocked', `Bot check not solved after ${budget / 1000} s (HTTP ${status})`);
    }
    UNSOLVED.delete(site);
    status = navStatus ?? 200;
    out.warnings.push(`bot check solved in ${(out.timings.challenge_ms / 1000).toFixed(1)} s`);
  }

  out.http_status = status;
  out.final_url = page.url();
  out.outcome = classify(status, html, spec.accept_status);
  out.error = out.outcome === 'ok' ? null : `HTTP ${status}${out.outcome === 'blocked' ? ' (blocked)' : ''}`;

  // ---- wait.selector, script (only on a page we accept), then the extras
  let thrown: Done | null = null;
  if (out.outcome === 'ok') {
    try {
      if (spec.wait.selector && !(await waitSelector(page, spec.wait.selector, spec.wait.selector_timeout_ms))) {
        throw new Done('timeout', `selector "${spec.wait.selector}" not found within ${spec.wait.selector_timeout_ms} ms`);
      }
      if (spec.script !== null) {
        const cdp = await page.createCDPSession();
        const s0 = performance.now();
        try {
          out.data = await within(retryGone(page, () => evalScript(cdp, spec.script!)), spec.script_timeout_ms, () => new Done('timeout', `script did not finish within ${spec.script_timeout_ms} ms`));
        } finally {
          out.timings.script_ms = Math.ceil(performance.now() - s0);
          void cdp.detach().catch(() => {});
        }
      }
    } catch (e) {
      if (!(e instanceof Done)) throw e;
      thrown = e;
    }
  }
  out.final_url = page.url();
  Object.assign(out, await within(extras(page, spec, navHeaders, consoleLog), EXTRAS_BOUND_MS, () => new Error('extras')).catch(() => ({}))); // bounded: a wedged tab never answers
  if (thrown) throw thrown;
}

// Extras only when asked for.
async function extras(page: Page, spec: JobSpec, navHeaders: Record<string, string>, consoleLog: unknown[]) {
  const ex: Partial<EngineResult> = {};
  if (spec.return.includes('html')) ex.html = await retryGone(page, () => page.content());
  if (spec.return.includes('headers')) ex.headers = navHeaders;
  if (spec.return.includes('cookies')) ex.cookies = (await page.cookies()) as unknown as Record<string, unknown>[];
  if (spec.return.includes('console')) ex.console = consoleLog;
  return ex;
}
