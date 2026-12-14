#!/usr/bin/env bash
# The deterministic gate (board/README.md, G1 + G2): build + full test suite. REPEAT=n runs the suite n times.
# One gate or heavy run at a time on this machine; others wait for the lock. Each test run goes through scripts/run.sh:
# capped CPU and RAM, killed after GATE_TIMEOUT_S (default 600), everything it started killed after it. A capped run is red.
# Usage: bash scripts/gate.sh [dir]   (dir defaults to the current one, e.g. a dev worktree)
set -euo pipefail
RUN="$(dirname "$(readlink -f "$0")")/run.sh"
cd "${1:-.}"
[ -f package.json ] || { echo "gate: no package.json yet (slice 00 creates it)"; exit 1; }
exec 9>/tmp/scraperhub-gate.lock
flock -n 9 || { echo "gate: another heavy run is going, waiting for it"; flock -w 900 9 || { echo "gate: the lock was held for 15 min; try again"; exit 1; }; }
# 9>&-: what the gate starts must not inherit the lock, or a leftover process would hold it
[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund 9>&-  # also after a dependency change
rm -rf dist  # a stale dist/ keeps renamed or deleted tests running under the glob
npm run build 9>&-
for ((i = 1; i <= ${REPEAT:-1}; i++)); do
  echo "gate: test run $i/${REPEAT:-1}"
  for STAGE in test:main test:browser test:bench; do  # one run.sh (600 s cap) per stage: the whole suite outgrew one
    FLEET_LOCK_HELD=1 RUN_TIMEOUT_S=${GATE_TIMEOUT_S:-600} bash "$RUN" npm run -s $STAGE 9>&-
  done
done
echo "gate: GREEN"
