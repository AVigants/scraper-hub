#!/usr/bin/env bash
# The deterministic gate (board/README.md, G1 + G2): build + full test suite. REPEAT=n runs the suite n times.
# Usage: bash scripts/gate.sh [dir]   (dir defaults to the current one, e.g. a dev worktree)
set -euo pipefail
cd "${1:-.}"
[ -f package.json ] || { echo "gate: no package.json yet (slice 00 creates it)"; exit 1; }
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run build
for ((i = 1; i <= ${REPEAT:-1}; i++)); do
  echo "gate: test run $i/${REPEAT:-1}"
  npm test
done
echo "gate: GREEN"
