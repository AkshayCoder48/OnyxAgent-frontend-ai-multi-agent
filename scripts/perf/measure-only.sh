#!/usr/bin/env bash
# PERF EXPERIMENT — measure an ALREADY-SEEDED conversation.
# Usage: CONV_ID=<id> N=<count> TAG=<tag> scripts/perf/measure-only.sh
# Flow: open the conversation via the app's real ?id= URL path, poll until
# the progressive mount has admitted every row, run the interaction
# battery, save JSON to /tmp/perf/<tag>-<N>.json. Also captures the churn
# window (long tasks right after open) before settling.
set -u
cd "$(dirname "$0")/../.."

PORT="${PORT:-3100}"
N="${N:?set N}"
CONV_ID="${CONV_ID:?set CONV_ID}"
TAG="${TAG:-baseline}"
OUT_DIR="/tmp/perf"
mkdir -p "$OUT_DIR"

echo "── measure N=$N ($TAG) conv=$CONV_ID"
agent-browser open "http://localhost:${PORT}/chat" >/dev/null 2>&1
sleep 3
agent-browser wait --text "Perf $(printf %05d ${N})" >/dev/null 2>&1 || true
agent-browser find text "Perf $(printf %05d ${N})" click >/dev/null 2>&1
sleep 2

# CHURN: sample the 10s window right after open.
agent-browser eval "$(cat /tmp/churn-sampler.js)" > "$OUT_DIR/${TAG}-churn-${N}.json" 2>/dev/null
head -c 200 "$OUT_DIR/${TAG}-churn-${N}.json"; echo

# Wait for FULL mount (however long it takes).
ROWS=0
for i in $(seq 1 150); do
  ROWS=$(agent-browser eval 'document.querySelectorAll("[id^=msg-]").length' 2>/dev/null | tr -dc '0-9')
  [ "${ROWS:-0}" -ge "$N" ] 2>/dev/null && break
  sleep 2
done
echo "mounted rows: ${ROWS:-?}/${N} after ${i} polls"
sleep 2

# Interaction battery.
agent-browser eval "$(cat scripts/perf/measure-inject.js)" > "$OUT_DIR/${TAG}-${N}.json" 2>/dev/null
if [ -s "$OUT_DIR/${TAG}-${N}.json" ]; then
  python3 scripts/perf/summarize.py "$OUT_DIR/${TAG}-${N}.json" "$N"
else
  echo "MEASURE FAILED (empty output)"
fi
