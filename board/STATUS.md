# Status

▶ Resumed 2026-12-13 evening. First: 03b (test stability), then 02 and 04 merge main and finish.

On resume, first: earlier QA regression tests are timing-fragile under load, and they turn the 02 and 04 gates red:
- `test/qa/03/batches.test.mjs` "AC-03.3 batch cancel": a race; fails 1/8 even on main 6139656, 4/8 on the 04 branch.
- `test/qa/01/protocol.test.mjs` 5 MB result: builds and uploads 5 MB inside a 1500 ms lease with no renewal; took 961 ms when it passed.
- slice 03 dev tests AC-03.8 p95 benchmark and the long-poll trickle (seen by dev 02).
Fix these (lead's call: a fresh dev on a test-only branch) before judging 02 or 04 on G2.
QA 04 r1: everything passes except G2 (the flake above) and D1 (RETENTION_HOURS missing from .env.example).

| # | Slice | Track | Depends on | Status | Round | Notes |
|---|---|---|---|---|---|---|
| 00 | Scaffold | core | — | merged | 1 | QA r1 pass, tag slice-00 |
| 01 | Tracer bullet (http engine) | core | 00 | merged | 1 | QA r1 pass, tag slice-01 |
| 02 | Browser engine | worker | 01 | dev r1 | 1 | paused: fix in (Chromium tree kill, try/finally cleanup), gate not green yet; last REPEAT=3 runs flaked only in slice 03 timing tests (AC-03.8 p95, long-poll trickle) — cause unknown |
| 03 | Batches, lanes, long-poll | hub | 01 | merged | 1 | QA r1 pass, tag slice-03 |
| 03b | Test stability (test-only) | tests | 03 | dev r1 | 1 | flaky earlier tests block 02/04 gates |
| 04 | Cache + dedup | hub | 03 | qa r1 | 1 | QA on c3c3419 paused; branch merged main → 42668b4; solo 50k benchmark not run yet |
| 05 | Exit IPs, ledger, pacing, retries | hub + worker | 02, 03 | todo | | |
| 06 | Exam, labels, enrollment | hub + worker | 05 | todo | | |
| 07 | Proxy exits, browser pool, contexts | worker | 06 | todo | | LIVE test needs Arthur |
| 08 | BigQuery logger | ops | 05 | todo | | LIVE test needs Arthur |
| 09 | MCP + Swagger | hub | 06 | todo | | |
| 10 | Chaos + 24 h soak | all | 07, 08, 09 | todo | | LIVE soak needs Arthur |

Parallel windows: after 01 → 02 ∥ 03; after 03 → 04 (while 02 may still run); after 05 → 06 ∥ 08; after 06 → 07 ∥ 09.

Moving Ducky onto the hub happens in `../ducky` after slice 10, on Arthur's go.
