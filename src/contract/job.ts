import { z } from 'zod';

export const MAX_SCRIPT_BYTES = 256 * 1024;

export const OUTCOMES = ['ok', 'blocked', 'refused', 'timeout', 'network', 'http_4xx', 'http_5xx', 'script_error', 'worker_error', 'no_capable_worker', 'deadline', 'cancelled'] as const;
export const Outcome = z.enum(OUTCOMES);
export type Outcome = z.infer<typeof Outcome>;

const AcceptStatus = z.union([z.int().min(100).max(599), z.string().regex(/^[1-5]xx$/, 'a status number or a class like "2xx"')]);

const Cookie = z.strictObject({
  name: z.string().min(1),
  value: z.string(),
  url: z.string().optional(),
  domain: z.string().optional(),
  path: z.string().optional(),
  expires: z.number().optional(),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
});

const Browser = z.strictObject({
  headless: z.boolean().default(false),
  device: z.enum(['desktop', 'mobile']).default('desktop'),
  user_agent: z.string().nullable().default(null),
  locale: z.string().nullable().default(null),
  timezone: z.string().nullable().default(null),
  geolocation: z.strictObject({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().positive().optional() }).nullable().default(null),
  block: z.array(z.enum(['image', 'font', 'media', 'stylesheet', 'script', 'xhr', 'fetch', 'other'])).default(['image', 'font', 'media']),
});

const BROWSER_DEFAULTS = Browser.parse({});

export const JobSpec = z
  .strictObject({
    url: z.string().max(8192),
    engine: z.enum(['http', 'browser']).default('browser'),
    browser: Browser.optional(),
    request: z.strictObject({ headers: z.record(z.string(), z.string()).default({}), cookies: z.array(Cookie).default([]) }).prefault({}),
    wait: z
      .strictObject({
        until: z.enum(['domcontentloaded', 'load', 'networkidle2']).default('domcontentloaded'),
        timeout_ms: z.int().min(100).max(120_000).default(30_000),
        selector: z.string().nullable().default(null),
        selector_timeout_ms: z.int().min(100).max(120_000).default(10_000),
      })
      .prefault({}),
    script: z.string().nullable().default(null),
    script_timeout_ms: z.int().min(100).max(120_000).default(15_000),
    return: z.array(z.enum(['html', 'headers', 'cookies', 'console'])).default([]),
    proxy: z.string().regex(/^(any|direct|[a-z0-9_-]+(:[a-zA-Z]{2})?)$/, 'any, direct, <pool> or <pool>:<country>').default('any'),
    accept_status: z.array(AcceptStatus).min(1).default(['2xx']),
    retry: z
      .strictObject({
        count: z.int().min(0).max(5).default(2),
        on: z.array(z.enum(['timeout', 'network', 'blocked', 'http_4xx', 'http_5xx'])).default(['timeout', 'network', 'blocked', 'http_5xx']),
      })
      .prefault({}),
    pacing: z.strictObject({ gap_ms: z.tuple([z.int().min(0), z.int().min(0)]).default([1000, 3000]) }).prefault({}),
    max_age_s: z.int().min(0).default(86_400),
    priority: z.enum(['bulk', 'priority']).default('bulk'),
    deadline_s: z.int().positive().nullable().default(null),
    requires: z.array(z.string().max(64)).max(20).default([]),
    tags: z.record(z.string().max(64), z.string().max(256)).default({}),
    client_ref: z.string().max(200).nullable().default(null),
  })
  .superRefine((s, ctx) => {
    if (s.script !== null && Buffer.byteLength(s.script) > MAX_SCRIPT_BYTES) ctx.addIssue({ code: 'custom', path: ['script'], message: 'script is larger than 256 KB' });
    if (Object.keys(s.tags).length > 10) ctx.addIssue({ code: 'custom', path: ['tags'], message: 'at most 10 tags' });
    if (s.pacing.gap_ms[0] > s.pacing.gap_ms[1]) ctx.addIssue({ code: 'custom', path: ['pacing', 'gap_ms'], message: 'gap_ms must be [min, max]' });
    if (s.engine === 'http') {
      if (s.script !== null) ctx.addIssue({ code: 'custom', path: ['script'], message: 'engine "http" cannot run a script' });
      if (s.browser !== undefined) ctx.addIssue({ code: 'custom', path: ['browser'], message: 'engine "http" has no browser block' });
    }
  })
  // Defaults that depend on other fields; running it on stored specs again changes nothing.
  .overwrite((s) => ({
    ...s,
    browser: s.engine === 'browser' ? (s.browser ?? BROWSER_DEFAULTS) : s.browser,
    return: s.return.length ? s.return : s.script === null ? ['html' as const] : [],
  }));
export type JobSpec = z.infer<typeof JobSpec>;
