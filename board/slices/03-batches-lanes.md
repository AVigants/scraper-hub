# Slice 03 — Batches, lanes, long-poll

Track: hub · Depends on: 01 · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
Bulk submits of up to 1000 jobs, a short priority lane with caps, dispatch that stays fast with 100k jobs queued,
workers that get new work within milliseconds, and callers that can wait for a result in one request.

## In scope
- `site()` in `src/contract`: registrable domain (port the alpha's `domainOf` with its `gov.lv` rule and its tests).
- `POST /v1/jobs` with `{ jobs: [...] }` (≤ 1000) → 202 `{ batch_id, tickets: [{ index, id, status }], rejected:
  [{ index, error }] }`; valid items are accepted even when others are rejected.
- `GET /v1/batches/:id` → counts per status; `?results=1&status=<s>&after=<cursor>&limit=<n ≤ 500>` pages through
  jobs with their results in a stable order. `DELETE /v1/batches/:id` cancels what is still queued.
- In-memory queues per `(lane, site)`, ordered by their oldest job, rebuilt from SQLite at boot. Claim iterates
  sites, not jobs (blueprint "Dispatch" steps 1, 2 and 4; exits, pacing and benches come in 05).
- Lanes in order: `exam` (empty until 06) → `priority` → `bulk`. Priority caps: per client (`priority_cap`, default
  5, counting queued + running) and in total (`PRIORITY_CAP_TOTAL`, default 20) → 429
  `{ error: "priority_full", retry_after }`.
- Long-poll claim: held up to `CLAIM_HOLD_MS` (25000) when nothing is eligible; released at once when a job arrives;
  released on shutdown.
- `?wait=<s>` on `POST /v1/jobs` (single job) and `GET /v1/jobs/:id`: hold until done or `s` seconds (clamped to 90)
  → 200 with the result, otherwise 202 / the current status. `?wait` with a batch → 400.
- Deadlines: `deadline_s` defaults to 48 h (bulk) and 300 s (priority); a sweeper fails overdue queued jobs with
  `deadline`.

## Out of scope
Cache and dedup (04); exits, pacing, benches, retries (05); `no_capable_worker` (06).

## Acceptance criteria
- **AC-03.1** 1000 items with 3 invalid → 202 with `batch_id`, 997 tickets aligned by index and 3 `rejected` with
  reasons; 1001 items → 400.
- **AC-03.2** Batch counts are correct; paging with `after` returns every done job exactly once in a stable order,
  also while jobs are still finishing.
- **AC-03.3** Batch cancel: queued tickets → `cancelled`; running ones finish normally; counts follow.
- **AC-03.4** 200 bulk jobs queued on a busy worker (`SLOTS=2`, 1 s pages); a priority job submitted later starts on
  the next free slot (within 1.5 s), ahead of every remaining bulk job.
- **AC-03.5** A 6th queued/running priority job for one client → 429 `priority_full` with `retry_after`; the total
  cap of 20 holds across clients; `npm run key -- client <name> --priority-cap n` sets a client's cap.
- **AC-03.6** An idle worker's claim is held (test: `CLAIM_HOLD_MS=3000`) and returns empty at the limit; a job
  submitted while it's held reaches the worker within 200 ms; stopping the hub releases held claims (the worker sees
  an error, not a hang).
- **AC-03.7** A 1 s job with `POST /v1/jobs?wait=10` → 200 with the full result after ~1 s; a 20 s job with
  `?wait=2` → 202 after ~2 s; `GET /v1/jobs/:id?wait=…` behaves the same; `wait=500` is clamped to 90; `?wait` on a
  batch → 400.
- **AC-03.8** 5000 bulk jobs for site A that no worker can take (`requires: ["nope"]`) ahead of 10 jobs for site B →
  B's jobs dispatch at once. With 50,000 queued jobs a claim answers in < 50 ms p95 (benchmark test).
- **AC-03.9** One worker with `SLOTS=1` runs one site's bulk jobs in submission order.
- **AC-03.10** A priority job nobody can take with `deadline_s: 2` → `failed` / `deadline` within ~3 s; a bulk job's
  `deadline_at` is its creation time + 48 h.
- **AC-03.11** Restart with 10,000 queued jobs across lanes and sites → queues rebuilt in the same order in < 5 s.
- **AC-03.12** `site()` unit tests: `www.autodoc.de` → `autodoc.de`; `ldm.gov.lv` → `ldm.gov.lv`; `a.b.gov.lv` →
  `b.gov.lv`; `shop.example.co.uk` → `example.co.uk`; `x.me.uk` → `x.me.uk`; an IP host stays the IP; the port is
  ignored; IDN → punycode.

## Changes earlier behaviour
- Slice 01's claim answered at once; now an idle claim waits up to `CLAIM_HOLD_MS`. Tests that call claim directly
  expect the hold or set a small `CLAIM_HOLD_MS`.

## Traps
- Pools and keep-alives fail on a trickle, not a burst: long-poll under a trickle (one job every 700 ms) must not
  lose a wake-up (test).
- Routing tests pin their jobs (no URL-hash ids).

## Reuse
`../scraperhub/server/src/scores.js` (`domainOf`, its tests in `../scraperhub/test/unit.js`), `../scraperhub/server/src/queue.js`.
