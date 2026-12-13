#!/usr/bin/env bash
# Heavy work the fleet way (board/README.md, Machine resources): a test run or test file, a hub or worker, a browser.
# One at a time on this machine (lock), in its own cgroup capped at 5 CPUs and 8 GB of RAM without swap, killed after
# RUN_TIMEOUT_S (default 600). Afterwards everything it started is killed, detached Chromium too, and it prints its peak memory.
# Usage: bash scripts/run.sh <command...>   e.g. bash scripts/run.sh node --test dist/test/cache.test.js
set -u
[ $# -gt 0 ] || { echo "usage: bash scripts/run.sh <command...>"; exit 2; }
if [ -z "${FLEET_LOCK_HELD:-}" ]; then  # gate.sh sets it: it holds the lock for its whole build and test runs
  exec 9>/tmp/scraperhub-gate.lock
  flock -n 9 || { echo "run: another heavy run is going, waiting for it"; flock -w 900 9 || { echo "run: the lock was held for 15 min; try again"; exit 1; }; }
fi
S=${RUN_TIMEOUT_S:-600}
U=fleet-run-$$-$RANDOM.scope
trap 'systemctl --user kill -s KILL "$U" 2>/dev/null; systemctl --user reset-failed "$U" 2>/dev/null' EXIT
trap 'exit 143' TERM INT HUP
# the inner bash reads the peak while the cgroup still exists
systemd-run --user --scope --quiet --unit="$U" -p CPUQuota=500% -p CPUWeight=20 -p MemoryMax=8G -p MemorySwapMax=0 \
  -p RuntimeMaxSec=$((S + 30)) timeout -k 10 "$S" bash -c '"$@"; R=$?
  read -r P < "/sys/fs/cgroup$(cut -d: -f3- /proc/self/cgroup)/memory.peak" && echo "run: peak memory $((P >> 20)) MB of 8192"
  exit $R' run "$@" 9>&- &
wait $! && RC=0 || RC=$?
WHY=$(systemctl --user show -p Result --value "$U" 2>/dev/null)
if [ "$WHY" = oom-kill ]; then
  echo "run: killed: it went over 8 GB of RAM. Something leaks or starts too much (too many hubs, browsers or parallel test files): find it, don't raise the cap (board/README.md, Machine resources)"
elif [ "$RC" = 124 ] || [ "$RC" = 137 ]; then
  echo "run: killed: it passed $S s. A test hangs, or a test file doesn't exit after its last test: find it, don't raise the limit (board/README.md, Machine resources)"
fi
exit $RC
