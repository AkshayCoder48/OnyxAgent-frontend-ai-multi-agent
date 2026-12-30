#!/usr/bin/env python3
"""Summarize a perf-experiment measurement JSON into one line."""
import json
import sys


def load(path: str) -> dict:
    raw = open(path, encoding="utf-8").read().strip()
    # agent-browser eval prints the returned JSON string (quoted+escaped).
    if raw.startswith('"'):
        raw = json.loads(raw)
    return json.loads(raw)


def main() -> None:
    path, n = sys.argv[1], sys.argv[2]
    d = load(path)
    i = d.get("interactions", {})
    s = d.get("static", {})
    lt = d.get("longTasks", {})

    def med(k):
        return (i.get(k) or {}).get("median")

    print(
        f"N={n}: dom={s.get('domNodes')} rows={s.get('messageRows')} "
        f"heap={s.get('heapMB')}->{s.get('heapAfterMB')}MB "
        f"fps={s.get('idleFps')} jank={s.get('idleJankFrames')} | "
        f"sidebarOpen={med('sidebarOpen')} sidebarClose={med('sidebarClose')} "
        f"settingsOpen={med('settingsOpen')} model={med('modelSelector')} "
        f"sortMenu={med('sortMenu')} | "
        f"longTasks={lt.get('count')} ({lt.get('totalMs')}ms, max={lt.get('maxMs')}ms)"
    )


if __name__ == "__main__":
    main()
