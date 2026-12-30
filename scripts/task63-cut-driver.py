#!/usr/bin/env python3
"""Task 63 — cut the browser driver to cloak-ONLY (user directive):
remove lightpanda entirely + patchright/chromium rungs; cloak 0.6.5 stays
(keyless default → free v146; CLOAKBROWSER_LICENSE_KEY → latest Pro binary).
The 4-5 min latency signature was the lightpanda rung's curl|bash
timeout=300 installer (+ 300s fallback + PREBOOT_BUDGET=300)."""
import pathlib, sys

P = pathlib.Path("src/lib/e2b/browser-driver.ts")
s = P.read_text()
orig_len = len(s)

def cut(start_marker, end_marker, label, include_end=False):
    """Remove text from start_marker up to (and optionally incl.) end_marker."""
    global s
    i = s.find(start_marker)
    assert i != -1, f"start not found: {label}"
    j = s.find(end_marker, i + len(start_marker))
    assert j != -1, f"end not found: {label}"
    end = j + len(end_marker) if include_end else j
    s = s[:i] + s[end:]
    print(f"  cut {label}: {end - i} chars")

import re
def cut_to_next_def(start_marker, label):
    """Remove from start_marker to the NEXT top-level def/class — the safe
    way to excise one whole Python function from the embedded driver."""
    global s
    i = s.find(start_marker)
    assert i != -1, f"start not found: {label}"
    m = re.search(r"\n(?=def |class )", s[i + len(start_marker):])
    assert m, f"next def not found: {label}"
    end = i + len(start_marker) + m.start() + 1
    s = s[:i] + s[end:]
    print(f"  cut {label}: {end - i} chars")

def repl(old, new, label, count=1):
    global s
    assert s.count(old) == count, f"{label}: count {s.count(old)} != {count}"
    s = s.replace(old, new)
    print(f"  repl {label}")

# ── 1. Header comment: ladder → cloak-only ────────────────────────────
repl(
    """ * A long-running Python process INSIDE the E2B sandbox that owns a
 * persistent-profile stealth browser with a KEYLESS engine ladder
 * (Task 59, 2026-11-29 — cloakbrowser 0.6.5 RESTORED as the keyless
 * stealth rung: verified LIVE that 0.6.5 needs no key — it runs the free
 * stealth Chromium v146 binary and its humanize does NOT patch time.sleep
 * (the 0.7.x-only root cause of 'browser_error — : no running event
 * loop'); 0.7.x itself stays REMOVED — the key is mandatory there):
 *
 *   1. Lightpanda — the from-scratch headless engine for AI agents: full
 *      DOM + JS execution over CDP, NO visual rendering (no screenshots,
 *      canvas, or real scrolling — the capability gate answers honestly
 *      with the wanted_capabilities=['visual'] escape hatch). PRIMARY.
 *   2. cloakbrowser 0.6.5 — keyless stealth Chromium with humanized
 *      input (humanize=True) and geoip fingerprint coherence; the free
 *      v146 binary downloads automatically — no key, no license file,
 *      no account.
 *   3. patchright — the free (Apache-2.0) patched-Playwright fork: a
 *      drop-in `from patchright.sync_api import sync_playwright` whose
 *      Chromium patches (isolated execution contexts, automation-flag
 *      hygiene) make it present as real Chrome (verified locally: UA
 *      Chrome/156.0.0.0, navigator.webdriver=false) with NO license key.
 *      TRADE-OFF: patchright disables Console.enable by design, so
 *      per-page console capture is dark on this engine (network/page
 *      events still flow).
 *   4. stock Playwright Chromium — last-resort fallback.
 *
 * All four rungs are KEYLESS (no license, no API key, no subscription).
 *""",
    """ * A long-running Python process INSIDE the E2B sandbox that owns a
 * persistent-profile stealth browser with a SINGLE engine
 * (Task 63, 2026-11-29 — user directive "remove lightpanda and make it
 * use cloak browser only, keyless, and with key for latest binary if
 * added"; the lightpanda rung — whose curl|bash installer with
 * timeout=300s plus its 300s fallback download inside EVERY boot was the
 * 4-5 minute browser-tool latency — is REMOVED, as are the patchright
 * and stock-chromium fallback rungs):
 *
 *   cloakbrowser 0.6.5 — stealth Chromium with humanized input
 *   (humanize=True) and geoip fingerprint coherence. KEYLESS by default:
 *   the free stealth Chromium v146 binary downloads automatically — no
 *   key, no license file, no account. When the user sets a
 *   CloakBrowser key (Settings → API keys → CLOAKBROWSER_LICENSE_KEY),
 *   the SAME rung launches the LATEST Pro binary (v155) instead — one
 *   engine, two binaries, chosen by the presence of the key.
 *
 * Single-engine trade-off, accepted by the directive: a failed cloak
 * launch is a hard BootFailure (no silent fallback) — the driver exits
 * and the next command retries the boot with the real error surfaced.""",
    "header comment",
)

# ── 2. DRIVER_VERSION bump ────────────────────────────────────────────
repl('export const BROWSER_DRIVER_VERSION = "2026.11.24";',
     'export const BROWSER_DRIVER_VERSION = "2026.11.29-cloak-only";',
     "driver version")

# ── 3. boot.sh: interpreter note (lightpanda mention) ────────────────
# find the line referencing lightpanda in the boot.sh header comment
i = s.find("Lightpanda (the ladder's primary rung)")
if i != -1:
    # Cut the whole 5-line lightpanda pre-fetch block from boot.sh
    cut(
        "  # Lightpanda (the ladder's PRIMARY rung): official static binary (~40 MB)",
        '  fi\n  if "\$PY" -m playwright install chromium',
        "boot.sh lightpanda pre-fetch",
    )

# ── 4. boot.sh: playwright stock-chromium pre-fetch (fallback runtime) ─
i = s.find('# BINARY PRE-FETCH')
assert i != -1
cut(
    '  if "\$PY" -m playwright install chromium >> boot-install.log 2>&1; then\n    log "stock Chromium (fallback runtime) cached"\n  else\n    log "playwright chromium pre-fetch failed — the fallback will self-install if needed"\n  fi\n',
    "",
    "boot.sh stock chromium pre-fetch",
) if 'stock Chromium (fallback runtime) cached' in s else None
# remove leftover empty line if doubled
s = s.replace("\n\n\n", "\n\n")

# ── 5. boot.sh: pinned trio install line + probe (drop patchright) ────
repl(
    '"cloakbrowser==0.6.5" "patchright==1.64.4" "playwright>=1.53,<1.65"',
    '"cloakbrowser==0.6.5" "playwright>=1.53,<1.65"',
    "pip install line (comment 1)",
)
repl(
    '"\$PIP install \${flags:-default}: cloakbrowser==0.6.5 patchright==1.64.4 playwright>=1.53,<1.65"',
    '"\$PIP install \${flags:-default}: cloakbrowser==0.6.5 playwright>=1.53,<1.65"',
    "pip install log line",
)
# the FATAL detail message
repl(
    'echo "pip could not install cloakbrowser==0.6.5 + patchright==1.64.4 + playwright>=1.53,<1.65 into \$PY',
    'echo "pip could not install cloakbrowser==0.6.5 + playwright>=1.53,<1.65 into \$PY',
    "pip FATAL message",
)
# boot.sh probe: cloak + playwright only (two conditions, not three)
repl(
    """     && "\$PY" -c "import patchright" >/dev/null 2>&1; then
    log "browser runtime already installed (cloak 0.6.5 + playwright <1.65 verified)"
    evt "BROWSER_RUNTIME_PRESENT"
  else""",
    """     ; then
    log "browser runtime already installed (cloak 0.6.5 + playwright <1.65 verified)"
    evt "BROWSER_RUNTIME_PRESENT"
  else""",
    "boot.sh probe head",
)
# the post-install verification copy of the probe
repl(
    """           && "\$PY" -c "import patchright" >>boot-install.log 2>&1; then
          ok=1""",
    """           ; then
          ok=1""",
    "boot.sh post-install verify",
)
# patchright pre-fetch block in boot.sh (patchright FIRST comment)
cut(
    "  # patchright FIRST — the always-available stealth fallback: its chromium",
    "  # cloakbrowser (KEYLESS, Task 59): ensure_binary() with NO key",
    "boot.sh patchright pre-fetch",
)

# ── 6. RUNG_NAMES + LIGHTPANDA_UNSUPPORTED + lightpanda globals ──────
repl(
    """# Actions Lightpanda cannot do meaningfully without rendering. 'snapshot'
# is LISTED but soft-gated: the DOM/accessibility-tree parts work — only
# its screenshot component is skipped (handled inside do_snapshot).
LIGHTPANDA_UNSUPPORTED = {
    "screenshot": "Lightpanda does not render pixels — no screenshots. "
                  "Re-run with the browser tool's wanted_capabilities=['visual'] "
                  "(or use read/extract_text/get_elements for DOM-based inspection).",
    "screen_record": "Lightpanda does not render pixels — no screen recording. "
                     "Re-run with wanted_capabilities=['visual'] for a Chromium rung.",
    "scroll": "Lightpanda keeps scroll positions at 0 (no layout engine) — "
              "scrolling has no effect. Use evaluate to trigger scroll events, "
              "or wanted_capabilities=['visual'] for real scrolling.",
}
# Rung display name per runtime value (UI badge + logs).
RUNG_NAMES = {
    "lightpanda": "Lightpanda (headless, DOM+JS, CDP)",
    "cloakbrowser": "stealth Chromium (CloakBrowser 0.6.5, keyless)",
    "patchright": "stealth Chromium (patchright)",
    "chromium": "Chromium (Playwright stock)",
}

_lightpanda_proc = None  # our serve subprocess, if WE started it""",
    """# Rung display name per runtime value (UI badge + logs). Single engine
# (Task 63): cloakbrowser only — keyless free v146 by default, latest Pro
# binary when a CLOAKBROWSER_LICENSE_KEY is set.
RUNG_NAMES = {
    "cloakbrowser": "stealth Chromium (CloakBrowser 0.6.5)",
}""",
    "RUNG_NAMES + LIGHTPANDA_UNSUPPORTED",
)

# lightpanda constants block
repl(
    """LIGHTPANDA_BIN = os.path.expanduser("~/.local/bin/lightpanda")
LIGHTPANDA_CDP = "ws://127.0.0.1:9222"
LIGHTPANDA_PID = os.path.join(DIR, "lightpanda.pid")
""",
    "",
    "lightpanda constants",
)

# _lightpanda_installed / _lightpanda_install / _lightpanda_serving / _ensure_lightpanda_serving
cut("def _lightpanda_installed():", "def capability_gate(action):", "lightpanda helpers")
cut("def _lightpanda_requested():", "def _ensure_display():", "_lightpanda_requested")

# capability_gate itself (only guarded lightpanda) — replace with a no-op
# pass-through that keeps the call site valid but returns None always.
repl(
    '''def capability_gate(action):
    """LIGHTPANDA CAPABILITY GATE: on the lightpanda rung, visual actions
    return an HONEST unsupported-capability error (with the escape hatch)
    instead of a confusing deep failure. On every other rung it passes.
    Returns an err_payload dict to return, or None when allowed."""
    if runtime != "lightpanda" or action not in LIGHTPANDA_UNSUPPORTED:
        return None
    return err_payload(
        "unsupported_capability",
        LIGHTPANDA_UNSUPPORTED[action],
        True,  # recoverable: the fallback rung CAN do it
    )''',
    '''def capability_gate(action):
    """CAPABILITY GATE (Task 63): the lightpanda no-rendering gate is
    RETIRED with the lightpanda rung — cloakbrowser renders pixels, so
    screenshots / recording / real scrolling all work natively. Kept as a
    pass-through so the command loop's call site stays stable."""
    return None''',
    "capability_gate pass-through",
)

# ── 7. boot_browser: attempt-0 lightpanda block ───────────────────────
cut(
    "    # -- attempt 0 (PRIMARY): Lightpanda — DOM+JS over CDP, no rendering ──",
    "    # -- attempt 1: cloakbrowser 0.6.5 (KEYLESS stealth, humanize) --------",
    "boot_browser lightpanda attempt",
)
# retitle the cloak attempt (it's no longer "attempt 1" of a ladder)
repl(
    "    # -- attempt 1: cloakbrowser 0.6.5 (KEYLESS stealth, humanize) --------",
    "    # -- THE ENGINE: cloakbrowser 0.6.5 (keyless stealth, humanize) --------",
    "cloak attempt title",
)

# ── 8. boot_browser docstring (ladder wording) ────────────────────────
repl(
    '''    """Launch the persistent-profile browser on the KEYLESS engine ladder:
    Lightpanda first, cloakbrowser 0.6.5 (keyless stealth), patchright,
    then stock Playwright Chromium.''',
    '''    """Launch the persistent-profile browser on the SINGLE engine:
    cloakbrowser 0.6.5 — keyless free stealth Chromium v146 by default,
    latest Pro binary when CLOAKBROWSER_LICENSE_KEY is set (Task 63 —
    lightpanda / patchright / stock-chromium rungs removed by directive).''',
    "boot_browser docstring",
)

# ── 9. boot_browser: patchright + stock chromium rungs ────────────────
cut(
    "    # -- attempt 2: patchright (FREE patched-Playwright stealth) ----------",
    "def ensure_pages():",
    "patchright + chromium rungs",
)

# The cloak rung's except used to fall through; now it must raise
# BootFailure. Find the cloak except block's tail (ends right before the
# cut patchright comment started — i.e. now ends before ensure_pages).
repl(
    '''    except Exception as e:
        # cloakbrowser stops its internal playwright instance on launch
        # failure, but that stop can itself fail (warning path) — unpoison
        # so the fallback below gets a clean thread either way.
        _unpoison_asyncio()
        boot_error = "cloakbrowser launch failed: %s" % (_condense_launch_error(e),)
        log(boot_error)
        event("BROWSER_ACTION_FAILED", phase="boot", engine="cloakbrowser", detail=_condense_launch_error(e))

def ensure_pages():''',
    '''    except Exception as e:
        # cloakbrowser stops its internal playwright instance on launch
        # failure, but that stop can itself fail (warning path) — unpoison
        # either way. Single engine (Task 63): NO fallback rung — a failed
        # cloak launch raises BootFailure so the driver exits cleanly and
        # the next command retries the boot with the REAL error surfaced.
        _unpoison_asyncio()
        boot_error = "cloakbrowser launch failed: %s" % (_condense_launch_error(e),)
        log(boot_error)
        event("BROWSER_ACTION_FAILED", phase="boot", engine="cloakbrowser", detail=_condense_launch_error(e))
        raise BootFailure(boot_error)

def ensure_pages():''',
    "cloak except → BootFailure",
)

# _stop_lightpanda definition — cut to the NEXT top-level def only (an
# earlier version cut to `def _unpoison_asyncio`, which swallowed ~15k
# chars of module globals + event/log/live helpers — the measured span is
# 2,296 chars, ending before `context = None` globals).
cut_to_next_def("def _stop_lightpanda():", "_stop_lightpanda def")
repl(
    '''    def _mark_ready(rt):
        """Common READY bookkeeping shared by every engine rung."""
        runtime = rt
        if rt != "lightpanda":
            # PORT HANDOVER (2026-11-28): every Chromium rung binds
            # 127.0.0.1:9222 for its own remote debugging — the same port
            # lightpanda serves CDP on. Stop OUR lightpanda so the Chromium
            # launch never collides with a stale server.
            _stop_lightpanda()
        with LIVE_LOCK:''',
    '''    def _mark_ready(rt):
        """READY bookkeeping for the single cloakbrowser engine."""
        runtime = rt
        with LIVE_LOCK:''',
    "_mark_ready handover removal",
)

# PREBOOT_BUDGET: 300 was sized for the lightpanda+chromium downloads;
# cloak's keyless binary pre-fetch already ran in boot.sh, so the preboot
# is just the launch — 120s is generous.
repl(
    "PREBOOT_BUDGET = 300        # cold first launch may download ~200 MB",
    "PREBOOT_BUDGET = 120        # cloak launch only (Task 63): the ~200 MB binary pre-fetch lives in boot.sh, and the lightpanda 300s installer is gone",
    "PREBOOT_BUDGET",
)

P.write_text(s)
print(f"\nbrowser-driver.ts: {orig_len} → {len(s)} chars ({orig_len - len(s)} removed)")
