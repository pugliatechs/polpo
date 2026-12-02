#!/bin/sh
# Polpo desk inbox: a Claude Code Stop hook, run with "asyncRewake": true.
#
# After each turn of a Claude session open in VSCode or a terminal, it waits
# in the background for messages other agents sent this session through
# polpo's gateway (docs/gateway.md, "Messages"). When polpo hands it one, it
# prints polpo's framed text on stderr and exits 2: Claude Code then wakes
# the session, idle or not, and shows the text to the agent.
#
# It never gets in the session's way: anything unexpected (polpo not
# running, the feature off, a session polpo drives itself) ends it with 0.
# The agent token is read from polpo's server.json and sent to curl on
# stdin, never on the command line where other users could see it, and
# only while the polpo process that file names is alive.

input=$(cat)
sid=$(printf '%s' "$input" | grep -o '"session_id"[[:space:]]*:[[:space:]]*"[0-9A-Fa-f-]*"' | head -n 1 | sed 's/.*"\([0-9A-Fa-f-]*\)"$/\1/')
[ -n "$sid" ] || exit 0

info="${POLPO_SERVER_INFO:-$HOME/.config/polpo/server.json}"
[ -r "$info" ] || exit 0
command -v curl >/dev/null 2>&1 || exit 0

# Read polpo's server file again before each request, and send nothing
# unless the polpo process it names is alive: after polpo stops or
# crashes, its port is free for any local program to take, and that one
# must not get the token or put text into the session. kill -0 succeeds
# only on a live process of this same user.
polpo_up() {
  [ -r "$info" ] || return 1
  pid=$(grep -o '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$info" | head -n 1 | grep -o '[0-9]*$')
  port=$(grep -o '"port"[[:space:]]*:[[:space:]]*[0-9]*' "$info" | head -n 1 | grep -o '[0-9]*$')
  token=$(grep -o '"token"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]*"' "$info" | head -n 1 | sed 's/.*"\([A-Za-z0-9_-]*\)"$/\1/')
  [ -n "$pid" ] && [ -n "$port" ] && kill -0 "$pid" 2>/dev/null
}

# The Claude session that started this hook. Should it go away (window
# closed, process killed) while the hook runs on, the hook must not take
# its messages: polpo would count them delivered to a session that never
# saw them. A hook whose parent has gone is handed to another process.
parent=$PPID
session_up() {
  if command -v ps >/dev/null 2>&1; then
    [ "$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')" = "$parent" ]
  else
    kill -0 "$parent" 2>/dev/null
  fi
}

# A one-shot run (claude -p "...") takes a single turn and then waits for
# this hook before it exits: it never takes a message, and must not be held
# up. A print run fed stream-json on stdin (an SDK app) takes more turns.
one_shot() {
  if [ -r "/proc/$parent/cmdline" ]; then
    args=$(tr '\0' '\n' < "/proc/$parent/cmdline")
  else
    args=$(ps -o args= -p "$parent" 2>/dev/null | tr ' ' '\n')
  fi
  printf '%s\n' "$args" | awk '
    $0 == "-p" || $0 == "--print" { print_mode = 1 }
    ($0 == "stream-json" && prev == "--input-format") || $0 == "--input-format=stream-json" { fed = 1 }
    { prev = $0 }
    END { exit !(print_mode && !fed) }'
}
one_shot && exit 0

# Stay under the hook's "timeout" (see polpo hooks).
deadline=$(( $(date +%s) + ${POLPO_INBOX_WAIT_SECONDS:-3500} ))
retry="${POLPO_INBOX_RETRY_SECONDS:-15}"
body=$(mktemp) || exit 0
trap 'rm -f "$body"' EXIT

while [ "$(date +%s)" -lt "$deadline" ]; do
  session_up || exit 0
  if ! polpo_up; then
    sleep "$retry"  # polpo stopped or restarting: wait for it, send nothing
    continue
  fi
  if [ -n "$token" ]; then
    code=$(printf 'header = "Authorization: Bearer %s"\n' "$token" | curl -s -K - -o "$body" -w '%{http_code}' --max-time 70 \
      "http://127.0.0.1:$port/api/messages/inbox/$sid?wait=50")
  else
    code=$(curl -s -o "$body" -w '%{http_code}' --max-time 70 "http://127.0.0.1:$port/api/messages/inbox/$sid?wait=50")
  fi
  case "$code" in
    200) cat "$body" >&2; exit 2 ;;
    204) ;;
    000) sleep "$retry" ;;  # polpo restarting or unreachable: try again
    *) exit 0 ;;      # off, not a desk session, superseded, refused
  esac
done
exit 0
