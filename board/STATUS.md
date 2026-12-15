# Status

## ▶ Resume here (checkpoint 2026-12-15 08:30)

Merged on `main` (tags `slice-00` … `slice-08`): 00, 01, 02, 03, 03b, 04, 05, 05b, 06, 08. Main gate: `REPEAT=2` green,
331 + 27 Chromium + 2 bench. Left: 07, 09 (both built, in QA), then 10, then one LIVE pass.

To continue (lead = Arthur's interactive Opus session, `board/README.md` → Lead playbook):
1. **Slice 07** (branch `slice/07-proxy-exits`, 9a488af): dev r1 done, own gate green. QA r1 was in progress and is not
   pushed (it lives in a local worktree). Start a fresh QA r1 on 9a488af; brief: STATUS row 07 + the notes below.
2. **Slice 09** (branch `slice/09-mcp-swagger`, efb5d14): dev r1 done, own gate green. QA r1 was in progress; its
   partial tests are in `board/qa/tests/09/` (unreviewed). Start a fresh QA r1 on efb5d14 (it may reuse or replace them).
3. Merge each on PASS (rebase on main, `git range-diff`, `--ff-only`, copy `board/qa/tests/NN/` → `test/qa/NN/`,
   `REPEAT=2 bash scripts/gate.sh` on main, tag, diary line). Both branches predate slice 08 on main: expect a rebase.
4. **Slice 10** (chaos + 24 h soak) once 07 and 09 are merged: add deadlines to its ACs first.
5. LIVE pass (07 Mullvad, 08 BigQuery `a-v-dev.scraperhub`, 10 soak) only on Arthur's go, after 10.

Open decision for Arthur: a worker always has a `direct` exit (the exam runs there) even when its exits file lacks it,
so `proxy: "any"` can go out on the home IP. Default kept: as is. Alternative: `any` = only the file's exits.

Notes: run every gate as is (run.sh blocks suspend); `gate.sh` gives up after 15 min waiting for the lock (retry);
devs/QA sometimes stall after their report: check the branch before re-spawning. Usage limits stop agents: resume
them with SendMessage after the reset.

⏭ LIVE runs (07, 08, 10) are deferred to the very end (Arthur, 2026-12-14): slices merge with their LIVE ACs skipped; one LIVE pass after slice 10, on Arthur's go.

| # | Slice | Track | Depends on | Status | Round | Notes |
|---|---|---|---|---|---|---|
| 00 | Scaffold | core | — | merged | 1 | QA r1 pass, tag slice-00 |
| 01 | Tracer bullet (http engine) | core | 00 | merged | 1 | QA r1 pass, tag slice-01 |
| 02 | Browser engine | worker | 01 | merged | 3 | QA r3: D1 crashpad ~11 s accepted as shortcut (Arthur), fix in 07; tag slice-02 |
| 03 | Batches, lanes, long-poll | hub | 01 | merged | 1 | QA r1 pass, tag slice-03 |
| 03b | Test stability (test-only) | tests | 03 | merged | 1 | QA r1 pass, tag slice-03b |
| 04 | Cache + dedup | hub | 03 | merged | 2 | QA r2 pass, tag slice-04; lead fixed AC-04.9 QA test race |
| 05 | Exit IPs, ledger, pacing, retries | hub + worker | 02, 03 | merged | 1 | QA r1 pass, tag slice-05 |
| 05b | Host stability (GPU off, AC-03.4) | worker + tests | 05 | merged | 1 | QA r1 pass, tag slice-05b |
| 06 | Exam, labels, enrollment | hub + worker | 05 | merged | 1 | QA r1 pass, tag slice-06 |
| 07 | Proxy exits, browser pool, contexts | worker | 06 | qa r1 | 1 | dev gate green 9a488af (crashpad killed by SHUB_PROFILE env); open: implicit `direct` exit → Arthur; LIVE skipped |
| 08 | BigQuery logger | ops | 05 | merged | 1 | QA r1 pass, tag slice-08; LIVE AC-08.11 deferred to the end |
| 09 | MCP + Swagger | hub | 06 | qa r1 | 1 | dev gate green efb5d14; MCP SDK dep added |
| 10 | Chaos + 24 h soak | all | 07, 08, 09 | todo | | LIVE soak needs Arthur |

Parallel windows: after 01 → 02 ∥ 03; after 03 → 04 (while 02 may still run); after 05 → 06 ∥ 08; after 06 → 07 ∥ 09.

Moving Ducky onto the hub happens in `../ducky` after slice 10, on Arthur's go.
