#!/usr/bin/env python3
"""Task 65 removal — part 1b: continue after the rotation reset fix
(rotation prepare call 2 + the /api/sandbox route edits)."""
import pathlib

def P(p): return pathlib.Path(p)

def repl(p, old, new, label, count=1):
    s = P(p).read_text()
    got = s.count(old)
    assert got == count, f"{label}: count {got} != {count}"
    P(p).write_text(s.replace(old, new))
    print(f"  {label}: ok")

def splice(p, start_marker, end_marker, label, include_end=True, replace_with=""):
    s = P(p).read_text()
    i = s.index(start_marker)
    j = s.index(end_marker, i + len(start_marker)) + (len(end_marker) if include_end else 0)
    region = s[i:j]
    P(p).write_text(s[:i] + replace_with + s[j:])
    print(f"  {label}: removed {len(region)} chars")

repl("src/lib/e2b/sandbox-rotation.ts",
     '''        // The replacement sandbox just came up — kick its browser
        // prepare in the background so the browser is warm before the
        // next use_browser call (the restored ~/.onyx/browser/profile
        // backup keeps the session state across the swap).
        prepareBrowserInBackground(targetE2BClient(t));''',
     '''        // (Browser prewarm retired with use_browser — the cloak-browser
        // skill self-installs through run_python/run_terminal when used.)''',
     "rotation prepare call 2")

# ══ /api/sandbox route ═════════════════════════════════════════════════
repl("src/app/api/sandbox/route.ts",
     '''// BROWSER RUNTIME PREPARE (CloakBrowser + E2B reimplementation, 2026-11-01):
// the driver source + detached installer shipped to every fresh sandbox so
// the CloakBrowser runtime install + ~200 MB binary download run in the
// background WHILE the user chats — the first use_browser call then finds
// a ready browser instead of paying the whole install behind its own
// timeout. browser-driver.ts is plain constants (no "use client") so it is
// importable here.
import {
  BROWSER_DRIVER_PY_SOURCE,
  BROWSER_BOOT_SH_SOURCE,
  BROWSER_SANDBOX_PATHS,
  buildDetachedSpawnCommand,
} from "@/lib/e2b/browser-driver";''',
     '''// (The retired use_browser tool's driver/boot.sh deploy lived here — the
// browser now runs through the cloak-browser skill via run_python /
// run_terminal; only the detached-spawn launcher below remains, used by
// the headless-agent runner's background launch.)
import { buildDetachedSpawnCommand } from "@/lib/e2b/detached-spawn";''',
     "route imports")

splice(
    "src/app/api/sandbox/route.ts",
    "// ============================================================================\n// BROWSER RUNTIME PREPARE — the zero-startup-delay kick",
    "    return { started: false, detail };\n  }\n}",
    "route prepareBrowserRuntime fn",
    replace_with=(
        "// ============================================================================\n"
        "// (BROWSER RUNTIME PREPARE — retired with the use_browser tool, Task 65.\n"
        "// The browser now runs through the cloak-browser skill: run_python /\n"
        "// run_terminal in the sandbox + the self-healing recipes in\n"
        "// /home/user/skills/cloak-browser/SKILL.md.)\n"
        "// ============================================================================\n"
    ),
)

repl("src/app/api/sandbox/route.ts",
     '''  // BROWSER RUNTIME PREPARE — best-effort background kick (CloakBrowser
  // driver + boot.sh under the detached Popen launcher). The
  // client-side ensureBrowserDriver path re-deploys on first use anyway.
  void prepareBrowserRuntime(sandbox).catch(() => {
    /* best-effort by design */
  });

  return sandbox;''',
     '''  return sandbox;''',
     "route creation kick")

splice(
    "src/app/api/sandbox/route.ts",
    '''      // BROWSER PREPARE (CloakBrowser + E2B reimplementation): explicit
      // client-triggered kick of the detached browser runtime install —
      // the same prepare createAndCacheSandbox performs at creation, for
      // the reconnect/rotation paths where no fresh create happens.
      // Returns immediately (the install itself runs under nohup inside
      // the sandbox VM); readiness is polled by the browser session
      // manager on the next use_browser call.
      case "browser_prepare": {
        const sandbox = await getSandbox(apiKey, conversationId, sandboxMode, clientSandboxId);
        const r = await prepareBrowserRuntime(sandbox);
        return NextResponse.json({
          sandboxId: sandbox.sandboxId,
          started: r.started,
          ...(r.detail ? { detail: r.detail } : {}),
        });
      }
''',
    '      case "exec": {',
    "route browser_prepare case",
    include_end=False,
)

splice(
    "src/app/api/sandbox/route.ts",
    '      case "browser_live_stream": {',
    '      case "batch_write_bytes": {',
    "route live-stream case",
    include_end=False,
)

repl("src/app/api/sandbox/route.ts",
     "          // buildDetachedSpawnCommand in browser-driver.ts.)",
     "          // buildDetachedSpawnCommand in detached-spawn.ts.)",
     "route runner comment")
repl("src/app/api/sandbox/route.ts",
     "    // buildDetachedSpawnCommand in browser-driver.ts for the probe table.",
     "    // buildDetachedSpawnCommand in detached-spawn.ts for the probe table.",
     "route probe-table comment")
repl("src/app/api/sandbox/route.ts",
     '''    // CUSTOM TEMPLATE (CloakBrowser PRD §2.1): when E2B_TEMPLATE_ID is set
    // (the operator built e2b-template/Dockerfile — cloakbrowser + the
    // stealth Chromium binary baked in), sandboxes start from it and the
    // browser tool skips its ~280s runtime pip-install. Unset → the default
    // code-interpreter template, and the browser runtime self-installs on
    // first use (browser-session.ts). Never hardcode the name: a missing
    // template on the E2B account would break ALL sandbox creation.''',
     '''    // CUSTOM TEMPLATE (CloakBrowser): when E2B_TEMPLATE_ID is set
    // (the operator built e2b-template/Dockerfile — cloakbrowser + the
    // stealth Chromium binary baked in), sandboxes start from it and the
    // browser skill skips its runtime install. Unset → the default
    // code-interpreter template, and the cloak-browser skill self-installs
    // on first use. Never hardcode the name: a missing template on the E2B
    // account would break ALL sandbox creation.''',
     "route template comment")

print("PART 1B COMPLETE")
