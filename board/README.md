# Board

How the agent fleet builds ScraperHub v1. The lead follows all of it; the dev and QA agent files point to
their parts.

## 📌 Notices (everyone: read first)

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
  killall. The repo has no remote.
- Board files live in the main checkout, `/home/av/Documents/code/scraperhub_v_1/board/`, whichever worktree an
  agent runs in.
- `.claude/hooks/test.sh` checks both hooks.
- `scripts/gate.sh` runs one at a time (lock) and kills a test run after 600 s.

## Statuses

`todo` → `dev rK` → `qa rK` → `merged`; a FAIL sends it back to `dev rK+1`. `blocked`, `gave-up` or a third FAIL →
the lead asks Arthur.

## Lead playbook

Start (Arthur): `tmux new -s shub -c ~/Documents/code/scraperhub_v_1`, then `claude` on Opus 5.5 at medium effort
in auto mode, then "run the board". The first launch in this folder shows the trust dialog: accept it,
or the project's allow-list in `.claude/settings.json` is ignored and every npm/git call prompts. For long unattended runs start it as
`systemd-inhibit --what=idle:sleep:handle-lid-switch claude` so the laptop doesn't sleep.

1. Read `STATUS.md`. Start the next slice(s) whose dependencies are merged. At most 2 devs and 1 QA at once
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
- A test file exits by itself after its last test: kill and await every process a test starts (hub, worker, browser,
  fixture server) in `t.after()`, also when the test fails. The gate kills a run after 600 s and counts it red.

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
