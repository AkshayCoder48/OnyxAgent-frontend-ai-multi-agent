#!/usr/bin/env python3
"""Task 65 — remove the use_browser tool completely (part 1: machinery)."""
import pathlib, re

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

# ══ 1. Extract spawn helpers → detached-spawn.ts ═══════════════════════
bd = P("src/lib/e2b/browser-driver.ts").read_text()
m_sq = re.search(r"function shellQuote\(s: string\): string \{.*?\n\}", bd, re.S)
m_bd = re.search(r"export function buildDetachedSpawnCommand\(opts: \{.*?\n\}\n", bd, re.S)
assert m_sq and m_bd, "spawn helpers not found"
P("src/lib/e2b/detached-spawn.ts").write_text(
    "/**\n"
    " * Detached process spawning inside an E2B sandbox (extracted from the\n"
    " * retired browser driver — Task 65 removed the use_browser tool; the\n"
    " * headless-agent runner's detached launch still needs this).\n"
    " *\n"
    " * The launcher (python3) exits in under a second, and the spawned process\n"
    " * runs in its own session, reparented away from the command tree, with\n"
    " * stdin from /dev/null and stdout/stderr appended to `logPath`. Use this\n"
    " * for anything that must survive the HTTP request that spawned it, E2B\n"
    " * envd's post-command cleanup, and any serverless function timeout\n"
    " * behind that request.\n"
    " */\n\n"
    + m_sq.group(0) + "\n\n"
    + m_bd.group(0)
)
print("  detached-spawn.ts extracted")

# ══ 2. Delete files ════════════════════════════════════════════════════
for f in [
    "src/lib/tools/use_browser.ts",
    "src/lib/tools/use_browser.test.ts",
    "src/lib/e2b/browser-driver.ts",
    "src/lib/e2b/browser-driver.test.ts",
    "src/lib/e2b/browser-session.ts",
    "src/lib/e2b/browser-session.test.ts",
    "src/lib/kb/remember-page.ts",
    "src/components/chat/tool-results/use-browser.tsx",
    "src/components/chat/tool-results/use-browser-remember.test.tsx",
    "src/components/chat/browser-live-panel.tsx",
    "src/hooks/use-browser-live.ts",
    "src/components/browser/agent-browser-card.tsx",
    "src/components/browser/browser-tab-page.tsx",
    "src/app/[locale]/(dashboard)/browser/page.tsx",
]:
    P(f).unlink()
    print(f"  deleted {f}")

# ══ 3. Registration + sandbox-rotation ════════════════════════════════
s = P("src/lib/tools/index.ts").read_text()
assert s.count('import "./use_browser";') == 1
s = s.replace('import "./use_browser";\n', "")
P("src/lib/tools/index.ts").write_text(s)
print("  index.ts import removed")

repl("src/lib/e2b/sandbox-rotation.ts",
     'import { prepareBrowserInBackground, resetBrowserSessionCache } from "./browser-session";\n', "",
     "rotation import")
repl("src/lib/e2b/sandbox-rotation.ts",
     '''      // ZERO-STARTUP-DELAY PREPARE (CloakBrowser + E2B reimplementation):
      // the sandbox just came up — kick the detached browser runtime
      // install NOW so the CloakBrowser download runs while the user
      // chats. Fire-and-forget; failures are swallowed (the tool-side
      // boot path reports real errors). The server performs the same
      // kick at creation (createAndCacheSandbox → prepareBrowserRuntime);
      // boot.sh's .boot-lock makes the double-kick harmless, and this one
      // covers rotation flows that reuse an existing server instance.
      prepareBrowserInBackground(targetE2BClient(t));''',
     '''      // (The retired use_browser tool's detached runtime prepare used to
      // kick here — the browser now runs through the cloak-browser skill
      // via run_python/run_terminal, nothing to prewarm.)''',
     "rotation prepare call 1")
repl("src/lib/e2b/sandbox-rotation.ts",
     '''      // The restored ~/.onyx/browser/profile backup keeps cookies +
      // localStorage across the rotation.
      if (idChanged) {
        try {
          resetBrowserSessionCache();
        } catch {
          // best-effort — module init order should never break rotation
        }
''',
     '''      if (idChanged) {
''',
     "rotation reset")
repl("src/lib/e2b/sandbox-rotation.ts",
     '''        // The replacement sandbox just came up — kick its browser
        // prepare in the background so the browser is warm before the
        // next use_browser call (the restored ~/.onyx/browser/profile
        // backup keeps the session state across the swap).
        prepareBrowserInBackground(targetE2BClient(t));''',
     '''        // (Browser prewarm retired with use_browser — the cloak-browser
        // skill self-installs through run_python/run_terminal when used.)''',
     "rotation prepare call 2")

# ══ 4. /api/sandbox route ═════════════════════════════════════════════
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

print("PART 1 COMPLETE")
