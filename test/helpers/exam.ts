import { type Ctx, sleep } from './api.js';
import { fleetOf } from './fleet.js';

// A stub worker that sits the exam by hand: it fetches each exam page the way a worker would and decodes what a browser would render
// (the nonce of a script-written page sits base64 in its source). It earns every label without any Chromium.
export type ExamJob = { attempt_id: string; job: { id: string; spec: any }; exam_origin?: string };

export async function answer(spec: any): Promise<{ http_status: number; html: string }> {
  const headers: Record<string, string> = { ...(spec.request?.headers ?? {}) };
  if (spec.browser?.user_agent) headers['user-agent'] = spec.browser.user_agent;
  if (spec.browser?.locale) headers['accept-language'] = `${spec.browser.locale},${spec.browser.locale.split('-')[0]};q=0.9`;
  if (spec.request?.cookies?.length) headers.cookie = spec.request.cookies.map((c: any) => `${c.name}=${c.value}`).join('; ');
  let url = spec.url as string;
  for (let i = 0; i < 80; i++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    let html = await res.text();
    const js = html.match(/location\.replace\('([^']+)'\)/);
    if (js) (url = new URL(js[1], url).href);
    else if (/just a moment/i.test(html)) await sleep(200);
    else {
      const b = html.match(/atob\('([^']+)'\)/);
      if (b) html += `<p id="answer">${Buffer.from(b[1], 'base64').toString()}</p>`;
      return { http_status: res.status, html };
    }
  }
  throw new Error(`exam page never settled: ${spec.url}`);
}

const result = (c: Ctx, key: string, attemptId: string, extra: object) =>
  c.post('/v1/worker/result', { attempt_id: attemptId, outcome: 'ok', http_status: 200, final_url: null, scraped_at: new Date().toISOString(), ...extra }, { key });

// One claim with no hold; the exam jobs in it (when `all` is false, anything else it got is returned in `rest`).
export async function claimStub(c: Ctx, key: string, version = 'v1', free = 1) {
  const res = await c.post('/v1/worker/claim', { free, labels: ['http', 'browser', 'headful'], version, hold_ms: 0 }, { key }); // declared labels: the hub must ignore them
  const jobs = ((await res.json()) as { jobs: ExamJob[] }).jobs;
  return { exam: jobs.filter((j) => j.exam_origin), rest: jobs.filter((j) => !j.exam_origin) };
}

// Answers every exam job with what a capable worker would return; `replay` (test name → html) answers with an earlier exam's pages instead.
export async function sitExam(c: Ctx, key: string, jobs: ExamJob[], replay?: Map<string, string>) {
  const seen = new Map<string, string>();
  await Promise.all(
    jobs.map(async (j) => {
      const name = new URL(j.job.spec.url).pathname.split('/').pop()!;
      const a = await answer(j.job.spec);
      seen.set(name, a.html);
      const html = replay?.get(name) ?? a.html;
      await result(c, key, j.attempt_id, { http_status: a.http_status, html });
    }),
  );
  return seen;
}

// A stub that has passed its exam (labels: http, browser, headful); returns its key's helpers.
export async function passExam(c: Ctx, key: string, version = 'v1') {
  const { exam } = await claimStub(c, key, version);
  await sitExam(c, key, exam);
}

export async function workerOf(c: Ctx, name: string) {
  return ((await fleetOf(c)).workers as any[]).find((w) => w.name === name);
}
