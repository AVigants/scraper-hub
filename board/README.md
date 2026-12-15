# Board

How the agent fleet builds ScraperHub v1. The lead follows all of it; the dev and QA agent files point to
their parts.

## 📌 Notices (everyone: read first)

- **2026-12-13 (3): everything has a time limit.** Arthur: hangs were noticed far too late. QA 02 r2 left a background
  loop that can never end (`until … ! pgrep -f "scripts/gate.sh"`: pgrep matched its own shell, and there was no
  deadline). A dead browser launch took 25–41 s to show. A hang inside a test showed only when the 600 s run cap fired.
  Now: 60 s per test by default, test files exit after their last test, background wait loops need `timeout`,
  `pgrep -f` needs a bracketed pattern. Read "Time limits" below.
- **2026-12-13 (2): every heavy run goes through `scripts/run.sh`.** At 04:58 dev 02 ran a REPEAT=3 gate plus two
  more test runs at once, to reproduce a hang "under load", while dev 04's suite ran 7 test files in parallel: 65 hub
  and worker processes, about 8 GB, plus Chromium. Worktrees made before 6139656 ran their old `gate.sh`, with no lock.
  - Read "Machine resources" below. The guard hook now refuses bare `node --test`, `npm test` and hand-started
    hubs and workers, for every role.
  - Slice 02 and 04: `git merge main` before your next gate (brings `scripts/run.sh`, the new `gate.sh` and
    `--test-concurrency=3`). Until then use main's copy: `bash /home/av/Documents/code/scraperhub_v_1/scripts/run.sh <command>`.
  - Chromium is spawned detached (chrome-launcher), so killing a test run's process group missed it. `run.sh` kills
    the run's whole cgroup instead.
- **2026-12-13: the gate runs one at a time and has a time limit.** At 04:36 four test suites ran at once (load 15
  on 8 threads); two were gates in the same dev worktree, each rebuilding `dist/` under the other.
  - `scripts/gate.sh` takes a machine-wide lock. "another gate is running, waiting for it" is normal.
  - A test run is killed after 600 s (`GATE_TIMEOUT_S`) with every process it started, and the gate is red. Hitting
    it means a hang: find it, don't raise the limit.
  - A test file must exit by itself after its last test ("Tests that survive later slices").
  - Lead: don't re-run the gate in a dev's worktree (playbook step 3 changed).
  - Slice 02: in `dist/test/browser-pool.test.js` every test passed, then the file failed at cleanup and never
    exited, leaving 6 hub processes alive. Two slice 02 gate runs hung on it. It must be fixed before 02 can pass.

## Roles

| Role | Who | Model, effort | Writes |
|---|---|---|---|
| Lead | the interactive session Arthur starts in this repo | Opus 5.5, medium | `board/STATUS.md`, `board/slices/`, `CLAUDE.md` diary, merges to `main`, moves QA tests into `test/qa/` |
| Dev | subagent `dev` (`.claude/agents/dev.md`), own worktree | Sonnet 5.5, high | code, tests, docs, `board/reports/NN-rK.md`; `test/qa/` only as its spec's "Changes earlier behaviour" says |
| QA | subagent `qa` (`.claude/agents/qa.md`), own worktree, fresh every round | Sonnet 5.5, high | `board/qa/NN-rK.md`, `board/qa/tests/NN/` |

Enforced by config, not just asked:
- `.claude/hooks/guard.mjs` (PreToolUse): dev can't write `board/qa/`, `board/slices/`, `board/STATUS.md`,
  `board/README.md` or the gate's own files (hooks, agents, settings, `scripts/gate.sh`); QA can write only
  `board/qa/` and temp files, and can't read `board/reports/`. Paths are resolved first, so `..` doesn't get past it.
- `.claude/hooks/gate-stop.sh` (SubagentStop): a dev can't finish while `scripts/gate.sh` is red or its work is
  uncommitted. After 8 refusals it may stop and the lead decides. A final message starting with `BLOCKED:` always
  lets it stop. Every check is logged to `.claude/state/gate.log`.
- `.claude/settings.json` denies ssh, scp, sftp, rsync, sshpass, tailscale, git push, podman/docker push, pkill,
  killall. Only Arthur pushes (github.com/AVigants/scraper-hub).
- Board files live in the main checkout, `/home/av/Documents/code/scraperhub_v_1/board/`, whichever worktree an
  agent runs in.
- `.claude/hooks/test.sh` checks both hooks.
- Time limits: `package.json` and `run.sh` give every `node --test` 60 s per test and make test files exit after their
  last test; `run.sh` names what outlived a run. The guard refuses background wait loops without `timeout` and
  `pgrep -f` without a bracketed pattern.
- `scripts/run.sh` runs heavy work one at a time (lock), capped at 5 CPUs and 8 GB, killed after 600 s, and kills
  its whole cgroup after; `scripts/gate.sh` runs every test run through it. The guard refuses heavy commands that go
  through neither, and devs can't edit either script (Machine resources).

## Machine resources (every agent, lead included)

One laptop: 8 threads, 15 GB. Arthur works on it, and 2 devs and 1 QA share it. Nobody gets to hog it.
- Heavy work = a test run (the suite or one file), a hub or worker started by hand, anything that launches Chromium
  (your own debug scripts too). It runs only through `bash scripts/run.sh <command>` or `scripts/gate.sh`:
  - One heavy run at a time on the machine; the others wait for the lock. "waiting for it" is normal: start yours in
    the background and do light work meanwhile. Never kill another agent's run.
  - Capped at 5 CPUs and 8 GB of RAM, no swap; killed after 600 s (`RUN_TIMEOUT_S`). Afterwards everything it
    started is killed, detached Chromium too. It prints its peak memory: watch yours.
  - Killed by a cap = red, and the cause is in your code or tests: a hang, a leak, too many hubs, browsers or parallel
    test files. Find it; don't raise a cap. Only the lead changes caps, with Arthur.
- Never run two heavy things at once to "reproduce under load". A flake that only shows under load: `REPEAT=n`.
- Hub + worker by hand (QA's black-box checks, debugging): start them and your checks in ONE script under one
  `run.sh` (a second `run.sh` waits for the first), e.g. `bash scripts/run.sh bash -c 'node dist/src/hub/main.js & …; wait'`.
  Stop it by killing that `run.sh` by PID: it takes everything with it.
- `package.json` runs at most 3 test files at once: `node --test --test-concurrency=3 …`.
- Light work runs freely: `npm run build`, git, reading, grep.

## Time limits (everything has one)

A hang must show in seconds, not when a 10-minute cap fires.
- Every test has a limit: 60 s by default (`--test-timeout=60000` in `package.json`; `run.sh` adds it to any
  `node --test`). A test that needs longer sets `{ timeout }` to at most 3× its normal time: a 9 s test doesn't get 300 s.
- A test file exits after its last test even if something leaks (`--test-force-exit`). `run.sh` then kills the leftovers
  and names them ("outlived the run"). A leak is still a defect: fix it.
- Every wait in code and tests has a deadline, and fails at once when what it waits for is already dead:
  - a browser launch takes seconds, not minutes. A Chromium that exits or can't spawn fails the launch immediately, and
    a hung launch fails at its deadline;
  - a child process's exit, an HTTP call, a fixture server's start;
  - a poll for a job's state stops when the worker it depends on has died.
- Agents: every wait loop has a deadline (`timeout 300 bash -c 'until …; do sleep 5; done'`) and waits on a PID or a
  log's end line. Never `pgrep -f <pattern>` without brackets: the Bash tool runs your command text in `bash -c`, so
  the pattern always matches your own shell. Bracket it: `pgrep -f '[s]cripts/gate.sh'`.
- `run.sh`'s 600 s and the lock's 15 min wait are last resorts, not the way a hang gets found.

## Statuses

`todo` → `dev rK` → `qa rK` → `merged`; a FAIL sends it back to `dev rK+1`. `blocked`, `gave-up` or a third FAIL →
the lead asks Arthur.

## Lead playbook

Start (Arthur): `tmux new -s shub -c ~/Documents/code/scraperhub_v_1`, then `claude` on Opus 5.5 at medium effort
in auto mode, then "run the board". The first launch in this folder shows the trust dialog: accept it,
or the project's allow-list in `.claude/settings.json` is ignored and every npm/git call prompts. For long unattended runs start it as
`systemd-inhibit --what=idle:sleep:handle-lid-switch claude` so the laptop doesn't sleep.

1. Read `STATUS.md`. Start the next slice(s) whose dependencies are merged. Before starting one, make sure every AC in its spec that waits on something names its deadline ("Time limits"; Arthur, 2026-12-13). At most 2 devs and 1 QA at once
   (8 cores, 15 GB, each runs Chromium).
2. Dev round 1, in the background:
   `Slice NN round 1. Spec: board/slices/NN-name.md. Branch: slice/NN-name. Report: board/reports/NN-r1.md.`
   STATUS → `dev r1`.
3. When the dev returns: read its report and the last line for its branch in `.claude/state/gate.log`. Its finish
   check already ran the gate on that state: don't run it again in its worktree. Not green, or a message
   starting with `BLOCKED:` → STATUS `blocked` / `gave-up` and tell Arthur. One retry with a fresh dev and a
   narrower brief is allowed first.
4. QA round K, in the background, always a fresh agent:
   `Slice NN round K. Branch slice/NN-name at commit <sha>. Spec: board/slices/NN-name.md. Earlier verdicts: <files or none>. Verdict: board/qa/NN-rK.md. Tests: board/qa/tests/NN/.`
   STATUS → `qa rK`.
5. `VERDICT: FAIL` → SendMessage to the same dev:
   `Round K+1: fix every defect in board/qa/NN-rK.md. Report: board/reports/NN-r(K+1).md.` → step 3.
   After 3 failed rounds, stop the slice and tell Arthur.
6. `VERDICT: PASS` → merge:
   1. SendMessage the dev: rebase on `main`, gate green, reply with the final SHA. Check
      `git range-diff main <qa-sha> <final-sha>`: only rebased commits may appear. A new commit or a rebase with
      conflicts → one more QA round on the new SHA.
   2. On `main`: `git merge --ff-only slice/NN-name`.
   3. Copy `board/qa/tests/NN/` to `test/qa/NN/`; `REPEAT=2 bash scripts/gate.sh` on `main` must be green.
   4. Commit (`slice NN: merged, QA rK pass`), `git tag slice-NN`.
   5. STATUS → `merged`; diary line in `CLAUDE.md`; `git worktree remove` the dev and QA worktrees;
      `git branch -d slice/NN-name`.
   6. Tell Arthur in at most 5 lines: what works now, how QA verified it, limits and risks.
   QA's worktree sandbox may refuse writes to the main checkout: it then leaves `board/qa/NN-rK.md` and
   `board/qa/tests/NN/` in its own worktree. Copy both to the main checkout before removing that worktree.
7. Commit board files (reports, verdicts, STATUS) as they appear, so nothing lives only in the working tree.

Ask Arthur before: touching any other machine; creating the BigQuery dataset or any `LIVE=1` run (slices 07, 08,
10); a contract change the blueprint doesn't cover; a heavy new dependency; deleting data.

## When a slice changes earlier behaviour

Later slices add rules earlier tests didn't know about (dedup, pacing, retries, the exam). Each spec lists the
earlier behaviour it changes on purpose under "Changes earlier behaviour".
- The dev updates the tests that assert the old behaviour (its own and the `test/qa/` regression tests), and only
  those: one commit per file, message `test/qa: <file> — <earlier AC> changed by <AC-NN.k>`.
- QA reviews `git diff main...<sha> -- test/qa`: a change the list doesn't cover, or one that weakens a check instead
  of following the new rule, fails G5.
- A conflict the list doesn't cover → the dev finishes with `BLOCKED:` and names the tests; the lead fixes the spec
  or asks Arthur.

## Tests that survive later slices (dev and QA)

- A unique URL per job (`?n=<i>`), unless the test is about cache or dedup (slice 04 merges identical jobs).
- `retry: { count: 0 }` and `pacing: { gap_ms: [0, 0] }` in job specs, unless the test is about them (slice 05).
- Start timing only after a warm-up job has finished (slice 06 runs an exam before a worker's first job).
- More sites = more loopback addresses (127.0.0.2, 127.0.0.3 …): an IP host is its own site; list them in
  `SSRF_ALLOW_HOSTS`.
- Knobs come from env or the test's own fixtures, never from editing source.
- From slice 05: test hubs that are not about pacing or benches set `MAX_PARALLEL` high and `BENCH_MS` small; test workers
  get `EXIT_IP_URL` (a closed port is fine). A test that needs a worker online waits for it in `GET /v1/fleet` first.
- A wait in a test has a deadline and stops at once when a process it needs has died (Time limits).
- A test file exits by itself after its last test: kill and await every process a test starts (hub, worker, browser,
  fixture server) in `t.after()`, also when the test fails. `run.sh` kills a run after 600 s or over 8 GB; the gate counts it red.

## Passage criteria (QA: all six for a PASS)

- **G1 Build:** `npm ci && npm run build` clean in a fresh worktree; TypeScript strict.
- **G2 Tests:** `REPEAT=n bash scripts/gate.sh` green, n from the slice header; earlier slices' tests and `test/qa/`
  included.
- **G3 Acceptance criteria:** every AC verified by QA black-box against real processes, with evidence (command + key
  output).
- **G4 Traps:** every trap the slice lists has a test; QA breaks at least one fix on purpose and sees its test fail.
- **G5 Scope and hygiene:** nothing beyond the slice (`git diff main...<sha> --stat`); no fixed ports in tests; no
  Chromium/Xvfb left behind; known limits carry `shortcut:` comments; no secrets in the repo; `test/qa/` changed only
  as the spec's "Changes earlier behaviour" says, one `test/qa:` commit per file, no check weakened; the test plumbing
  (`git diff main...<sha> -- package.json tsconfig*.json scripts`) still runs every test, `test/qa/` included.
- **G6 Docs:** `blueprint.md` matches the behaviour (or says why not); `CLAUDE.md` Layout / Commands / Gotchas current.

## Verdict format (`board/qa/NN-rK.md`)

```
VERDICT: PASS | FAIL — <one-line reason>
Slice NN · round K · commit <sha> · QA <model>

## Gates
| Gate | Result | Evidence |
|---|---|---|
| G1 | pass/fail | … |

## Acceptance criteria
| AC | Result | Evidence |
|---|---|---|
| AC-NN.1 | pass/fail | command → key output |

## Defects
### D1 — <title> (breaks AC-NN.x)
Steps: …
Expected: …
Actual: …

## Tests written
board/qa/tests/NN/<file> — what it covers
```

## Dev report format (`board/reports/NN-rK.md`)

```
Slice NN · round K · branch slice/NN-name · commit <sha> · gate green|red

## Built
## AC → test
| AC | Test |
|---|---|
| AC-NN.1 | test/… |
## How to run
## Limits (shortcut: comments) and skipped items
## Surprises / notes for the lead
```
