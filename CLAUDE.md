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
  pushed (there is no remote).
- Tests: port 0 (never 3060: Arthur's hub may run there), a temp `DATA_DIR`, local fixture sites. Real sites only in
  `LIVE=1` tests, run only on Arthur's go.
- Stop processes by PID (`pkill` and `killall` are denied). Leave no Chromium or Xvfb behind.
- ⛔ No ssh, scp, rsync, tailscale or push: everything stays on this machine.

## Commands

- `bash scripts/gate.sh [dir]` (`npm run gate` once slice 00 lands): build + full suite, `REPEAT=n` runs it n
  times. What the dev stop hook, QA and the lead run.
- `bash .claude/hooks/test.sh`: checks the guard and stop hooks.
- Planned: `npm test`, `npm run hub` (:3060), `npm run worker`, `npm run key -- client <name>`.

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
