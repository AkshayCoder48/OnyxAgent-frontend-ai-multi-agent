#!/usr/bin/env python3
"""Task 64 (true lineage) part 2 — session fixes:
 (a) BOOT_POLL_CMD DRIVER_DEAD branch + loop fast-fail;
 (b) redeploy cleanup also clears boot-install.log."""
import pathlib

P = pathlib.Path("src/lib/e2b/browser-session.ts")
s = P.read_text()

def repl(old, new, label):
    global s
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    s = s.replace(old, new)
    print(f"  {label}: applied")

# (a) poll command gains DRIVER_DEAD
repl(
    '''  `elif test -f ${READY_PATH} && pgrep -f "[d]river.py" >/dev/null 2>&1; then echo "READY"`,
  `else tail -n 1 ${BOOT_LOG_PATH} 2>/dev/null; true; fi`,
].join("; ");''',
    '''  `elif test -f ${READY_PATH} && pgrep -f "[d]river.py" >/dev/null 2>&1; then echo "READY"`,
  // DRIVER_DEAD (Task 64): the driver wrote .ready then DIED (a crash
  // after a failed preboot — e.g. the geoip2 ImportError). Without this
  // branch the poll narrated the last boot.log line for the FULL window
  // (the 2-minute browser_startup_failed spin) before timing out with the
  // same text. One sighting → fail fast with the tail.
  `elif test -f ${READY_PATH}; then echo "DRIVER_DEAD"; tail -n 5 ${BOOT_LOG_PATH} 2>/dev/null; true`,
  `else tail -n 1 ${BOOT_LOG_PATH} 2>/dev/null; true; fi`,
].join("; ");''',
    "poll DRIVER_DEAD branch",
)

# (b) loop handler — insert after the BOOT_FAILED return (find its exact
# shape on this lineage)
import re
m = re.search(r"(          if \(out\.startsWith\(\"BOOT_FAILED\"\) \{.*?\n          \}\n)", s, re.S)
assert m, "BOOT_FAILED handler not found"
handler = m.group(1)
new_handler = handler + '''          // DRIVER_DEAD (Task 64): .ready was written but the driver
          // process is gone — a post-ready crash. Waiting the rest of the
          // window cannot help (nothing is running); fail now with the
          // boot.log tail so the user sees the real cause immediately.
          if (hasStandaloneLine(out, "DRIVER_DEAD")) {
            const detail = out.split("\\n").slice(1).join("\\n").trim();
            return {
              ok: false,
              error: `The sandbox browser driver started but then exited: ${detail.slice(-400) || "no boot log was captured. The sandbox may have rebooted mid-boot — retry the action; if it persists, restart the sandbox session."}`,
            };
          }
'''
s = s.replace(handler, new_handler)
print("  loop DRIVER_DEAD fast-fail: applied")

# (c) redeploy cleanup clears the stale install log
repl(
    '''            `rm -f ${READY_PATH} ${BOOT_FAIL_PATH} ${BOOT_LOG_PATH}`,''',
    '''            `rm -f ${READY_PATH} ${BOOT_FAIL_PATH} ${BOOT_LOG_PATH} ${INSTALL_LOG_PATH}`,''',
    "redeploy clears install log",
)

P.write_text(s)
print("session edits applied")
