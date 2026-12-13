import { createHash } from 'node:crypto';
import type { JobSpec } from './job.js';

// Scheme and host lowercase, default port gone (the URL parser does both), fragment dropped, query kept as is.
export function normalizeUrl(url: string): string {
  const u = new URL(url);
  u.hash = '';
  return u.href;
}

// Key order never matters: objects are written with sorted keys.
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v;

const set = (a: readonly unknown[]) => [...a].sort((x, y) => (String(x) < String(y) ? -1 : 1));

// sha256 of the fields that change the output (blueprint "Identity"). Takes a parsed spec, so defaults are already written out.
// Not in it: retry, pacing, priority, deadline_s, requires, tags, client_ref, max_age_s, script_timeout_ms.
// shortcut: header-name case and cookie order count as differences (a missed dedup, never a wrong one).
export function identity(spec: JobSpec): string {
  const { engine, request, wait, script, proxy } = spec;
  const form = {
    url: normalizeUrl(spec.url),
    engine,
    browser: spec.browser && { ...spec.browser, block: set(spec.browser.block) },
    request,
    wait,
    script,
    return: set(spec.return),
    proxy,
    accept_status: set(spec.accept_status),
  };
  return createHash('sha256').update(JSON.stringify(canon(form))).digest('hex');
}
