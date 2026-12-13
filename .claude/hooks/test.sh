#!/usr/bin/env bash
# Checks guard.mjs and gate-stop.sh with synthetic hook input. Usage: bash .claude/hooks/test.sh
HOOKS=$(cd "$(dirname "$0")" && pwd)
FAILS=0
expect() { # expect <exit code> <label> <command...>
  local want=$1 label=$2; shift 2
  "$@" >/dev/null 2>&1; local got=$?
  if [ "$got" = "$want" ]; then echo "ok   $label"; else echo "FAIL $label (exit $got, want $want)"; FAILS=$((FAILS + 1)); fi
}
guardbg() { # guardbg <agent_type> <command>: a Bash call with run_in_background
  jq -nc --arg a "$1" --arg v "$2" '{agent_type: $a, tool_name: "Bash", cwd: "/", tool_input: {command: $v, run_in_background: true}}' | node "$HOOKS/guard.mjs"
}
guard() { # guard <agent_type> <tool> <path or command> [cwd]
  local key=file_path; [ "$2" = Bash ] && key=command
  jq -nc --arg a "$1" --arg t "$2" --arg k "$key" --arg v "$3" --arg c "${4:-/}" '{agent_type: $a, tool_name: $t, cwd: $c, tool_input: {($k): $v}}' | node "$HOOKS/guard.mjs"
}

R=/home/av/Documents/code/scraperhub_v_1
W=$R/.claude/worktrees/agent-1
expect 0 "dev writes src in its worktree"          guard dev Write "$W/src/hub/app.ts"
expect 0 "dev writes its report"                   guard dev Write "$R/board/reports/00-r1.md"
expect 2 "dev writes a slice spec"                 guard dev Write "$R/board/slices/01-tracer-bullet.md"
expect 2 "dev writes STATUS"                       guard dev Edit "$R/board/STATUS.md"
expect 0 "dev updates a test/qa regression test"   guard dev Edit "$W/test/qa/03/lanes.test.mjs"
expect 2 "dev writes board/qa via a relative path" guard dev Write "board/qa/x.md" "$W"
expect 2 "dev escapes into board/slices with .."   guard dev Write "$W/src/../../../../board/slices/01.md"
expect 2 "dev writes a QA verdict"                 guard dev Write "$R/board/qa/00-r1.md"
expect 2 "dev edits the gate"                      guard dev Edit "$W/scripts/gate.sh"
expect 2 "dev edits run.sh"                      guard dev Edit "$W/scripts/run.sh"
expect 2 "dev edits a hook"                        guard dev Edit "$W/.claude/hooks/gate-stop.sh"
expect 2 "dev edits settings"                      guard dev Edit "$R/.claude/settings.json"
expect 0 "dev runs bash"                           guard dev Bash "git status && npm run build"
expect 2 "dev runs npm test bare"                  guard dev Bash "npm test"
expect 2 "dev runs a test file bare"               guard dev Bash "cd $W && timeout 115 node --test --test-name-pattern=x dist/test/a.test.js 2>&1 | grep ok"
expect 2 "dev runs a test file without --test"     guard dev Bash "node dist/test/a.test.js"
expect 2 "lead runs node --test bare"              guard "" Bash "node --test dist/test/a.test.js"
expect 2 "qa starts a worker by hand"              guard qa Bash "PORT=0 node dist/src/worker/main.js &"
expect 0 "dev runs a test file via run.sh"         guard dev Bash "cd $W && bash $R/scripts/run.sh node --test dist/test/a.test.js"
expect 0 "dev runs npm test via run.sh"            guard dev Bash "bash scripts/run.sh npm test"
expect 0 "dev greps for node --test"               guard dev Bash "grep -n 'node --test' package.json"
expect 0 "dev lists node_modules test files"       guard dev Bash "ls node_modules/x/a.test.js"
expect 0 "qa writes its verdict"                   guard qa Write "$R/board/qa/00-r1.md"
expect 0 "qa writes its tests"                     guard qa Write "$R/board/qa/tests/00/health.test.mjs"
expect 0 "qa writes a temp file"                   guard qa Write "/tmp/x/fixture.html"
expect 0 "qa writes board/qa via a relative path"  guard qa Write "board/qa/00-r1.md" "$R"
expect 2 "qa escapes board/qa with .."            guard qa Write "$R/board/qa/../../src/x.ts"
expect 2 "qa escapes /tmp with .."                guard qa Write "/tmp/../etc/x"
expect 2 "qa writes src"                           guard qa Edit "$W/src/hub/app.ts"
expect 2 "qa writes test/"                         guard qa Write "$W/test/e2e.test.ts"
expect 0 "qa reads src"                            guard qa Read "$W/src/hub/app.ts"
expect 2 "qa reads a dev report"                   guard qa Read "$R/board/reports/00-r1.md"
expect 2 "qa cats a dev report"                    guard qa Bash "cat ../../board/reports/00-r1.md"
expect 0 "qa runs the gate"                        guard qa Bash "REPEAT=2 bash scripts/gate.sh"
expect 2 "background wait loop without a deadline" guardbg qa 'until grep -q GREEN /tmp/x.out; do sleep 10; done; tail /tmp/x.out'
expect 0 "background wait loop under timeout"      guardbg qa "timeout 300 bash -c 'until grep -q GREEN /tmp/x.out; do sleep 5; done'"
expect 0 "foreground wait loop (tool timeout)"     guard qa Bash 'until grep -q GREEN /tmp/x.out; do sleep 5; done'
expect 2 "pgrep -f matches its own shell"          guard qa Bash 'until grep -q x /tmp/a && ! pgrep -f "scripts/gate.sh"; do sleep 1; done'
expect 2 "pgrep -af too"                           guard "" Bash 'pgrep -af chromium | wc -l'
expect 0 "pgrep -f with the bracket trick"         guard qa Bash "pgrep -f '[s]cripts/gate.sh'"
expect 0 "pgrep by exact name"                     guard dev Bash "pgrep -x chromium"
expect 0 "lead writes STATUS"                      guard "" Write "$R/board/STATUS.md"
expect 0 "other agents pass"                       guard Explore Read "$R/board/reports/00-r1.md"

# gate-stop.sh against a scratch git repo whose gate result is set by a file
T=$(mktemp -d)
git -C "$T" init -q -b main && mkdir -p "$T/scripts"
printf '#!/usr/bin/env bash\ncd "${1:-.}"; exit "$(cat rc)"\n' > "$T/scripts/gate.sh"
echo 1 > "$T/rc"; printf 'rc\n.claude/\n' > "$T/.gitignore"
git -C "$T" add -A && git -C "$T" -c user.name=t -c user.email=t@t commit -qm init
stop() { # stop <agent_type> <last message>
  jq -nc --arg a "$1" --arg m "$2" --arg c "$T" '{agent_type: $a, agent_id: "a1", cwd: $c, last_assistant_message: $m}' \
    | CLAUDE_PROJECT_DIR="$T" GATE_MAX_TRIES=3 bash "$HOOKS/gate-stop.sh"
}
expect 0 "stop: qa is never gated"                 stop qa "done"
expect 2 "stop: dev with a red gate is refused"    stop dev "done"
expect 0 "stop: BLOCKED: lets a dev stop"          stop dev "BLOCKED: need a key"
expect 2 "stop: refusal 2 of 3"                    stop dev "done"
expect 0 "stop: gives up after GATE_MAX_TRIES"     stop dev "done"
echo 0 > "$T/rc"; touch "$T/stray.ts"
expect 2 "stop: green but uncommitted is refused"  stop dev "done"
rm "$T/stray.ts"
expect 0 "stop: green and committed passes"        stop dev "done"
[ -f "$T/.claude/state/gate-tries-a1" ] && { echo "FAIL counter not reset on green"; FAILS=$((FAILS + 1)); }
grep -q 'result=green' "$T/.claude/state/gate.log" || { echo "FAIL gate.log has no green line"; FAILS=$((FAILS + 1)); }
rm -rf "$T"

[ "$FAILS" = 0 ] && echo "hooks: all ok" || { echo "hooks: $FAILS failed"; exit 1; }
