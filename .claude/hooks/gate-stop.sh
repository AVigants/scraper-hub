#!/usr/bin/env bash
# SubagentStop gate for the dev agent (board/README.md). A dev can't finish while scripts/gate.sh is red
# or its work is uncommitted: each refusal sends the reason back (the Ralph loop). After GATE_MAX_TRIES
# refusals it may stop and the lead decides. A final message starting with "BLOCKED:" always lets it stop.
INPUT=$(cat)
field() { jq -r ".$1 // empty" <<<"$INPUT"; }

[ "$(field agent_type)" = dev ] || exit 0
[[ "$(field last_assistant_message)" == BLOCKED:* ]] && exit 0
DIR=$(field cwd)
cd "${DIR:-.}" || exit 0

STATE="${CLAUDE_PROJECT_DIR:-$PWD}/.claude/state"
mkdir -p "$STATE"
ID=$(field agent_id)
COUNT="$STATE/gate-tries-${ID:-unknown}"
TRIES=$(( $(cat "$COUNT" 2>/dev/null || echo 0) + 1 ))
MAX=${GATE_MAX_TRIES:-8}

if OUT=$(bash "${CLAUDE_PROJECT_DIR:-$PWD}/scripts/gate.sh" . 2>&1); then
  DIRTY=$(git status --porcelain)
  [ -z "$DIRTY" ] && RESULT=green || RESULT=uncommitted
else
  RESULT=red
fi
echo "$(date -Is) agent=$ID branch=$(git branch --show-current) try=$TRIES result=$RESULT dir=$PWD" >> "$STATE/gate.log"
printf "%s\n" "$OUT" > "$STATE/gate-last-${ID:-unknown}.log"  # the full gate output, for the lead

if [ "$RESULT" = green ]; then rm -f "$COUNT"; exit 0; fi
echo "$TRIES" > "$COUNT"
if [ "$TRIES" -ge "$MAX" ]; then rm -f "$COUNT"; exit 0; fi  # give up: the lead decides; a resumed dev starts a fresh count

if [ "$RESULT" = uncommitted ]; then
  { echo "Gate is green but your work isn't committed (refusal $TRIES of $MAX). Commit on your slice branch (or discard stray files), then finish:"; echo "$DIRTY"; } >&2
else
  { echo "Gate is red (refusal $TRIES of $MAX): fix it before finishing. If only Arthur or the lead can unblock you, finish with a message starting with 'BLOCKED:'. Last 60 lines of scripts/gate.sh:"; tail -n 60 <<<"$OUT"; } >&2
fi
exit 2
