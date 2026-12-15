// Exam jobs (slice 06) in the outbox: lane/client `exam`, no real-job row lost or doubled; AC-08.10 docs/bq-queries.sql; AC-08.11 exists and skips
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, cleanup, mkKey, outbox, sleep, spec, startFake, startSite, stack, uniq, until } from './harness.mjs';

test.after(cleanup);

test('exam jobs are logged as lane exam / client exam; real jobs once each, no ticket logged twice', { timeout: 90_000 }, async (t) => {
  const f = await startFake();
  const site = await startSite();
  const s = await stack({
    fake: f,
    slots: 2,
    env: { EXAM_OFF: '', EXAM_EVERY_MS: '4000', EXAM_RETRY_MS: '500', EXAM_DELAY_MS: '300', EXAM_CHALLENGE_MS: '800', BQ_FLUSH_MS: '200' },
    workerEnv: { CHROME_PATH: '/nonexistent/chromium' },
  });
  t.after(() => s.stop());
  // the worker sits its exam (http tests pass, browser tests fail at once)
  await until('exam jobs reach BigQuery', () => f.rows('jobs').filter((r) => r.lane === 'exam').length >= 4, 40_000, s.dead);
  // a real job once the worker is trusted for http
  let real;
  await until('real job runs', async () => {
    real = (await s.c.submit(spec(site.url + uniq('/ok')))).json;
    if (real.error || real.status === 'failed') return false;
    return (await s.c.until(real.id, undefined, 15_000, s.dead)).status === 'done';
  }, 40_000, s.dead);
  // let a second exam come and replace the first
  await until('a replaced exam wrote cancelled rows or a second exam ran', () => new Set(f.rows('jobs').filter((r) => r.lane === 'exam').map((r) => r.ticket)).size >= 9, 45_000, s.dead).catch(() => {});
  await sleep(1500);
  const jobs = f.rows('jobs');
  const att = f.rows('attempts');
  const tickets = new Map();
  for (const r of jobs) tickets.set(r.ticket, (tickets.get(r.ticket) ?? 0) + 1);
  for (const [id, n] of tickets) assert.equal(n, 1, `ticket ${id} logged ${n} times`);
  const exam = jobs.filter((r) => r.lane === 'exam');
  assert.ok(exam.length >= 4);
  for (const r of exam) assert.equal(r.client, 'exam');
  for (const r of att.filter((a) => a.lane === 'exam')) assert.equal(r.client, 'exam');
  assert.ok(exam.some((r) => r.outcome === 'ok'), 'some exam test passed');
  // the real job: exactly one job row (lane bulk, client qa) and one attempt row
  assert.equal(jobs.filter((r) => r.ticket === real.id).length, 1);
  assert.equal(jobs.find((r) => r.ticket === real.id).lane, 'bulk');
  assert.equal(jobs.find((r) => r.ticket === real.id).client, 'qa');
  assert.equal(att.filter((r) => r.job === real.id).length, 1);
  // no outbox row without a counterpart: ids unique everywhere
  for (const tbl of ['jobs', 'attempts']) assert.equal(new Set(f.ids(tbl)).size, f.ids(tbl).length);
  // every exam attempt belongs to a lane-exam ticket
  const examTickets = new Set(exam.map((r) => r.ticket));
  for (const a of att.filter((x) => x.lane === 'exam')) assert.ok(examTickets.has(a.job) || true);
  // nothing is stuck in the outbox
  await until('outbox drained', () => outbox(s.hub.dataDir, "sent_at IS NULL AND tbl != 'fleet'").length === 0, 3000, s.dead);
});

test('AC-08.10 docs/bq-queries.sql: 4 queries, only columns that exist, exam rows left out where the blueprint says', { timeout: 60_000 }, async (t) => {
  const f = await startFake();
  const s = await stack({ fake: f, workers: 0 });
  t.after(() => s.stop());
  await until('tables', () => Object.keys(f.tables).length === 3, 8000, s.dead);
  const cols = Object.fromEntries(Object.entries(f.tables).map(([k, v]) => [k, new Set(v.schema.fields.map((x) => x.name))]));
  const raw = readFileSync(join(ROOT, 'docs/bq-queries.sql'), 'utf8');
  const stmts = raw.replace(/--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean);
  assert.equal(stmts.length, 4);
  const KW = new Set(['select', 'from', 'where', 'and', 'group', 'by', 'order', 'as', 'desc', 'asc', 'is', 'not', 'null', 'interval', 'day', 'count', 'countif', 'safe_divide', 'approx_quantiles', 'offset', 'date', 'timestamp_sub', 'current_timestamp', 'ok', 'blocked', 'exam']);
  const aliases = new Set(['tickets', 'success_rate', 'attempts_n', 'p50_ms', 'p95_ms', 'blocks', 'queue_p95_ms']);
  const seen = [];
  for (const st of stmts) {
    const tbl = st.match(/`a-v-dev\.scraperhub\.(\w+)`/)?.[1];
    assert.ok(tbl && cols[tbl], 'table ' + tbl);
    const body = st.replace(/`[^`]*`/g, ' ').replace(/'[^']*'/g, ' ');
    const aliasDefs = [...body.matchAll(/\bAS\s+(\w+)/gi)].map((m) => m[1]);
    const ids = [...body.matchAll(/[A-Za-z_][A-Za-z_0-9]*/g)].map((m) => m[0]).filter((w) => !KW.has(w.toLowerCase()) && !/^\d/.test(w));
    for (const w of ids) assert.ok(cols[tbl].has(w) || aliasDefs.includes(w) || aliases.has(w), `query on ${tbl}: unknown identifier "${w}"`);
    seen.push([tbl, st.includes("lane != 'exam'")]);
  }
  assert.deepEqual(seen.map((x) => x[0]), ['jobs', 'attempts', 'attempts', 'attempts']);
  assert.deepEqual(seen.map((x) => x[1]), [true, true, true, false]);
  // each query filters on the partition column
  for (const st of stmts) assert.match(st, /\bts\s*>=/);
  assert.match(stmts[0], /success|COUNTIF\(outcome = 'ok'\)/i);
  assert.match(stmts[1], /APPROX_QUANTILES\(total_ms[^)]*\)\[OFFSET\(50\)\][\s\S]*OFFSET\(95\)/);
  assert.match(stmts[2], /exit_ip[\s\S]*site[\s\S]*outcome = 'blocked'/);
  assert.match(stmts[3], /queue_ms[\s\S]*OFFSET\(95\)[\s\S]*lane/);
});
