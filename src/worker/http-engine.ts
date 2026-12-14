//========== IMPORTS ==========
import { fetch as undiciFetch } from 'undici';
import { type JobSpec, validateUrl, type WorkerResult } from '../contract/index.js';
import type { Route } from './exits.js';

//========== VARIABLES ==========
// A 200 that is really a block page: the body decides, not the status (Cloudflare serves challenges as 200, 403 and 503).
export const CHALLENGE = /just a moment|checking your browser|cf-browser-verification|enable javascript and cookies|attention required|are you a robot|unusual traffic|verify you are human/i;
// Statuses that look like "this IP is burned here": blocked even when the job lists them in accept_status.
const BLOCK_SHAPED = new Set([401, 402, 403, 407, 429]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const DEFAULT_HEADERS = {
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
};

export type EngineResult = Omit<WorkerResult, 'attempt_id'>;
type Outcome = WorkerResult['outcome'];

//========== HELPER FUNCTIONS ==========
const accepted = (status: number, accept: JobSpec['accept_status']) =>
  accept.some((a) => (typeof a === 'number' ? a === status : status >= Number(a[0]) * 100 && status < (Number(a[0]) + 1) * 100));

export function classify(status: number, body: string, accept: JobSpec['accept_status']): Outcome {
  if (BLOCK_SHAPED.has(status) || CHALLENGE.test(body.slice(0, 4000))) return 'blocked';
  if (accepted(status, accept)) return 'ok';
  return status >= 500 ? 'http_5xx' : 'http_4xx'; // an unaccepted 2xx / 3xx counts as 4xx: the caller asked for something else
}

// shortcut: cookies are sent to every host the job visits (domain / path are ignored); only cross-origin redirects drop them. Filter by domain when the browser engine shares this.
const requestHeaders = (spec: JobSpec) => {
  const headers: Record<string, string> = { ...DEFAULT_HEADERS };
  for (const [k, v] of Object.entries(spec.request.headers)) headers[k.toLowerCase()] = v;
  if (spec.request.cookies.length && !headers.cookie) headers.cookie = spec.request.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return headers;
};

const parseSetCookie = (line: string) => {
  const [name, ...value] = line.split(';')[0].split('=');
  return { name: name.trim(), value: value.join('=').trim() };
};

// shortcut: node's fetch throws on a 407 answer ("proxy auth required") instead of returning it. The error has a cause with no
// message and no code, raised in undici's httpNetworkOrCacheFetch; we match that. Replace with undici.request if a node update changes it.
const is407 = (e: Error & { cause?: { code?: string; message?: string; stack?: string } }) =>
  !!e.cause && !e.cause.code && !e.cause.message && /httpNetworkOrCacheFetch/.test(e.cause.stack ?? '');

//========== MAIN ==========
// The http engine: native fetch, redirects followed by hand so every hop gets the SSRF re-check.
// shortcut: the body is read whole into memory (no size cap); add one when the browser engine lands.
export async function runHttp(spec: JobSpec, allowHosts: string[], route?: Route): Promise<EngineResult> {
  const t0 = performance.now();
  const signal = AbortSignal.timeout(spec.wait.timeout_ms);
  const elapsed = () => Math.max(1, Math.ceil(performance.now() - t0));
  const fail = (outcome: Outcome, error: string, final_url: string | null): EngineResult => ({
    outcome, http_status: null, final_url, scraped_at: new Date().toISOString(), error, data: null, warnings: [],
    timings: { queue_ms: 0, nav_ms: elapsed(), challenge_ms: 0, script_ms: 0, total_ms: elapsed() },
  });

  const headers = requestHeaders(spec);
  let url = new URL(spec.url);
  let res: Response;
  let body: string;
  try {
    for (let hop = 0; ; hop++) {
      const check = await validateUrl(url.href, allowHosts);
      if (!check.ok) return fail('refused', `Refused by worker: ${check.error}`, url.href);
      // a proxy exit goes through undici's own fetch (a dispatcher from another undici than node's fetch gave `fetch failed`)
      res = route?.dispatcher ? ((await undiciFetch(url, { headers, redirect: 'manual', signal, dispatcher: route.dispatcher })) as unknown as Response) : await fetch(url, { headers, redirect: 'manual', signal });
      const location = res.headers.get('location');
      if (!REDIRECTS.has(res.status) || !location) break;
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) return fail('network', 'too many redirects', url.href);
      const next = new URL(location, url);
      if (next.origin !== url.origin) {
        delete headers.cookie;
        delete headers.authorization;
      }
      url = next;
    }
    body = await res.text();
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    if (signal.aborted) return fail('timeout', `no answer within ${spec.wait.timeout_ms} ms`, url.href);
    if (is407(e)) return { ...fail('blocked', 'HTTP 407 (blocked)', url.href), http_status: 407 };
    return fail('network', e.cause?.code ? `${e.message} (${e.cause.code})` : e.message, url.href);
  }

  const outcome = classify(res.status, body, spec.accept_status);
  const out: EngineResult = {
    outcome,
    http_status: res.status,
    final_url: url.href,
    scraped_at: new Date().toISOString(),
    error: outcome === 'ok' ? null : `HTTP ${res.status}${outcome === 'blocked' ? ' (blocked)' : ''}`,
    data: null,
    warnings: [],
    timings: { queue_ms: 0, nav_ms: elapsed(), challenge_ms: 0, script_ms: 0, total_ms: elapsed() },
  };
  if (spec.return.includes('html')) out.html = body;
  if (spec.return.includes('headers')) out.headers = Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));
  if (spec.return.includes('cookies')) out.cookies = res.headers.getSetCookie().map(parseSetCookie);
  if (spec.return.includes('console')) out.console = [];
  return out;
}
