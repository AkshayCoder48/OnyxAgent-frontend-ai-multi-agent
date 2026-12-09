#!/usr/bin/env bash
# PERF EXPERIMENT ORCHESTRATOR — runs the controlled conversation-size
# degradation curve on the PRODUCTION build (next start :3100) via
# agent-browser. For each N: seed a fresh conversation through the app's
# real Dexie store, reload, open it through the real sidebar UI, wait for
# the progressive mount to admit every row, then run the in-page
# measurement battery. Results → /tmp/perf/baseline-N.json (or $TAG).
set -u
cd "$(dirname "$0")/../.."

PORT="${PORT:-3100}"
BASE_URL="http://localhost:${PORT}"
SIZES="${SIZES:-100 500 1000 2500 5000}"
TAG="${TAG:-baseline}"
OUT_DIR="/tmp/perf"
mkdir -p "$OUT_DIR"

for N in $SIZES; do
  echo "════════ N=$N ($TAG) ════════"
  # 1. Seed.
  sed "s/__N__/${N}/" scripts/perf/seed-inject.js > /tmp/perf-seed.js
  agent-browser open "$BASE_URL/chat" >/dev/null 2>&1
  sleep 2
  SEED=$(agent-browser eval "$(cat /tmp/perf-seed.js)" 2>/dev/null | tr -d '\n')
  echo "seed: $SEED" | head -c 200; echo
  # 2. Reload so the sidebar re-reads Dexie.
  agent-browser reload >/dev/null 2>&1
  sleep 3
  # 3. Open the seeded conversation (newest in the list) via the real UI.
  #    OPEN BLOCKING TIME: the eval right after the click queues behind the
  #    hydration long-task on the page's main thread — the round-trip date
  #    delta ≈ how long the open makes the app UNRESPONSIVE for.
  T0=$(date +%s%3N)
  agent-browser find text "Perf Test N=${N}" click >/dev/null 2>&1
  agent-browser eval '1' >/dev/null 2>&1
  T1=$(date +%s%3N)
  OPEN_BLOCK_MS=$((T1 - T0))
  echo "open-block: ${OPEN_BLOCK_MS}ms"
  # 4. Wait until every row is mounted (progressive mount) — poll.
  for i in $(seq 1 40); do
    ROWS=$(agent-browser eval 'document.querySelectorAll("[id^=msg-]").length' 2>/dev/null | tr -dc '0-9')
    [ "${ROWS:-0}" -ge "$N" ] 2>/dev/null && break
    sleep 2
  done
  echo "mounted rows: ${ROWS:-?}/${N} after ${i} polls"
  sleep 2
  # 5. Measure.
  agent-browser eval "$(cat scripts/perf/measure-inject.js)" 2>/dev/null > "$OUT_DIR/${TAG}-${N}.json"
  python3 scripts/perf/summarize.py "$OUT_DIR/${TAG}-${N}.json" "$N"
done
echo "ALL DONE — results in $OUT_DIR/${TAG}-*.json"
