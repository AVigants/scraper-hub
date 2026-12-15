# scraperhub_v_1

ScraperHub v1.00: the scraping service Arthur's products call (Ducky first). Hub (NestJS 12) + worker
(TypeScript) in one repo. Design, job spec, data model, API, build order: `blueprint.md`.
The alpha (`../scraperhub`, `../scraperhub-worker`, live on the Pi) stays untouched.

## Rules

- The hub runs locally on fedora. ⛔ No Pi deploys until Arthur says so.
- Build in vertical slices (blueprint "Build order"): one slice → e2e → docs → commit.
- Before touching browser code, read blueprint "Traps to carry over": every ported trap gets a test.
- Test against local fixture sites and scratch DBs, never live data.

## How we build (agents read this)

- An agent fleet builds the slices: the lead (Opus 5.5, Arthur's interactive session) and the `dev` and `qa`
  subagents (Sonnet 5.5, high effort), each in its own git worktree. Process, passage criteria and formats:
  `board/README.md`. Specs: `board/slices/`. Progress: `board/STATUS.md`.
- The board lives in the main checkout, `/home/av/Documents/code/scraperhub_v_1/board/`, also when you work in a worktree.
- One slice per dev. Devs commit only to their `slice/NN-name` branch; only the lead merges to `main`. Nothing is
  pushed by agents; Arthur pushes to github.com/AVigants/scraper-hub himself.
- Tests: port 0 (never 3060: Arthur's hub may run there), a temp `DATA_DIR`, local fixture sites. Real sites only in
  `LIVE=1` tests, run only on Arthur's go.
- Stop processes by PID (`pkill` and `killall` are denied). Leave no Chromium or Xvfb behind.
- ⛔ No ssh, scp, rsync, tailscale or push: everything stays on this machine.

## Commands

- `bash scripts/gate.sh [dir]` (`npm run gate` once slice 00 lands): build + full suite, `REPEAT=n` runs it n
  times. What the dev stop hook, QA and the lead run.
- `bash .claude/hooks/test.sh`: checks the guard and stop hooks.
- `bash scripts/run.sh <command>`: the only way to run heavy work (a test run or one file, a hub/worker by hand, anything
  with Chromium). One at a time machine-wide, own cgroup capped at 5 CPUs / 8 GB / no swap, killed after 600 s
  (`RUN_TIMEOUT_S`), whole cgroup killed afterwards. `gate.sh` uses it. The guard refuses bare `node --test`, `npm test`
  and hand-started hubs/workers. Details: board/README.md "Machine resources".
- `npm run build` (tsc → `dist/`), `npm test` (tsc, then `test:main`: `node --test` over `dist/test/**/*.test.js` and `test/qa/**/*.test.mjs`, then `test:browser`: `dist/test/browser/*.chromium.js` alone (Chromium-heavy: next to other files it starved their timing tests), then `test:bench`: `dist/test/bench/*.bench.js` alone (the gate runs each stage as its own run.sh, 600 s each): timing benchmarks are `test/bench/*.bench.ts` (not `.test.`, so the parallel glob skips them) so no other file's load skews them).
- `npm run hub` (127.0.0.1:3060; env `PORT`, `BIND`, `DATA_DIR`, defaults in `.env.example`; env beats `.env`),
  `npm run worker` (env `HUB_URL`, `WORKER_KEY` or `ENROLL_TOKEN` + `DATA_DIR` (saves its key in `DATA_DIR/worker-key`), `WORKER_NAME`, `WORKER_VERSION`, `SLOTS`, `POLL_MS`; browser jobs: `CHROME_PATH`, `BROWSER_IDLE_MS`, `CHALLENGE_BUDGET_MS`, `PROTOCOL_TIMEOUT_MS`, `LAUNCH_TIMEOUT_MS`; needs Chromium and Xvfb).
- `npm run key -- client <name> [--priority-cap n]` (prints the key once) · `key -- worker <name>` · `key -- list` · `key -- revoke <name>` (clients).
- Hub: `GET /v1/health` (open), `GET /v1/whoami`, client routes `POST /v1/jobs[?wait=s]` (one job or `{ jobs: [...] }` ≤ 1000), `GET /v1/jobs/:id[?wait=s]`,
  `DELETE /v1/jobs/:id`, `GET` / `DELETE /v1/batches/:id` (Bearer client key),
  worker routes `POST /v1/worker/claim|lease|result` (Bearer worker key; the wrong kind of key → 403), `POST /v1/worker/enroll` (Bearer `ENROLL_TOKEN`; 404 without one), exam pages `GET /exam/:token/:test` (open, only while that exam runs), Swagger `/docs`, OpenAPI JSON `/docs-json`.

## Layout

```
src/contract/   job.ts (JobSpec zod, outcomes), messages.ts (claim / lease / result), site.ts (site(): registrable domain), ssrf.ts (validateUrl, shared by hub and worker),
                identity.ts (identity(): sha256 of the output-changing fields), ulid.ts, index.ts (CONTRACT_VERSION + re-exports)
src/hub/        main.ts (listen), app.ts (createApp), config.ts (env defaults), db.ts (node:sqlite, WAL, schema in code),
                clients.service.ts / workers.service.ts (sha256 key stores, keys.ts), auth.ts (global guard, @Public(), @WorkerOnly(),
                @CurrentClient(), @CurrentWorker()), controllers.ts (jobs + worker routes), jobs.service.ts (submit / get / cancel),
                queues.service.ts (in-memory queues per (lane, site, labels), rebuilt from SQLite at boot; finish wake-ups),
                executions.service.ts (cache read, in-flight dedup: joined tickets, promote on cancel / deadline, retention),
                dispatch.service.ts (claim with long-poll + exit choice + gap wake-up timer, lease, idempotent result + retries, sweeper: expired leases + deadlines),
                exam.service.ts (the exam: tests, pages, grading, triggers; labels come from it), exam.controller.ts (GET /exam/:token/:test),
                exits.service.ts (exits workers report, online workers, `verdict()`: is an exit left for a site), pacing.service.ts (ledger / bench, host rules, gap + in-flight per (exit IP, site)),
                fleet.controller.ts (GET /v1/fleet, /v1/hosts/:site), site in contract/site.ts, extras.ts (gz files under DATA_DIR/extras), key-cli.ts
src/hub/bq/     BigQuery logger (slice 08): client.ts (REST, token, ensure tables, insertAll), schema.ts (the 3 tables), outbox.service.ts (rows written with the attempt / job, flush timer, fleet snapshot)
src/worker/     main.ts (env, start, SIGTERM closes browsers), loop.ts (claim → run → post result with retries, lease renewal), exits.ts (the exit list, public-IP echo checks), http-engine.ts (fetch, classification),
                browsers.ts (puppeteer-real-browser pool by (exit, headless), own Xvfb, idle close, kill by PID), browser-engine.ts (the browser job pipeline)
docs/           bq-queries.sql (Grafana queries on the BigQuery tables)
test/           *.test.ts (compiled to dist/test), helpers/hub.ts (child-process hub / worker on port 0 + temp DATA_DIR),
                helpers/api.ts (hub + keys + request helpers), helpers/fleet.ts (IP echo, workers with their own IP, fleet polling, stub claims with exits), helpers/proxy.ts (502 fault proxy), helpers/stack.ts (hub + worker + sites; `worker()` adds more; checks no Chromium / Xvfb is left), helpers/exam.ts (a stub worker that sits the exam by hand: earns every label without Chromium),
                helpers/procs.ts (/proc: a worker's browsers, Xvfb, display), fixtures/site.ts (local fixture site, incl. JS / challenge / hang pages),
                bench/ (timing benchmarks, run alone after the rest), browser/ (`*.chromium.ts`: every Chromium test, one process, run alone before the benchmarks), qa/ (QA's regression .test.mjs, run by npm test)
```

## Gotchas

- Nest 12 is ESM-only: local imports need the `.js` suffix. `@nestjs/swagger` 12 needs TypeScript ≤ 6.
- Config is env + documented defaults only (`src/hub/config.ts`); never bake `ENV` into an image (alpha trap).
- Tests spawn the compiled hub (`dist/src/hub/main.js`) with `PORT=0` and a temp `DATA_DIR`, read the port from the
  "listening on" log line, stop it by PID. Never port 3060.
- `npm run key` / `hub` / `worker` run `tsc` first, so `dist/` is current.
- Job ids are ULIDs (never a URL hash); every timestamp on the wire is `toISOString()`; the contract schemas are `.strict()`.
- A result is applied once: unknown, lost, re-dispatched or repeated `attempt_id` → `{ applied: false }`, so retrying a POST is safe.
- `SSRF_ALLOW_HOSTS` is for tests; hub and worker each read their own. The worker re-checks every redirect hop.
- A claim with nothing eligible is held for `CLAIM_HOLD_MS` (25 s): tests that make empty claims set `CLAIM_HOLD_MS` small (200 ms).
  Held claims are dropped when the worker hangs up (`res` close) and answered 503 when the hub stops; the take-or-register step is one tick, so no wake-up is lost.
- Queues are in memory; every path that makes a job leave `queued` (claim, cancel, deadline) must call `Queues.remove` / `finished`, and every path that
  makes one `queued` (submit, expired lease) `Queues.add` then `queued()`. A batch's ids are ULIDs: paging is by id.
- Dedup: a ticket with `joined_to` is not in any queue; only the leader row is. Every path that ends or requeues a leader
  (result, cancel, deadline, expired lease) must update its joined tickets (`Executions.finish` / `promote` / `mirror`). Tests that are
  not about cache or dedup use a unique URL per job (`?n=`). `RETENTION_HOURS` may be fractional in tests.
- Browser worker: never rely on `DISPLAY` / `WAYLAND_DISPLAY` (the worker starts its own Xvfb and strips Wayland from Chromium's env); a test
  that SIGKILLs a worker leaves its Chromium + Xvfb behind: stop workers with SIGTERM. `/proc/<chromium>/environ` is unreadable (Chromium
  rewrites it); find Chromium by `--user-data-dir=` (profiles live in the worker's `TMPDIR`).
- Chromium always launches with `--disable-gpu`: Fedora's chromium wrapper adds `--enable-gpu-rasterization --ignore-gpu-blocklist`, so the GPU process opened
  `/dev/dri` on the nouveau card and stalled the whole host for ~39 s (millions of `nouveau` kernel lines). Software rendering on Xvfb is fine. Tests check the flag and that no browser process holds `/dev/dri`.
- Browser launch: chrome-launcher polls DevTools ~25 s and ignores a Chromium that already died, so `launch()` also watches `<profile>/chrome.pid`
  (dead → fail at once) and a `LAUNCH_TIMEOUT_MS` deadline. Test stacks (`makeStack`) set `ctx.dead`: `waitFor` fails naming the worker's exit
  instead of waiting out its own timeout. A test that runs a launch-failure case sets `LAUNCH_TIMEOUT_MS` low and a `{ timeout }` ≤ 3× its measured time.
- rebrowser-puppeteer never calls `Runtime.enable`: `page.on('console' | 'pageerror')` is silent, use a CDP session.
- Exits (slice 05): ledger, pacing and `max_parallel` key on the exit's public IP, from the worker's IP echo (`EXIT_IP_URL`). Test workers point it at a closed port
  (`startWorker` default: no IP, so every worker is its own identity) or at `startEcho`. The hub test helper and the QA harnesses start hubs with
  `MAX_PARALLEL=64` and `BENCH_MS=1` (one fixture site takes many jobs at once and many blocks); `test/exits.test.ts` sets them back.
  A stub claim without `exits` is one `direct` exit without IP. 3 blocks in a row bench an IP on a site for `BENCH_MS`; a new job for a site benched on every
  online exit fails `no_capable_worker` at submit. Pacing tests use gaps ≥ 1 s and check starts at the fixture (`site.times`).
- Exam (slice 06): labels come from the hub's exam, never from the claim; test hubs run with `EXAM_OFF=1` (`test/helpers/hub.ts` and the five `test/qa/0N/harness.mjs` set it: labels = what the claim says),
  slice 06's own tests clear it (`EXAM_OFF: ''`). An http-only test worker = `CHROME_PATH=/nonexistent` (its exam fails the browser tests at once, no Chromium). A stub that must pass the exam uses
  `test/helpers/exam.ts` (`passExam`, `sitExam`). A browser job (headless false by default) needs `headful`: stubs claiming it send `['browser', 'headful']`. Jobs nobody can run fail `no_capable_worker`
  at submit once some worker is online and none holds the labels; a test that needs such a job to stay queued first makes a worker that holds the label and is busy (a claim with `free: 0`).
  A running exam's pages exist only until it is graded. The exam's jobs go out in one claim beyond `free`, skip pacing and the ledger, and carry `exam_origin` (the worker's SSRF guard lets that host through for that job).
- BigQuery logger (slice 08): `BQ_PROJECT` unset = off (no outbox rows, no requests). `BQ_DATASET` (scraperhub), `BQ_LOCATION` (EU), `BQ_FLUSH_MS` (60000), `BQ_TIMEOUT_MS` (10000, per request),
  `FLEET_EVERY_MS` (60000), `BQ_API` / `BQ_TOKEN_URL` (tests: the fake in `test/helpers/bq.ts`), credentials `GOOGLE_APPLICATION_CREDENTIALS` or gcloud ADC. The test helper hub strips every `BQ_*` and the
  credentials from the parent env: a test hub talks to BigQuery only through a fake. Outbox rows are written inside the attempt's / ticket's transaction (`Outbox.attempt` / `Outbox.job`); every new path that
  finishes a ticket must call `Outbox.job` (exam jobs too: lane `exam`, client `exam`, left out of the Grafana queries 1-3). A row's `insertId` is its outbox id (AUTOINCREMENT: never reused). The worker's `GIT_SHA` env overrides `git rev-parse`.
- Tests that assert routing pin the job (one worker, one job); fixture `/slow?key=` is slow only on its first hit.

## Diary

### 2026-12-13
- Design discussion with Arthur → `blueprint.md`. Decisions: own machines only (caller JS trusted), hub + worker
  in TS in one repo, hub local on fedora, 24 h per-entry cache, BigQuery logger instead of a dashboard, bulk +
  capped priority lanes, exam/labels kept (job requirements derived from the spec), scheduling stays with
  callers, volume not a design constraint.
- Nothing built. Next: slice 0 (scaffold from `../temp/nice-ui`).
- Agent fleet set up: `dev` / `qa` subagents (Sonnet 5.5 high, worktrees), hooks in `.claude/settings.json`
  (guard = file ownership, SubagentStop = a dev can't finish while the gate is red or work is uncommitted), board with
  slice specs 00–10 and passage criteria G1–G6. Hooks in agent frontmatter didn't fire in tests, so they live in
  settings and filter on `agent_type`. Next: Arthur starts the lead (`board/README.md` → Lead playbook).
- Slice 00 merged (QA r1 pass): Nest 12 hub, SQLite clients, key CLI, health/whoami, Swagger, test harness. 21 tests incl. test/qa/00.
- Slice 01 merged (QA r1 pass): job contract, hub job + worker routes, leases, http engine, worker loop. Lead fixed spec gap (worker stub test) and caught an AC-01.6 test race in gate. 90 tests on main. 407 → `network` carry-over noted in slice 05 spec.
- Slice 03 merged (QA r1 pass): batches, bulk/priority lanes with caps, long-poll claim, `?wait`, deadlines. 132 tests on main. Slice 02 back to dev: gate red on Chromium leftovers + a hung test file under load.
- Board change c8c7370 (Arthur's planning session): every heavy run through `scripts/run.sh` (lock, cgroup 5 CPU / 8 GB, 600 s, cgroup kill catches detached Chromium), `--test-concurrency=3`, guard refuses bare test runs. Cause: 04:58 overload (dev 02 ran 3 suites at once to "reproduce load", 65 hub/worker procs, ~8 GB). Devs 02 and 04 told to merge main; QA 04 told to use run.sh.
- Slice 03b merged (QA r1 pass): test-only. Deterministic AC-03.3 batch cancel (key per job), AC-01.8 5 MB tests (own hub, long lease, payload built before claim), trickle fails loudly on claim errors, 50k claim benchmark runs alone (test/bench). 131 + 1 bench on main.
- Slice 04 merged (QA r2 pass): cache (24 h per entry, max_age_s), in-flight dedup with joined tickets, retention. Lead fixed a race in QA's AC-04.9 retention test (waited for the first row only). 179 + 1 bench on main, REPEAT=3 green. Found: stale `dist/` keeps renamed tests running.
- Time limits (Arthur, 9b1704e): 60 s per test, test files force-exit, run.sh names leftovers, the guard refuses wait loops without a deadline and unbracketed process-name matches. Lead: stopped QA 02 r2's endless wait loop and QA 02 r3 (stale after new scope); added AC-02.16 to slice 02 (LAUNCH_TIMEOUT_MS 30 s, a dead Chromium fails the launch at once); scale/bench limits 300 s → 27 s / 21 s (3× measured); slice 05 ACs name their deadlines, and the playbook checks that before each later slice starts.
- Slice 02 merged (QA r3, D1 crashpad leftovers ~11 s accepted as a `shortcut:` per Arthur, fix carried to slice 07): browser engine (prb pool, own Xvfb, challenges, worker_error re-queue, LAUNCH_TIMEOUT_MS + dead-Chromium fast fail, spawn-error guard). 234 + 23 Chromium + 1 bench on main, REPEAT=2 green. gate.sh now reinstalls when package-lock.json changes.

### 2026-12-14
- Slice 05 merged (QA r1 pass): exits + public IP, ledger/benches per (IP, site), pacing gap + max_parallel, host rules, fleet, retries, no_capable_worker at submit, 407 → blocked. Test knobs MAX_PARALLEL / BENCH_MS / EXIT_IP_URL. 275 + 23 Chromium + 1 bench on main, REPEAT=2 green. Watch: test/qa/03 lanes AC-03.4 flaked once under QA's load (2048 ms vs 1500).
- Slice 05b merged (QA r1 pass): Chromium launched with `--disable-gpu` (nouveau GPU timeouts from Chromium: 2.29 M kernel lines in 5.5 h → 0; Arthur's own desktop apps still write ~2.6 k per gate), AC-03.4 lanes test deterministic, site-side pacing checks allow 150 ms hand-off jitter (shortcut in dispatcher). Finish hook now keeps full gate output (.claude/state/gate-last-<agent>.log). 275 + 23 + 1 on main, REPEAT=2 green.
- Slice 06 merged (QA r1 pass): hub exam (8 pinned jobs, nonces), labels http/browser/headful from the exam, re-exam triggers, no_capable_worker at submit (only with a worker online), enrollment (ENROLL_TOKEN), EXAM_OFF test knob, hub busy_timeout 5 s. 299 + 26 Chromium + 1 bench on main, REPEAT=2 green.

### 2026-12-15
- Power loss ~00:54 and a 26 min suspend killed agents and a gate mid-run (exam timing tests failed): run.sh now runs under systemd-inhibit. Gate split: each test stage (test:main, test:browser, test:bench) is its own run.sh with 600 s (the full suite passed 550 s).
- Slice 08 merged (QA r1 pass): BigQuery logger: outbox in SQLite (rows in the attempt's / ticket's transaction, insertId = outbox id), flush timer, 3 tables, fleet snapshots, token from SA key or ADC with one refresh on 401, exam rows (lane / client `exam`), docs/bq-queries.sql. LIVE AC-08.11 skipped (runs last). 331 + 27 Chromium + 2 bench on main, REPEAT=2 green.
