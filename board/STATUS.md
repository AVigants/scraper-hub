# Status

▶ Resumed 2026-12-13 evening. 03b merged; 02 and 04 resume on top of it.

| # | Slice | Track | Depends on | Status | Round | Notes |
|---|---|---|---|---|---|---|
| 00 | Scaffold | core | — | merged | 1 | QA r1 pass, tag slice-00 |
| 01 | Tracer bullet (http engine) | core | 00 | merged | 1 | QA r1 pass, tag slice-01 |
| 02 | Browser engine | worker | 01 | dev r1 | 1 | fix in (Chromium tree kill, cleanup); gate after merging main |
| 03 | Batches, lanes, long-poll | hub | 01 | merged | 1 | QA r1 pass, tag slice-03 |
| 03b | Test stability (test-only) | tests | 03 | merged | 1 | QA r1 pass, tag slice-03b |
| 04 | Cache + dedup | hub | 03 | dev r2 | 2 | QA r1 paused (PENDING): only G2 flake (fixed by 03b) + D1 RETENTION_HOURS in .env.example |
| 05 | Exit IPs, ledger, pacing, retries | hub + worker | 02, 03 | todo | | |
| 06 | Exam, labels, enrollment | hub + worker | 05 | todo | | |
| 07 | Proxy exits, browser pool, contexts | worker | 06 | todo | | LIVE test needs Arthur |
| 08 | BigQuery logger | ops | 05 | todo | | LIVE test needs Arthur |
| 09 | MCP + Swagger | hub | 06 | todo | | |
| 10 | Chaos + 24 h soak | all | 07, 08, 09 | todo | | LIVE soak needs Arthur |

Parallel windows: after 01 → 02 ∥ 03; after 03 → 04 (while 02 may still run); after 05 → 06 ∥ 08; after 06 → 07 ∥ 09.

Moving Ducky onto the hub happens in `../ducky` after slice 10, on Arthur's go.
