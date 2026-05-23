#!/bin/bash
# Live status display for post-loop — refreshes every 2s. Shows:
#   - whether the loop is running
#   - current step (last event from log)
#   - countdown to next post (if in inter-post pause)
# Run in a separate Terminal window: bash loop-status.sh

LOG=/tmp/post-loop.log
trap 'tput cnorm; echo; exit 0' INT TERM
tput civis 2>/dev/null  # hide cursor

while true; do
  clear
  # Process state
  if pgrep -f "node post-loop" >/dev/null; then
    state="🟢 RUNNING"
  else
    state="🔴 STOPPED"
  fi

  # Counts
  posted=$(grep -c "POSTED & VERIFIED" "$LOG" 2>/dev/null || echo 0)
  skipped=$(grep -c "SKIP:" "$LOG" 2>/dev/null || echo 0)
  errors=$(grep -cE "ProtocolError|🛑|consecutive fail" "$LOG" 2>/dev/null || echo 0)

  # Current post + last meaningful event
  current=$(grep -E "Post [0-9]+:" "$LOG" 2>/dev/null | tail -1 | sed 's/.*\[INFO\] //' || echo "—")
  last_event=$(tail -1 "$LOG" 2>/dev/null | sed -E 's/^\[[0-9:]+\] \[[A-Z]+\] //' | head -c 90)

  # Pause countdown — find latest "Pausing Ns before next post" and compute remaining
  pause_line=$(grep -E "Pausing [0-9]+s before" "$LOG" 2>/dev/null | tail -1)
  countdown="—"
  if [ -n "$pause_line" ]; then
    pause_secs=$(echo "$pause_line" | grep -oE "Pausing [0-9]+" | grep -oE "[0-9]+")
    pause_ts=$(echo "$pause_line" | grep -oE "^\[[0-9:]+\]" | tr -d '[]')
    now_secs=$(date +%s)
    pause_epoch=$(date -j -f "%H:%M:%S" "$pause_ts" "+%s" 2>/dev/null)
    if [ -n "$pause_epoch" ] && [ -n "$pause_secs" ]; then
      elapsed=$((now_secs - pause_epoch))
      remaining=$((pause_secs - elapsed))
      if [ "$remaining" -gt 0 ] && [ "$remaining" -lt "$pause_secs" ]; then
        countdown="${remaining}s"
      fi
    fi
  fi

  # Render
  echo "  ╭──────────────────────────────────────────────────────────╮"
  echo "  │  Agent Loop post-loop status                             │"
  echo "  ╰──────────────────────────────────────────────────────────╯"
  echo
  printf "    State:        %s\n" "$state"
  printf "    Posted:       %s     Skipped: %s     Errors: %s\n" "$posted" "$skipped" "$errors"
  printf "    Current:      %s\n" "$current"
  printf "    Last event:   %s\n" "$last_event"
  printf "    Next post in: %s\n" "$countdown"
  echo
  echo "    (Ctrl+C to exit · refreshes every 2s)"

  sleep 2
done
