#!/usr/bin/env python3
"""Task 63 part 2 (idempotent rewrite) — sweep remaining lightpanda/patchright
references in browser-driver.ts. Every edit is guarded: skip if the NEW text
is already present. Run 1 aborted before write (saved nothing); run 2 saved
edits 4-5 (live_cast_loop, big explainer). Still pending: 1, 2, 3, 6."""
import pathlib

P = pathlib.Path("src/lib/e2b/browser-driver.ts")
s = P.read_text()
applied = []

def repl(old, new, label):
    global s
    if new in s and old not in s:
        applied.append(label + " (already)")
        return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    s = s.replace(old, new)
    applied.append(label)

# 1. boot.sh header comment — ladder → single engine
repl(
    """  # working on 0.6.5). Ladder: lightpanda → cloak 0.6.5 (keyless) →
  # patchright → stock chromium. ALL rungs keyless, no key env anywhere.
  # Lightpanda (the ladder's primary rung) is a self-contained static
  # binary the DRIVER installs on first use — nothing to pip here.
  #""",
    """  # working on 0.6.5). SINGLE ENGINE (Task 63, user directive 2026-11-29):
  # cloakbrowser 0.6.5 only — keyless by default (free stealth Chromium
  # v146), latest Pro binary when CLOAKBROWSER_LICENSE_KEY is set. The
  # lightpanda rung (its curl|bash installer, timeout=300s, was the 4-5
  # minute browser-tool latency) and the patchright / stock-chromium
  # fallbacks are REMOVED.
  #""",
    "1 boot.sh header comment",
)

# 2. boot.sh pinned-trio comment
repl(
    """    # PINNED TRIO + the playwright CEILING (browser_startup_failed lineage):
    # cloakbrowser 0.6.5 imports playwright._impl._js_handle — an internal
    # module playwright REMOVED in 1.65 — so the ceiling is <1.65 (verified
    # live: 0.6.5 imports on playwright 1.64.1 and fails on 1.65.2).
    # patchright 1.64.4 rides the same <1.66-compatible wheel. The EXPLICIT
    # range pins the trio AND self-heals drift — a sandbox that later
    # carries an out-of-range playwright gets corrected by this very
    # install line (pip downgrades playwright back under the ceiling).
    # Runtime ladder in driver.py: lightpanda → cloak (keyless 0.6.5) →
    # patchright → stock playwright chromium.""",
    """    # PINNED PAIR + the playwright CEILING (browser_startup_failed lineage):
    # cloakbrowser 0.6.5 imports playwright._impl._js_handle — an internal
    # module playwright REMOVED in 1.65 — so the ceiling is <1.65 (verified
    # live: 0.6.5 imports on playwright 1.64.1 and fails on 1.65.2).
    # The EXPLICIT range pins the pair AND self-heals drift — a sandbox
    # that later carries an out-of-range playwright gets corrected by this
    # very install line (pip downgrades playwright back under the ceiling).
    # Single engine in driver.py (Task 63): cloakbrowser 0.6.5 only.""",
    "2 boot.sh pinned-trio comment",
)

# 3. driver.py shebang comment
repl(
    """# OnyxAgent browser driver — keyless ladder (Lightpanda → patchright →
# profile, Playwright-driven, file-protocol command loop with a per-action
# WATCHDOG that guarantees every command eventually resolves.""",
    """# OnyxAgent browser driver — SINGLE ENGINE (cloakbrowser 0.6.5, Task 63):
# stealth Chromium with persistent profile, Playwright-driven,
# file-protocol command loop with a per-action WATCHDOG that guarantees
# every command eventually resolves.""",
    "3 driver.py shebang comment",
)

# 4. live_cast_loop lightpanda skip (anchor: the unique docstring tail line —
#    the "frames → live.jpg" text sits MID-LINE after "active tab, ", so a
#    line-start anchor there never matches)
repl(
    """    here never affects the command loop.
    LIGHTPANDA (2026-11-28): the default engine does not render — there are
    NO frames to cast, and it owns ws://127.0.0.1:9222 (which the Chromium
    rungs use for their own remote debugging). The loop therefore only
    casts on the VISUAL rungs; on lightpanda it publishes the state JSON
    only (the live panel shows engine badge + URL + actions, no JPEG).\"\"\"
    while True:
        if runtime == "lightpanda":
            _safe_sleep(2.0)
            continue
        pwp = None""",
    """    here never affects the command loop. (Task 63: cloakbrowser renders
    pixels, so the cast always has frames — the lightpanda no-render skip
    is gone with the rung.)\"\"\"
    while True:
        pwp = None""",
    "4 live_cast_loop skip",
)

# 5. big LIGHTPANDA explainer block — cut between the header marker and the
#    RUNG_NAMES comment (anchors verified present & 1168 chars apart).
i = s.find("# ── LIGHTPANDA (user directive 2026-11-28: the PRIMARY browser rung) ───────")
j = s.find("# Rung display name per runtime value", i if i != -1 else 0)
print(f"  [edit5] i={i} j={j} gap={j - i if (i != -1 and j != -1) else 'N/A'}")
if i != -1 and j != -1 and j > i:
    s = s[:i] + s[j:]
    applied.append("5 explainer block")
else:
    applied.append("5 explainer block (already or anchors moved)")

# 6. cmd-loop gate comment — anchor-based (the "confusing" line starts with
#    "a confusing", not "# confusing")
i = s.find("LIGHTPANDA CAPABILITY GATE (2026-11-28): visual actions on")
if i != -1:
    j = s.find("a confusing deep rendering failure. The driver stays up.", i)
    assert j != -1, "edit6 anchor 'a confusing deep rendering failure' not found"
    j_end = j + len("a confusing deep rendering failure. The driver stays up.")
    new_comment = (
        "# CAPABILITY GATE (Task 63): a pass-through now that the single\n"
        "                # cloakbrowser engine renders pixels (the lightpanda\n"
        "                # no-rendering gate retired with the rung). Kept so future\n"
        "                # engines can gate actions here without touching the loop."
    )
    s = s[:i] + new_comment + s[j_end:]
    applied.append("6 cmd-loop gate comment")
else:
    applied.append("6 cmd-loop gate comment (already)")

P.write_text(s)
for a in applied:
    print(" ", a)
print("done — remaining lightpanda/patchright refs:")
import re
for m in re.finditer(r".*(lightpanda|patchright).*", s, re.I):
    line = m.group(0).strip()
    if not re.search(r"task 63|removed|retired|gone with|directive", line, re.I):
        print("   ?", line[:120])
