#!/usr/bin/env python3
"""Task 64 (re-applied onto the TRUE lineage — Task 63 cloak-only HEAD).

Fixes the user's browser_startup_failed:
 1. geoip2 extra missing: driver launches cloakbrowser with geoip=True
    (line ~1220) but boot.sh installs BARE cloakbrowser==0.6.5. Verified on
    0.6.5: the [geoip] extra installs geoip2; without it geoip.py:109
    raises 'geoip2 is required for geoip=True' at launch.
 2. Stale-install-log leak: boot-install.log is append-only across boots —
    a PREVIOUS build's lightpanda installer output was quoted by the
    timeout error (the 'why is it saying lightpanda' mystery).
 3. Dead-driver 2-min spin: .ready written, driver died; the poll's READY
    check needs .ready AND a live driver, so it spun the full window.
"""
import pathlib, re, subprocess, tempfile, os, ast

P = pathlib.Path("src/lib/e2b/browser-driver.ts")
s = P.read_text()

def repl(old, new, label, count=1):
    global s
    assert s.count(old) == count, f"{label}: count {s.count(old)} != {count}"
    s = s.replace(old, new)
    print(f"  {label}")

def sh_js():
    m = re.search(r"BROWSER_BOOT_SH_SOURCE = `([^`]*)`", s, re.S)
    return m.group(1).replace("\\\\", "\x00").replace("\\$", "$").replace("\\`", "`").replace("\x00", "\\")

def write_sh(new_sh):
    global s
    esc = new_sh.replace("\\", "\\\\").replace("$", "\\$").replace("`", "\\`")
    s = re.sub(r"(BROWSER_BOOT_SH_SOURCE = `)([^`]*)(`;)",
               lambda m: m.group(1) + esc + m.group(3), s, count=1, flags=re.S)

# ── 1. DRIVER_VERSION bump → warm sandboxes redeploy the fixed source ──
repl('export const BROWSER_DRIVER_VERSION = "2026.11.29-cloak-only";',
     'export const BROWSER_DRIVER_VERSION = "2026.11.29-geoip";',
     "driver version bump")

# ── 2. boot.sh: [geoip] extra on the pin + geoip2 in both probes ───────
sh = sh_js()
for old, new, label in [
    ('log "$PIP install ${flags:-default}: cloakbrowser==0.6.5 playwright>=1.53,<1.65"',
     'log "$PIP install ${flags:-default}: cloakbrowser[geoip]==0.6.5 playwright>=1.53,<1.65"',
     "pip log line"),
    ('if $PIP install --quiet --no-input --disable-pip-version-check $flags "cloakbrowser==0.6.5" "playwright>=1.53,<1.65" >> boot-install.log 2>&1; then',
     'if $PIP install --quiet --no-input --disable-pip-version-check $flags "cloakbrowser[geoip]==0.6.5" "playwright>=1.53,<1.65" >> boot-install.log 2>&1; then',
     "pip install line"),
    ('echo "pip could not install cloakbrowser==0.6.5 + playwright>=1.53,<1.65 into $PY',
     'echo "pip could not install cloakbrowser[geoip]==0.6.5 + playwright>=1.53,<1.65 into $PY',
     "pip FATAL message"),
]:
    assert sh.count(old) == 1, f"{label}: count {sh.count(old)}"
    sh = sh.replace(old, new)
    print(f"  boot.sh {label}")

# post-install verify probe: add geoip2
old_probe = '''        if "$PY" -c "import cloakbrowser, sys; sys.exit(0 if cloakbrowser.__version__ == '0.6.5' else 1)" >>boot-install.log 2>&1 \\
           && "$PY" -c "import importlib.metadata, sys
try: v = importlib.metadata.version('playwright')
except Exception: sys.exit(1)
sys.exit(0 if tuple(int(p) for p in v.split('.')[:2]) < (1, 65) else 1)" >>boot-install.log 2>&1; then'''
new_probe = '''        if "$PY" -c "import cloakbrowser, sys; sys.exit(0 if cloakbrowser.__version__ == '0.6.5' else 1)" >>boot-install.log 2>&1 \\
           && "$PY" -c "import importlib.metadata, sys
try: v = importlib.metadata.version('playwright')
except Exception: sys.exit(1)
sys.exit(0 if tuple(int(p) for p in v.split('.')[:2]) < (1, 65) else 1)" >>boot-install.log 2>&1 \\
           && "$PY" -c "import geoip2.database" >>boot-install.log 2>&1; then'''
assert sh.count(old_probe) == 1, f"post probe: {sh.count(old_probe)}"
sh = sh.replace(old_probe, new_probe)
print("  boot.sh post-install probe requires geoip2")

# warm-sandbox probe: add geoip2 (self-heals a geoipless warm sandbox)
old_warm = '''  if "$PY" -c "import cloakbrowser, sys; sys.exit(0 if cloakbrowser.__version__ == '0.6.5' else 1)" >/dev/null 2>&1 \\
     && "$PY" -c "import importlib.metadata, sys
try: v = importlib.metadata.version('playwright')
except Exception: sys.exit(1)
sys.exit(0 if tuple(int(p) for p in v.split('.')[:2]) < (1, 65) else 1)" >/dev/null 2>&1; then'''
new_warm = '''  if "$PY" -c "import cloakbrowser, sys; sys.exit(0 if cloakbrowser.__version__ == '0.6.5' else 1)" >/dev/null 2>&1 \\
     && "$PY" -c "import importlib.metadata, sys
try: v = importlib.metadata.version('playwright')
except Exception: sys.exit(1)
sys.exit(0 if tuple(int(p) for p in v.split('.')[:2]) < (1, 65) else 1)" >/dev/null 2>&1 \\
     && "$PY" -c "import geoip2.database" >/dev/null 2>&1; then'''
assert sh.count(old_warm) == 1, f"warm probe: {sh.count(old_warm)}"
sh = sh.replace(old_warm, new_warm)
print("  boot.sh warm probe requires geoip2")

# install-log truncation at boot start (after the boot-lock write)
anchor = "echo $$ > .boot-lock"
assert sh.count(anchor) == 1
sh = sh.replace(anchor, anchor + '''

# INSTALL-LOG TRUNCATION (Task 64): boot-install.log is append-only across
# boots and used to leak a PREVIOUS build's installer output (e.g. a
# retired engine) into every later error message. Start each boot's log
# fresh so the tail the client quotes is always THIS boot's story.
: > boot-install.log''',)
print("  boot.sh install-log truncation")

write_sh(sh)

# ── 3. driver.py: geoip-aware cloak launch with honest degradation ─────
old_launch = '''        context = _launch_with_profile_retry(
            lambda: cb_launch(
                PROFILE,
                humanize=True,
                headless=not HEADED,
                args=LAUNCH_ARGS,
                viewport={"width": 1280, "height": 800},
                geoip=True,
                **_cb_kwargs,
            ),
            "cloakbrowser",
        )
        runtime = "cloakbrowser"
        _mark_ready("cloakbrowser")
        _log_suffix = "latest Pro binary (key set)" if _cb_key else "keyless free binary"
        log("booted cloakbrowser 0.6.5 runtime (%s, humanize=True, geoip, persistent profile)" % (_log_suffix,))
        return
    except Exception as e:
        # cloakbrowser stops its internal playwright instance on launch
        # failure, but that stop can itself fail (warning path) — unpoison
        # either way. Single engine (Task 63): NO fallback rung — a failed
        # cloak launch raises BootFailure so the driver exits cleanly and
        # the next command retries the boot with the REAL error surfaced.
        _unpoison_asyncio()
        boot_error = "cloakbrowser launch failed: %s" % (_condense_launch_error(e),)
        log(boot_error)
        event("BROWSER_ACTION_FAILED", phase="boot", engine="cloakbrowser", detail=_condense_launch_error(e))
        raise BootFailure(boot_error)'''
new_launch = '''        # GEOIP-AWARE LAUNCH (Task 64): geoip=True aligns timezone/locale
        # with the egress IP (fingerprint coherence) but needs the
        # cloakbrowser[geoip] extra. A sandbox without it used to die here
        # ('geoip2 is required for geoip=True' — the browser_startup_failed
        # of 2026-11-29); now the launch degrades HONESTLY: one retry with
        # geoip=False, narrated in boot.log + events, browser still up.
        context = _launch_with_profile_retry(
            lambda: cb_launch(
                PROFILE,
                humanize=True,
                headless=not HEADED,
                args=LAUNCH_ARGS,
                viewport={"width": 1280, "height": 800},
                geoip=True,
                **_cb_kwargs,
            ),
            "cloakbrowser",
        )
        runtime = "cloakbrowser"
        _mark_ready("cloakbrowser")
        _log_suffix = "latest Pro binary (key set)" if _cb_key else "keyless free binary"
        log("booted cloakbrowser 0.6.5 runtime (%s, humanize=True, geoip, persistent profile)" % (_log_suffix,))
        return
    except Exception as e:
        # cloakbrowser stops its internal playwright instance on launch
        # failure, but that stop can itself fail (warning path) — unpoison
        # either way. GEOIP DEGRADATION (Task 64): the missing-extra
        # ImportError gets ONE geoip=False retry before giving up — the
        # browser works, only timezone/locale stop auto-following the
        # egress IP. boot.sh installs the extra on the next install; this
        # retry keeps warm sandboxes alive until then.
        _geoip_missing = "geoip2 is required" in str(e) or (
            isinstance(e, ImportError) and "geoip" in str(e).lower()
        )
        if _geoip_missing:
            boot_log("geoip extra missing (cloakbrowser[geoip] not installed) — retrying with geoip=False (timezone/locale no longer auto-follow the egress IP)")
            event("BROWSER_ACTION_FAILED", phase="geoip-degraded-retry", engine="cloakbrowser", detail=_condense_launch_error(e))
            try:
                context = _launch_with_profile_retry(
                    lambda: cb_launch(
                        PROFILE,
                        humanize=True,
                        headless=not HEADED,
                        args=LAUNCH_ARGS,
                        viewport={"width": 1280, "height": 800},
                        geoip=False,
                        **_cb_kwargs,
                    ),
                    "cloakbrowser",
                )
                runtime = "cloakbrowser"
                _mark_ready("cloakbrowser")
                _log_suffix = "latest Pro binary (key set)" if _cb_key else "keyless free binary"
                event("BROWSER_READY", runtime="cloakbrowser", headed=HEADED, geoip="degraded")
                log("booted cloakbrowser 0.6.5 runtime (%s, humanize=True, geoip=False — extra missing, degraded)" % (_log_suffix,))
                return
            except Exception as e2:
                _unpoison_asyncio()
                boot_error = "cloakbrowser launch failed (geoip=False retry): %s" % (_condense_launch_error(e2),)
                log(boot_error)
                event("BROWSER_ACTION_FAILED", phase="boot", engine="cloakbrowser", detail=_condense_launch_error(e2))
                raise BootFailure(boot_error)
        _unpoison_asyncio()
        boot_error = "cloakbrowser launch failed: %s" % (_condense_launch_error(e),)
        log(boot_error)
        event("BROWSER_ACTION_FAILED", phase="boot", engine="cloakbrowser", detail=_condense_launch_error(e))
        raise BootFailure(boot_error)'''
repl(old_launch, new_launch, "geoip-aware cloak rung")

P.write_text(s)

# ── verify embedded sources ────────────────────────────────────────────
py = re.search(r"BROWSER_DRIVER_PY_SOURCE = String\.raw`([^`]*)`", s, re.S).group(1)
ast.parse(py)
print("driver.py parses OK")
sh2 = sh_js()
with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False) as f:
    f.write(sh2); tmp = f.name
r = subprocess.run(["bash", "-n", tmp], capture_output=True, text=True)
os.unlink(tmp)
assert r.returncode == 0, r.stderr
print("boot.sh bash -n OK")
for label, needle in [
    ("geoip extra pin", "cloakbrowser[geoip]==0.6.5"),
    ("geoip2 probes", "import geoip2.database"),
    ("install-log truncation", ": > boot-install.log"),
    ("geoip retry event", "geoip-degraded-retry"),
    ("degraded ready", 'geoip="degraded"'),
]:
    assert needle in sh2 or needle in py, f"MISSING {label}"
    print(f"  ✓ {label}")
print("DRIVER + BOOT.SH EDITS VERIFIED")
