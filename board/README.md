# Board

How the agent fleet builds ScraperHub v1. The lead follows all of it; the dev and QA agent files point to
their parts.

## Roles

| Role | Who | Model, effort | Writes |
|---|---|---|---|
| Lead | the interactive session Arthur starts in this repo | Opus 5.5, medium | `board/STATUS.md`, `board/slices/`, `CLAUDE.md` diary, merges to `main`, moves QA tests into `test/qa/` |
| Dev | subagent `dev` (`.claude/agents/dev.md`), own worktree | Sonnet 5.5, high | code, tests (not `test/qa/`), docs, `board/reports/NN-rK.md` |
| QA | subagent `qa` (`.claude/agents/qa.md`), own worktree, fresh every round | Sonnet 5.5, high | `board/qa/NN-rK.md`, `board/qa/tests/NN/` |

Enforced by config, not just asked:
- `.claude/hooks/guard.mjs` (PreToolUse): dev can't write `test/qa/`, `board/qa/`, `board/slices/` or
  `board/STATUS.md`; QA can write only `board/qa/` and temp files, and can't read `board/reports/`.
- `.claude/hooks/gate-stop.sh` (SubagentStop): a dev can't finish while `scripts/gate.sh` is red or its work is
  uncommitted. After 8 refusals it may stop and the lead decides. A final message starting with `BLOCKED:` always
  lets it stop. Every check is logged to `.claude/state/gate.log`.
- `.claude/settings.json` denies ssh, scp, sftp, rsync, sshpass, tailscale, git push, podman/docker push, pkill,
  killall. The repo has no remote.
- Board files live in the main checkout, `/home/av/Documents/code/scraperhub_v_1/board/`, whichever worktree an
  agent runs in.
- `.claude/hooks/test.sh` checks both hooks.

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
3. When the dev returns: read its report and run `bash scripts/gate.sh <its worktree>` yourself. Red, or a message
   starting with `BLOCKED:` → STATUS `blocked` / `gave-up` and tell Arthur. One retry with a fresh dev and a
   narrower brief is allowed first.
4. QA round K, in the background, always a fresh agent:
   `Slice NN round K. Branch slice/NN-name at commit <sha>. Spec: board/slices/NN-name.md. Earlier verdicts: <files or none>. Verdict: board/qa/NN-rK.md. Tests: board/qa/tests/NN/.`
   STATUS → `qa rK`.
5. `VERDICT: FAIL` → SendMessage to the same dev:
   `Round K+1: fix every defect in board/qa/NN-rK.md. Report: board/reports/NN-r(K+1).md.` → step 3.
   After 3 failed rounds, stop the slice and tell Arthur.
6. `VERDICT: PASS` → merge:
   1. SendMessage the dev: rebase on `main`, gate green, reply with the final SHA. A rebase with conflicts → one more
      QA round on the new SHA.
   2. On `main`: `git merge --ff-only slice/NN-name`.
   3. Copy `board/qa/tests/NN/` to `test/qa/NN/`; `REPEAT=2 bash scripts/gate.sh` on `main` must be green.
   4. Commit (`slice NN: merged, QA rK pass`), `git tag slice-NN`.
   5. STATUS → `merged`; diary line in `CLAUDE.md`; `git worktree remove` the dev and QA worktrees;
      `git branch -d slice/NN-name`.
   6. Tell Arthur in at most 5 lines: what works now, how QA verified it, limits and risks.
7. Commit board files (reports, verdicts, STATUS) as they appear, so nothing lives only in the working tree.

Ask Arthur before: touching any other machine; creating the BigQuery dataset or any `LIVE=1` run (slices 07, 08,
10); a contract change the blueprint doesn't cover; a heavy new dependency; deleting data.

## Passage criteria (QA: all six for a PASS)

- **G1 Build:** `npm ci && npm run build` clean in a fresh worktree; TypeScript strict.
- **G2 Tests:** `REPEAT=n bash scripts/gate.sh` green, n from the slice header; earlier slices' tests and `test/qa/`
  included.
- **G3 Acceptance criteria:** every AC verified by QA black-box against real processes, with evidence (command + key
  output).
- **G4 Traps:** every trap the slice lists has a test; QA breaks at least one fix on purpose and sees its test fail.
- **G5 Scope and hygiene:** nothing beyond the slice (`git diff main...<sha> --stat`); no fixed ports in tests; no
  Chromium/Xvfb left behind; known limits carry `shortcut:` comments; no secrets in the repo.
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
