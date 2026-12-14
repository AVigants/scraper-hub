# Slice 05b — Host stability (GPU off, AC-03.4 deterministic)

Track: worker + tests · Depends on: 05 (merged) · QA gate: `REPEAT=3 bash scripts/gate.sh`

## Goal
Stop the host stalls that fail unrelated tests, and the one timing test that keeps tripping gates. Small: no feature work.

## In scope
- Chromium on this host drives the nouveau GPU through the DRM render node even under the worker's Xvfb: 2.29 million
  `nouveau` kernel lines between 2026-12-13 20:00 and 2026-12-14 01:30 (`timer: stalled`, `g84_bar_flush`), and ~39 s
  stalls that fail tests with no Chromium in them. The GPU flags (`--enable-gpu-rasterization`, `--ignore-gpu-blocklist`)
  come from Fedora's chromium wrapper, not our code. The worker launches Chromium with the GPU off (`--disable-gpu`,
  plus whatever else it takes so Chromium opens no `/dev/dri` node). Headful still works on Xvfb (software rendering).
- `test/qa/03/lanes.test.mjs` AC-03.4 (priority job starts within 1500 ms of submit) failed three times under load
  (1575 ms, 2048 ms). Make it deterministic in the 03b way: same AC, same limit, timing dependency removed (e.g. the
  clock starts when the priority job is queued and a slot is free, not before a 1000 ms bulk job's slot frees up).

- Added by the lead after the first finish check: AC-05.3 / AC-05.4 (`test/exits.test.ts` and
  `test/qa/05/pacing.test.mjs`, plus any other test that measures pacing gaps at the fixture site) failed with starts
  884 / 939 ms apart on a 1000 ms gap. Cause: pacing is enforced at dispatch, the site sees the request after the
  worker's hand-off. Allow 150 ms below the gap for site-side measurements (see the slice 05 spec note), one commit per
  `test/qa/` file, and add the `shortcut:` comment in the dispatcher.

## Changes earlier behaviour
- Launch args gain `--disable-gpu`. AC-02.13's launch-arg checks gain it; nothing else in AC-02.x changes.
- `test/qa/03/lanes.test.mjs`: one commit, `test/qa: test/qa/03/lanes.test.mjs — AC-03.4 made deterministic (<cause>)`.

## Acceptance criteria
- **AC-05b.1** During a full gate run, `journalctl -k` shows no new `nouveau` lines (count before and after the run;
  0 new, or name what still writes them). No Chromium process holds `/dev/dri/*` open (`ls -l /proc/<pid>/fd`).
- **AC-05b.2** A test asserts the worker's launch args contain `--disable-gpu`; it fails with the flag removed.
- **AC-05b.3** AC-03.4: forced-failure proof as in 03b (old fails, new passes, same limit).
- **AC-05b.4** `REPEAT=3 bash scripts/gate.sh` green; report each run's wall time against the last gates on main
  (about 20 min for 2 runs).

## Out of scope
Slices 06 and 08 (paused branches rebase on this after it merges).
