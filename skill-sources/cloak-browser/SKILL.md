---
name: cloak-browser
description: Real browser automation in the sandbox — navigate, click, type, log in, screenshot, evaluate JS, and get past anti-bot walls — with CloakBrowser launched directly through run_python (and run_terminal for installs). Self-healing: every known error has an exact fix recipe below. Use for ANY task that needs a real browser; plain page reading is web_fetch's job, never spin up a browser for it.
---

# CloakBrowser — real browser automation through code execution

You drive a real stealth Chromium **from Python code you run with `run_python`**
(and `run_terminal` for installs). There is no browser tool anymore: the
browser is a library you import, launch, and script — and when it errors, you
fix the error yourself with the recipes in this file and retry. Nothing here
needs a human.

## The contract

- `run_python` — 60-second budget per call, streams stdout. Your env vars
  (Settings → Env) AND the optional CloakBrowser key (Settings → API Keys,
  injected as `CLOAKBROWSER_LICENSE_KEY`) are already in the environment.
- `run_terminal` — 120s foreground; pass `background=true` for anything long
  (installs, big downloads). It returns a `log_path` immediately — poll with
  `run_terminal: tail -n 60 <log_path>` until the last line reads
  `__ONYX_BG_EXIT__:<code>` (`:0` = success).
- The browser binary is ~200 MB — it lives in the sandbox filesystem, so it
  installs ONCE and survives every later call.
- The persistent profile lives at `/home/user/browser-profile` — cookies and
  localStorage survive across calls and sandbox rotations. Log in once, stay
  logged in.
- Each `run_python` call is a FRESH process: launch, act, close — all inside
  ONE call. Never try to keep a browser object alive across calls; the
  PROFILE is what persists, not the process.

## Step 1 — runtime check + install (self-healing bootstrap)

Run this FIRST in every conversation that needs the browser. It is idempotent
and fast when everything is already installed:

```python
import importlib.metadata, subprocess, sys

def check_runtime():
    """Return None when the pinned runtime is ready, else a reason string."""
    try:
        import cloakbrowser  # noqa
        if cloakbrowser.__version__ != "0.6.5":
            return f"cloakbrowser {cloakbrowser.__version__} present, pinned 0.6.5 required"
    except ImportError:
        return "cloakbrowser missing"
    try:
        v = importlib.metadata.version("playwright")
        if tuple(int(p) for p in v.split(".")[:2]) >= (1, 65):
            return f"playwright {v} too new (needs <1.65)"
    except Exception:
        return "playwright missing"
    try:
        import geoip2.database  # noqa
    except ImportError:
        return "geoip2 extra missing"
    return None

reason = check_runtime()
print("runtime:", reason or "OK — pinned pair ready")
```

If it prints anything other than `OK`, fix it with ONE `run_terminal` call
(all three failure modes share this line — it is a corrective install that
upgrades/downgrades to the exact pinned pair):

```
python3 -m pip install --quiet "cloakbrowser[geoip]==0.6.5" "playwright>=1.53,<1.65"
```

**Why these pins (do not "upgrade" them):** 0.6.5 is the keyless line that
downloads and runs the free stealth Chromium (v146) with NO key, and it does
NOT patch `time.sleep`. The 0.7.x line is different software on both axes:
its key is mandatory AND it patches `time.sleep` globally, which breaks every
later Playwright call in the process with `no running event loop`. 0.6.5
imports `playwright._impl._js_handle`, which playwright 1.65 removed — hence
the `<1.65` ceiling. The `[geoip]` extra installs `geoip2`, which
`geoip=True` (timezone/locale coherence with your egress IP) requires.

## Step 2 — browser binary (first use only, ~200 MB download)

```python
import cloakbrowser.config as cfg
d = cfg.get_cache_dir()  # ~/.cloakbrowser — the binary lands here as chromium-<version>
print("binary:", "OK" if d.exists() and any(d.glob("chromium-*")) else "MISSING")
```

If MISSING, install it in the BACKGROUND (it cannot fit a 60s call) and poll:

1. `run_terminal` with `background=true`:
   `python3 -m cloakbrowser install > /tmp/cloak-install.log 2>&1`
2. Poll with `run_terminal`: `tail -n 5 /tmp/cloak-install.log` — done when
   the check above prints `OK` (the install is idempotent — rerunning it on
   an existing install is also safe).

## Step 3 — launch (with the optional Pro key)

```python
import os
from cloakbrowser import launch_persistent_context

KEY = os.environ.get("CLOAKBROWSER_LICENSE_KEY", "").strip() or None
kwargs = dict(
    humanize=True,                       # human-like mouse/keyboard/scroll
    headless=True,
    viewport={"width": 1280, "height": 800},
)
if KEY:
    kwargs["license_key"] = KEY         # Pro binary (v155) — key from Settings → API Keys
try:
    ctx = launch_persistent_context("/home/user/browser-profile", geoip=True, **kwargs)
except Exception as e:
    if "geoip2 is required" in str(e):  # extra missing on this sandbox — degrade honestly
        print("geoip extra missing — retrying with geoip=False (timezone/locale no longer follow the egress IP)")
        ctx = launch_persistent_context("/home/user/browser-profile", geoip=False, **kwargs)
    else:
        raise

page = ctx.new_page() if not ctx.pages else ctx.pages[0]
page.goto("https://example.com", timeout=45_000)
print(page.title())
# ... act: page.click, page.fill, page.evaluate, page.screenshot ...
ctx.close()   # ALWAYS close — the profile keeps the session for the next call
```

No key set → the keyless free stealth Chromium (v146) runs, which is the
default and works with no configuration at all.

## The error table — fix it yourself, then retry

Every error below is a SOLVED problem. Apply the fix, rerun, continue.

| You saw | Cause | Fix |
| --- | --- | --- |
| `geoip2 is required for geoip=True` | `[geoip]` extra missing | `pip install "cloakbrowser[geoip]==0.6.5"` (or retry with `geoip=False` — browser works, locale just stops following your IP) |
| `No module named 'playwright._impl._js_handle'` | playwright ≥ 1.65 installed | `pip install "playwright>=1.53,<1.65"` |
| `cloakbrowser 0.7.x present — pinned 0.6.5 required` | drifted install | `pip install "cloakbrowser[geoip]==0.6.5" "playwright>=1.53,<1.65"` |
| `no running event loop` / `Sync API inside the asyncio loop` | a leaked Playwright instance poisoned the process | nothing to clean — each `run_python` call is a fresh process; just CLOSE the context before your call ends and it never happens |
| `SingletonLock` / `ProcessSingleton` in the error | a hard-killed browser left profile locks | `run_terminal: pkill -f browser-profile; rm -f /home/user/browser-profile/Singleton*; rm -f /home/user/browser-profile/lockfile` then relaunch |
| `Executable doesn't exist` / `Failed to launch` / missing binary | browser binary not installed yet | Step 2 (background install + poll) |
| `TargetClosedError` | the browser died mid-action (sandbox hiccup) | just relaunch — the persistent profile keeps cookies/localStorage |
| `Timeout ... exceeded` on goto | slow site or a challenge page | retry `goto` once after 5s; for Cloudflare "Just a moment…" see below |
| `net::ERR_BLOCKED_BY_ORB` / DNS errors | the site is blocking or the URL is wrong | verify the URL with `web_fetch` first; try `https://` explicitly |
| Your 60s budget ran out | too much work in one call | split it: call 1 logs in, call 2 extracts, call 3 screenshots — the profile carries the session |

## Cloudflare / "Just a moment…" and other challenge pages

`humanize=True` already moves the mouse like a human, which passes most
passive checks. For an interstitial: `page.wait_for_timeout(6000)`, then
check `page.title()` — if it still says "Just a moment", wait 5s more and
retry `goto` once. Give up honestly after ~30s total and report what the
page shows instead of pretending you got in.

## Recipes that work well

- **Login once, reuse forever:** call A fills + submits the login form and
  closes; calls B..Z just `goto` — the profile is already authenticated.
- **Extract data:** `page.evaluate("() => document.body.innerText")` (cap
  the output — print slices, not megabytes).
- **Screenshots:** `page.screenshot(path="/home/user/shot.png")`, then read
  it back with the file tools. Full page: `full_page=True`.
- **Downloads:** watch `page.context.pages` + `expect_download`; save into
  `/home/user/` so later calls and the file tools see it.
- **Multiple actions, one budget:** if a site needs 6 steps, write all 6
  steps in ONE `run_python` call — do not pay launch cost 6 times.

## Honesty rules

- Print what actually happened: final URL, title, HTTP status where visible.
- A screenshot that didn't save is a failure — check `os.path.getsize` before
  claiming a capture.
- Never claim content you didn't extract. If a page needs interaction you
  couldn't complete, say exactly which step failed and what the error table's
  fix changed.
