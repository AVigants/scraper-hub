# Slice 08 — BigQuery logger

Track: ops · Depends on: 05 · QA gate: `REPEAT=2 bash scripts/gate.sh`

## Goal
Every attempt, every finished ticket and a fleet snapshot each minute reach BigQuery (`a-v-dev.scraperhub`, EU)
through a SQLite outbox, so Grafana can show performance per worker, site, exit and lane. BigQuery being down or
slow never slows dispatch and never loses rows.

## In scope
- Port Ducky's `src/runs/bigquery.ts` to `src/hub/bq/`: REST, no SDK; a service-account key
  (`GOOGLE_APPLICATION_CREDENTIALS`) or gcloud ADC `authorized_user`; `BQ_API` (and the token URL) overridable so
  tests use a fake.
- Env `BQ_PROJECT`, `BQ_DATASET`, `BQ_LOCATION` (EU). Unset → nothing goes to the outbox and nothing leaves the
  machine.
- Table `outbox (id, tbl, row, created_at, sent_at, failed, error)`: rows written in the same transaction as the
  attempt or job they describe. A flush every `BQ_FLUSH_MS` (60000) sends up to 500 unsent rows per table with
  `insertId` = outbox id; `sent_at` set on success. Rows that BigQuery rejects (`insertErrors`) are marked `failed`
  with the error, and the rest of the batch is still marked sent.
- At boot, with BigQuery configured: create the dataset and tables if missing (idempotent), tables partitioned by
  day on `ts` and clustered as in blueprint "BigQuery logger".
- Tables and columns from blueprint "BigQuery logger": `attempts`, `jobs`, `fleet`. Never exported: job headers,
  cookies, script, extras.
- Fleet snapshot every `FLEET_EVERY_MS` (60000): one row per online worker and one hub row. Workers send the stats
  it needs (slots, busy, browsers, RSS, Chromium process count, version) with each claim.
- Retention: sent and failed outbox rows older than `RETENTION_HOURS` are deleted; unsent rows are kept.
- `docs/bq-queries.sql`: Grafana-ready queries: success rate per site per day; p50 / p95 `total_ms` per worker;
  blocks per exit IP × site; queue wait p95 per lane.
- A fake BigQuery for tests (local HTTP server: token, datasets, tables, insertAll), as Ducky's e2e test does.

## Out of scope
Grafana dashboards, BigQuery views, backfilling the alpha's data.

## Acceptance criteria

> Arthur, 2026-12-14: no LIVE run yet. The slice merges with its `LIVE=1` ACs written but skipped; they run in one LIVE
> pass at the very end, on Arthur's go. QA: a skipped LIVE AC is not a FAIL; check the test exists and skips cleanly.
Every wait has a deadline (board/README.md "Time limits"): a test waits at most the time named here and fails at once
when a worker or hub it depends on has exited.
- **AC-08.1** BigQuery env unset → the outbox stays empty, no request leaves the machine (a fake on `BQ_API` gets
  none), scraping works.
- **AC-08.2** With the fake: 4 distinct jobs (one retried once) and a 5th ticket that repeats one of them from the
  cache → after one flush (within 5 s of the last job finishing, with a small flush interval) the fake holds 5 `attempts` rows and 5 `jobs` rows (the cached one: `cached: true`, 0
  attempts); fields match the schema (site, worker, exit, exit IP, engine, outcome, HTTP status,
  timings, bytes, worker sha, tags; ticket, lane, cached, attempts, ms from submit to finish).
- **AC-08.3** Dataset and table creation requests carry DAY partitioning on `ts` and the clustering from the
  blueprint; a second boot creates nothing new.
- **AC-08.4** The fake answers 500 (or hangs) for 3 flushes → rows wait; when it recovers every row arrives once, within 2 flush intervals.
  Retries reuse the same `insertId`; sent rows are never sent again.
- **AC-08.5** The fake rejects row 2 of a batch → that row is marked `failed` with the error, the others are marked
  sent (within 1 flush interval), later flushes go on.
- **AC-08.6** With a small `FLEET_EVERY_MS`, each interval brings, within that interval + 1 s, one row per online worker (slots, busy, browsers,
  RSS, Chromium count, version) and one hub row (queued per lane, age of the oldest queued job, workers online).
- **AC-08.7** A fake that hangs 30 s per request doesn't slow dispatch: claim p95 stays < 50 ms and 20 jobs finish within 15 s. Each BigQuery request has its own deadline (≤ 10 s).
- **AC-08.8** Hub killed with unsent rows → they are sent within 2 flush intervals of the restart, with the same `insertId`s.
- **AC-08.9** The token works from a service-account key and from an ADC `authorized_user` file (fake token
  endpoint); after a 401 the token is refreshed once and the insert retried within 1 flush interval. No token, key or cookie appears in
  logs, in the outbox or in the exported rows.
- **AC-08.10** `docs/bq-queries.sql` holds the 4 queries and uses only columns that exist in the schemas.
- **AC-08.11** `LIVE=1` (Arthur's go: the run creates `a-v-dev.scraperhub`): rows of a 20-job run show up in
  BigQuery within 2 minutes; the 4 queries run.

## Traps
- BigQuery dedups streaming inserts by `insertId` on a best-effort basis → stable ids, never resend sent rows (AC-08.4).
- A cached token goes stale after a laptop suspend (seen with Grafana's BigQuery 401s) → refresh on 401 (AC-08.9).

## Reuse
`../ducky/src/runs/bigquery.ts` (client, schemas, `ensureTable`, `insertRows`), `../ducky/src/runs/runs.service.ts`
(outbox flush), `../ducky/test/e2e.test.ts` (fake BigQuery).
