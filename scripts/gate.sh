#!/usr/bin/env bash
# The deterministic gate (board/README.md, G1 + G2): build + full test suite. REPEAT=n runs the suite n times.
# One gate runs at a time on this machine; others wait for the lock. A test run is killed after GATE_TIMEOUT_S
# (default 600) and counts as red; whatever a run leaves behind is killed after it.
# Usage: bash scripts/gate.sh [dir]   (dir defaults to the current one, e.g. a dev worktree)
set -euo pipefail
cd "${1:-.}"
[ -f package.json ] || { echo "gate: no package.json yet (slice 00 creates it)"; exit 1; }
exec 9>/tmp/scraperhub-gate.lock
flock -n 9 || { echo "gate: another gate is running, waiting for it"; flock -w 900 9 || { echo "gate: another gate held the lock for 15 min; try again"; exit 1; }; }
# 9>&-: what the gate starts must not inherit the lock, or a leftover process would hold it
[ -d node_modules ] || npm ci --no-audit --no-fund 9>&-
npm run build 9>&-
for ((i = 1; i <= ${REPEAT:-1}; i++)); do
  echo "gate: test run $i/${REPEAT:-1}"
  timeout -k 10 "${GATE_TIMEOUT_S:-600}" npm test 9>&- &
  T=$!
  wait "$T" && RC=0 || RC=$?
  kill -KILL -- "-$T" 2>/dev/null || true  # timeout leads its own process group: kill what the run left behind
  case $RC in
    0) ;;
    124 | 137) echo "gate: test run $i passed ${GATE_TIMEOUT_S:-600} s and was killed: a test hangs, or a test file doesn't exit after its last test (board/README.md, Notices)"; exit "$RC" ;;
    *) exit "$RC" ;;
  esac
done
echo "gate: GREEN"
