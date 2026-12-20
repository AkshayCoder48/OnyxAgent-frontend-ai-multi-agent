#!/usr/bin/env python3
"""Task 63 part 3 — tool description, UI strings, recovery-orchestrator,
captcha_solver: strip lightpanda/patchright wording; single cloak engine."""
import pathlib

def repl(path, old, new, label):
    s = pathlib.Path(path).read_text()
    if old not in s and new in s:
        print(f"  repl {label} (already applied)")
        return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    pathlib.Path(path).write_text(s.replace(old, new))
    print(f"  repl {label}")

UB = "src/lib/tools/use_browser.ts"

# 1. header comment
repl(UB,
"""// use_browser — THE ONE AI-facing browser tool (keyless engine ladder + E2B,
// reimplementation 2026-11-01).""",
"""// use_browser — THE ONE AI-facing browser tool (single CloakBrowser
// engine + E2B, reimplementation 2026-11-01; Task 63 removed the ladder).""",
"header comment")

repl(UB,
"""// (Lightpanda → cloak 0.6.5 keyless → patchright → standard Chromium — all keyless) executes
// INSIDE the E2B sandbox and is an implementation detail the model never
// sees — there are no separate browser_navigate / browser_click / … tools.""",
"""// (CloakBrowser 0.6.5 stealth Chromium — keyless by default, latest Pro
// binary when a license key is set) executes INSIDE the E2B sandbox and is
// an implementation detail the model never sees — there are no separate
// browser_navigate / browser_click / … tools.""",
"header engine comment")

# 2. tool description — the model-facing text
repl(UB,
'''const USE_BROWSER_DESCRIPTION = `Browse and interact with websites in a real browser running INSIDE the sandbox — default engine Lightpanda (fast, DOM+JS, no visual rendering; forms/SPAs/logins/clicks/typing all work; for screenshots/canvas/real scrolling pass wanted_capabilities: ["visual"] to use a Chromium engine) — one persistent session (cookies/localStorage kept), multiple tabs, page inspection, forms, uploads and downloads.''',
'''const USE_BROWSER_DESCRIPTION = `Browse and interact with websites in a real stealth browser running INSIDE the sandbox — one persistent session (cookies/localStorage kept), multiple tabs, page inspection, forms, uploads and downloads, screenshots and recording included (the engine renders real pixels).''',
    "tool description")

# 3. wanted_capabilities arg — retained for wire compatibility (older
#    conversations still carry it), but it no longer selects an engine.
repl(UB,
'''      wanted_capabilities: {
        type: "array",
        items: { type: "string", enum: ["visual"] },
        description:
          "Engine capabilities the action needs. Default engine is Lightpanda (fast DOM+JS, no rendering — forms/SPAs/clicks/typing fine). " +
          'Pass ["visual"] for actions that need real pixels (screenshots, recording, real scrolling, canvas) to run on a Chromium engine instead.',
      },''',
'''      wanted_capabilities: {
        type: "array",
        items: { type: "string", enum: ["visual"] },
        description:
          "Kept for compatibility with older conversations. The single stealth engine renders real pixels, so every action — including screenshots, recording and real scrolling — runs on it; no value is required.",
      },''')

# 4. the copy-loop comment
repl(UB,
"""      // LIGHTPANDA ESCAPE HATCH (2026-11-28): pass ["visual"] to run the
      // action on a Chromium rung (screenshots/recording/real scrolling)
      // instead of the default Lightpanda DOM+JS engine.
      "wanted_capabilities",""",
"""      // WIRE COMPATIBILITY (Task 63): wanted_capabilities used to select
      // the visual rung on the lightpanda ladder. The single cloak engine
      // renders pixels natively, so the field is accepted and ignored.
      "wanted_capabilities",""",
      "copy-loop comment")

# 5. live-panel runtime badge — cloak only
repl("src/components/chat/browser-live-panel.tsx",
"""            title={
              state.runtime === "lightpanda"
                ? "Lightpanda (headless, DOM+JS — no visual rendering)"
                : state.runtime === "patchright"
                  ? "Stealth Chromium (patchright — presents as real Chrome)"
                  : state.runtime === "chromium"
                    ? "Stock Chromium (stealth engine unavailable)"
                    : "Stealth Chromium"
            }
          >
            {state.runtime === "lightpanda"
              ? "lightpanda"
              : state.runtime === "cloakbrowser"
                ? "stealth"
                : state.runtime === "patchright"
                  ? "chrome"
                  : state.runtime}""",
"""            title="Stealth Chromium (CloakBrowser)"
          >
            {state.runtime === "cloakbrowser" ? "stealth" : state.runtime}""",
    "live-panel badge")

print("done")
