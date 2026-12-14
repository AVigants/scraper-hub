# Status

▶ Resumed 2026-12-14. First 05b (GPU off + AC-03.4 deterministic), then 06 and 08 rebase on it and finish.

⏭ LIVE runs (07, 08, 10) are deferred to the very end (Arthur, 2026-12-14): slices merge with their LIVE ACs skipped; one LIVE pass after slice 10, on Arthur's go.

▶ Resumed 2026-12-13 evening. 03b merged; 02 and 04 resume on top of it.

| # | Slice | Track | Depends on | Status | Round | Notes |
|---|---|---|---|---|---|---|
| 00 | Scaffold | core | — | merged | 1 | QA r1 pass, tag slice-00 |
| 01 | Tracer bullet (http engine) | core | 00 | merged | 1 | QA r1 pass, tag slice-01 |
| 02 | Browser engine | worker | 01 | merged | 3 | QA r3: D1 crashpad ~11 s accepted as shortcut (Arthur), fix in 07; tag slice-02 |
| 03 | Batches, lanes, long-poll | hub | 01 | merged | 1 | QA r1 pass, tag slice-03 |
| 03b | Test stability (test-only) | tests | 03 | merged | 1 | QA r1 pass, tag slice-03b |
| 04 | Cache + dedup | hub | 03 | merged | 2 | QA r2 pass, tag slice-04; lead fixed AC-04.9 QA test race |
| 05 | Exit IPs, ledger, pacing, retries | hub + worker | 02, 03 | merged | 1 | QA r1 pass, tag slice-05 |
| 05b | Host stability (GPU off, AC-03.4) | worker + tests | 05 | qa r1 | 1 | gate green 7b5e632; GPU off (0 nouveau lines), pacing tolerance 150 ms |
| 06 | Exam, labels, enrollment | hub + worker | 05 | dev r1 | 1 | paused at a0f1a84 (fixed key-CLI busy_timeout race); REPEAT=3 not yet green, run-2 stalls blamed on host GPU |
| 07 | Proxy exits, browser pool, contexts | worker | 06 | todo | | LIVE test needs Arthur |
| 08 | BigQuery logger | ops | 05 | dev r1 | 1 | paused at c575e48: built, final gate not confirmed (AC-08.6 chromium after TTL change unseen); LIVE skipped; merge after 06 conflicts db/workers/dispatch, exam jobs must log via Outbox |
| 09 | MCP + Swagger | hub | 06 | todo | | |
| 10 | Chaos + 24 h soak | all | 07, 08, 09 | todo | | LIVE soak needs Arthur |

Parallel windows: after 01 → 02 ∥ 03; after 03 → 04 (while 02 may still run); after 05 → 06 ∥ 08; after 06 → 07 ∥ 09.

Moving Ducky onto the hub happens in `../ducky` after slice 10, on Arthur's go.
