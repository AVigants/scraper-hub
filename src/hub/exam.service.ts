import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { JobSpec, type WorkerResult, ulid } from '../contract/index.js';
import { Outbox } from './bq/outbox.service.js';
import { config } from './config.js';
import { Db } from './db.js';
import { Queues } from './queues.service.js';
import { WorkersService } from './workers.service.js';

//========== VARIABLES ==========
type Label = 'http' | 'browser' | 'headful';
type Kind = 'static' | 'js' | 'delayed' | 'redirect' | 'status' | 'challenge' | 'echo';
type Tests = Record<string, { nonce: string; job_id: string; result: string | null }>;

// The exam: ordinary jobs against pages the hub serves (ported from the alpha's exam.js). A label is earned when every test that names it passes.
// `static` is the baseline: failing it leaves the worker with no labels at all.
const TESTS: Record<string, { label: Label; kind: Kind; engine: 'http' | 'browser'; headless?: boolean }> = {
  static: { label: 'http', kind: 'static', engine: 'http' },
  'b-js': { label: 'browser', kind: 'js', engine: 'browser', headless: true },
  'b-delayed': { label: 'browser', kind: 'delayed', engine: 'browser', headless: true },
  'b-redirect': { label: 'browser', kind: 'redirect', engine: 'browser', headless: true },
  'b-status': { label: 'browser', kind: 'status', engine: 'browser', headless: true },
  'h-js': { label: 'headful', kind: 'js', engine: 'browser', headless: false },
  'h-challenge': { label: 'headful', kind: 'challenge', engine: 'browser', headless: false },
  'h-echo': { label: 'headful', kind: 'echo', engine: 'browser', headless: false },
};
const LABELS: Label[] = ['http', 'browser', 'headful'];
const STALE_MS = 120_000; // an exam still running after this is abandoned (its worker went away): the next one replaces it
const TICK_MS = 1000;
const NETWORK_RUN = 5; // network failures in a row ...
const NETWORK_SITES = 3; // ... across this many sites mean the worker's network is broken, not the sites
export const EXAM_SITE = 'exam:'; // exam jobs' site prefix: they skip pacing and the ledger
export const pinned = (workerId: number) => `worker:${workerId}`; // the label that pins an exam job to its worker

const b64 = (s: string) => Buffer.from(s).toString('base64');
const doc = (body: string) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>scraperhub exam</title></head><body>${body}</body></html>`;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
// Written by script from base64: the nonce is not in the raw html a plain fetch sees.
const viaJs = (code: string) => `<p id="answer"></p><script>${code}</script>`;
const setAnswer = (n: string) => `document.getElementById('answer').textContent = atob('${b64(n)}');`;

export type Page = { status: number; body?: string; location?: string; type?: string };

//========== HELPER FUNCTIONS ==========
// One test's job spec; the worker never knows it is an exam.
function specOf(test: string, url: string, nonce: string) {
  const t = TESTS[test];
  return JobSpec.parse({
    url,
    engine: t.engine,
    ...(t.engine === 'browser' && { browser: { headless: t.headless, ...(t.kind === 'echo' && { user_agent: `ScraperHubExam/${nonce}`, locale: 'de-DE' }) } }),
    ...(t.kind === 'echo' && { request: { headers: { 'x-exam': nonce }, cookies: [{ name: 'exam', value: nonce }] } }),
    ...(t.kind === 'delayed' && { wait: { selector: '#answer:not(:empty)', selector_timeout_ms: 10_000, timeout_ms: 20_000 } }),
    ...(t.kind === 'status' && { accept_status: [404] }),
    retry: { count: 0 },
    pacing: { gap_ms: [0, 0] },
    max_age_s: 0, // never cached
    deadline_s: 120,
  });
}

// pass, or the reason it did not
function verdict(test: string, nonce: string, msg: WorkerResult) {
  if (msg.outcome !== 'ok') return `${msg.outcome}: ${msg.error ?? ''}`.slice(0, 200);
  const html = msg.html ?? '';
  const t = TESTS[test];
  if (t.kind === 'echo') {
    const want = [`ua=ScraperHubExam/${nonce}`, `x-exam=${nonce}`, `cookie=exam=${nonce}`, 'lang=de-DE'];
    const miss = want.find((w) => !html.includes(w));
    return miss ? `the echo lacks ${miss.split('=')[0]}` : 'pass';
  }
  if (t.kind === 'status' && msg.http_status !== 404) return `status_${msg.http_status}`;
  return html.includes(nonce) ? 'pass' : 'answer_missing';
}

//========== MAIN ==========
// Labels come from this exam, not from what a worker says: the first claim, every EXAM_EVERY_MS, a new version, a browser launch failure and a
// run of network failures start one. Exam jobs are pinned to their worker (label `worker:<id>`) and graded when every one has a result.
@Injectable()
export class ExamService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private readonly origins = new Map<number, string>(); // worker id → the hub address as that worker reaches it (exam URLs point there)
  private readonly due = new Set<number>(); // an exam is owed but the worker's address is not known yet (hub restart)
  private readonly firstHit = new Map<string, number>(); // challenge pages: when each was first requested. shortcut: never pruned (one entry per exam); drop with the exam's retention if it matters
  private readonly streaks = new Map<number, { n: number; sites: Set<string> }>();

  constructor(
    private readonly db: Db,
    private readonly workers: WorkersService,
    private readonly queues: Queues,
    private readonly outbox: Outbox,
  ) {}

  onModuleInit() {
    if (config().examOff) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  // Every claim. EXAM_OFF: the declared labels count (tests of earlier slices). Otherwise: remember where the worker reaches the hub and start
  // the first exam, or one for a new version.
  claimed(worker: { id: number; version: string | null; exam_at: string | null }, req: { labels: string[]; version: string }, origin: string) {
    if (config().examOff) {
      if ([...req.labels].sort().join() !== [...this.workers.labels(worker.id)].sort().join()) this.workers.setLabels(worker.id, req.labels);
      if (!worker.exam_at) this.db.prepare('UPDATE workers SET exam_at = ? WHERE id = ?').run(new Date().toISOString(), worker.id);
    } else {
      this.origins.set(worker.id, origin);
      const r = this.db.prepare('SELECT exam_at, exam_token FROM workers WHERE id = ?').get(worker.id) as { exam_at: string | null; exam_token: string | null };
      if (!r.exam_token) {
        if (!r.exam_at) this.start(worker.id, 'first');
        else if (worker.version && worker.version !== req.version) this.start(worker.id, 'version');
      }
    }
    if (worker.version !== req.version) this.workers.setVersion(worker.id, req.version);
  }

  // Once a second: exams that are due for workers seen lately.
  private tick() {
    try {
      const now = Date.now();
      const rows = this.db
        .prepare('SELECT w.id, w.exam_at, w.exam_token, w.degraded, e.started_at AS started FROM workers w LEFT JOIN exams e ON e.token = w.exam_token WHERE w.last_seen >= ?')
        .all(new Date(now - config().onlineMs).toISOString()) as { id: number; exam_at: string | null; exam_token: string | null; degraded: number; started: string | null }[];
      for (const r of rows) {
        if (!this.origins.has(r.id)) continue;
        const age = r.exam_at ? now - Date.parse(r.exam_at) : Infinity;
        const stale = r.exam_token && (!r.started || now - Date.parse(r.started) > STALE_MS);
        if (r.exam_token && !stale) continue;
        // a worker that lost its labels sits the exam again every EXAM_RETRY_MS, for good (a repaired browser gets its labels back)
        // shortcut: no backoff for a worker that never recovers; add one if the exam rows pile up
        const reason = this.due.has(r.id) ? 'due' : !r.exam_at ? 'first' : stale ? 'stale' : r.degraded && age >= config().examRetryMs ? 'retry' : age >= config().examEveryMs ? 'periodic' : null;
        if (reason) this.start(r.id, reason);
      }
    } catch (e) {
      if (this.db.isOpen) console.error('exam tick failed:', (e as Error).message);
    }
  }

  // Creates the exam: one job per test in lane `exam`, pinned to the worker. A running exam of the same worker is replaced.
  start(workerId: number, reason: string) {
    const origin = this.origins.get(workerId);
    if (!origin) return void this.due.add(workerId);
    this.due.delete(workerId);
    const token = randomBytes(12).toString('hex');
    const now = new Date();
    const tests: Tests = {};
    const jobs: { id: string; site: string }[] = [];
    const dropped: string[] = [];
    this.db.tx(() => {
      for (const ex of this.db.prepare("SELECT token FROM exams WHERE worker_id = ? AND status = 'running'").all(workerId) as { token: string }[]) {
        this.db.prepare("UPDATE exams SET status = 'replaced' WHERE token = ?").run(ex.token);
        for (const j of this.db.prepare("SELECT id, status FROM jobs WHERE exam = ? AND status IN ('queued', 'running')").all(ex.token) as { id: string; status: string }[]) {
          this.db.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, error_class = 'cancelled', error = 'exam replaced' WHERE id = ?").run(now.toISOString(), j.id);
          this.outbox.job(j.id);
          if (j.status === 'queued') dropped.push(j.id);
        }
      }
      for (const [test, t] of Object.entries(TESTS)) {
        const nonce = randomBytes(12).toString('hex');
        const id = ulid();
        const site = `${EXAM_SITE}${token}:${test}`;
        const spec = specOf(test, `${origin}/exam/${token}/${test}`, nonce);
        this.db
          .prepare('INSERT INTO jobs (id, client_id, spec, engine, lane, status, deadline_at, created_at, site, labels, exam) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, JSON.stringify(spec), t.engine, 'exam', 'queued', new Date(now.getTime() + STALE_MS).toISOString(), now.toISOString(), site, pinned(workerId), token);
        tests[test] = { nonce, job_id: id, result: null };
        jobs.push({ id, site });
      }
      this.db.prepare("INSERT INTO exams (token, worker_id, reason, status, tests, started_at) VALUES (?, ?, ?, 'running', ?, ?)").run(token, workerId, reason, JSON.stringify(tests), now.toISOString());
      this.db.prepare('UPDATE workers SET exam_token = ? WHERE id = ?').run(token, workerId);
      this.db.prepare("DELETE FROM exams WHERE status != 'running' AND started_at < ?").run(new Date(now.getTime() - config().retentionHours * 3_600_000).toISOString());
    });
    for (const id of dropped) this.queues.remove(id);
    for (const j of jobs) this.queues.add(j.id, 'exam', j.site, [pinned(workerId)]);
    this.queues.queued();
    console.log(`[exam] worker ${workerId}: started (${reason})`);
  }

  // A normal job's `browser_launch` worker_error: the browser labels go at once, then the exam decides.
  launchFailed(workerId: number) {
    const labels = this.workers.labels(workerId);
    if (!labels.has('browser') && !labels.has('headful')) return;
    this.workers.setLabels(workerId, [...labels].filter((l) => l !== 'browser' && l !== 'headful'));
    this.db.prepare('UPDATE workers SET degraded = 1 WHERE id = ?').run(workerId);
    if (!config().examOff) this.start(workerId, 'launch');
  }

  // Every normal attempt's outcome: 5 `network` in a row over 3 sites is the worker's network.
  seen(workerId: number, site: string, outcome: string) {
    if (outcome !== 'network') return void this.streaks.delete(workerId);
    const s = this.streaks.get(workerId) ?? { n: 0, sites: new Set<string>() };
    this.streaks.set(workerId, s);
    s.n++;
    s.sites.add(site);
    if (s.n >= NETWORK_RUN && s.sites.size >= NETWORK_SITES) {
      this.streaks.delete(workerId);
      if (!config().examOff && !(this.db.prepare('SELECT exam_token FROM workers WHERE id = ?').get(workerId) as { exam_token: string | null }).exam_token) this.start(workerId, 'network');
    }
  }

  // An exam job has a result. Returns nothing; the last one grades the exam and sets the worker's labels.
  grade(token: string, jobId: string, msg: WorkerResult) {
    const ex = this.db.prepare('SELECT worker_id, reason, status, tests FROM exams WHERE token = ?').get(token) as { worker_id: number; reason: string; status: string; tests: string } | undefined;
    if (!ex || ex.status !== 'running') return;
    const tests = JSON.parse(ex.tests) as Tests;
    const name = Object.keys(tests).find((k) => tests[k].job_id === jobId);
    if (!name) return;
    tests[name].result = verdict(name, tests[name].nonce, msg);
    if (Object.values(tests).some((t) => t.result === null)) return void this.db.prepare('UPDATE exams SET tests = ? WHERE token = ?').run(JSON.stringify(tests), token);
    const passed = (l: Label) => Object.entries(TESTS).every(([k, t]) => t.label !== l || tests[k].result === 'pass');
    const labels = tests.static.result === 'pass' ? LABELS.filter(passed) : [];
    const prev = this.db.prepare('SELECT degraded FROM workers WHERE id = ?').get(ex.worker_id) as { degraded: number };
    const degraded = !labels.includes('http') || ((ex.reason === 'launch' || !!prev.degraded) && !labels.includes('browser'));
    this.db.tx(() => {
      this.db.prepare("UPDATE exams SET status = 'graded', tests = ? WHERE token = ?").run(JSON.stringify(tests), token);
      this.db.prepare('UPDATE workers SET exam_at = ?, exam_token = NULL, degraded = ? WHERE id = ?').run(new Date().toISOString(), degraded ? 1 : 0, ex.worker_id);
    });
    this.workers.setLabels(ex.worker_id, labels);
    console.log(`[exam] worker ${ex.worker_id}: ${labels.join(', ') || 'no labels'} (${Object.entries(tests).filter(([, t]) => t.result !== 'pass').map(([k, t]) => `${k}: ${t.result}`).join('; ') || 'all passed'})`);
    this.queues.queued(); // new labels: held claims look again
  }

  // What /exam/:token/:test serves, or undefined while no such exam is running.
  page(token: string, test: string, hop: string | undefined, headers: Record<string, string | string[] | undefined>): Page | undefined {
    const ex = this.db.prepare("SELECT tests FROM exams WHERE token = ? AND status = 'running'").get(token) as { tests: string } | undefined;
    const t = TESTS[test];
    const nonce = ex && t ? (JSON.parse(ex.tests) as Tests)[test]?.nonce : undefined;
    if (!nonce) return undefined;
    const answer = `<p id="answer">${nonce}</p>`;
    const own = `/exam/${token}/${test}`;
    switch (t.kind) {
      case 'static':
        return { status: 200, body: doc(answer) };
      case 'js':
        return { status: 200, body: doc(viaJs(setAnswer(nonce))) };
      case 'delayed':
        return { status: 200, body: doc(viaJs(`setTimeout(() => { ${setAnswer(nonce)} }, ${config().examDelayMs});`)) };
      case 'status':
        return { status: 404, body: doc(`<h1>Not found</h1>${answer}`) };
      case 'redirect': // 302, 302, a page that redirects by script, then the answer
        return hop === '2' ? { status: 302, location: `${own}?hop=3` } : hop === '3' ? { status: 200, body: doc(`<p>moving on</p><script>location.replace('${own}?hop=4')</script>`) } : hop === '4' ? { status: 200, body: doc(answer) } : { status: 302, location: `${own}?hop=2` };
      case 'challenge': {
        const key = `${token}/${test}`;
        const first = this.firstHit.get(key) ?? (this.firstHit.set(key, Date.now()), Date.now());
        if (Date.now() - first < config().examChallengeMs) return { status: 200, body: doc('<h1>Just a moment...</h1><p>Checking your browser before accessing the site.</p><script>setTimeout(() => location.reload(), 300)</script>') };
        return { status: 200, body: doc(answer) };
      }
      case 'echo': {
        const h = (k: string) => esc(headers[k]);
        return { status: 200, body: doc(`<pre id="answer">ua=${h('user-agent')}\nx-exam=${h('x-exam')}\ncookie=${h('cookie')}\nlang=${h('accept-language')?.split(',')[0]}</pre>`) };
      }
    }
  }
}
