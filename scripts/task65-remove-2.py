#!/usr/bin/env python3
"""Task 65 removal — part 2 (corrected markers): UI + headless bridge + docs."""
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

def drop_line(p, prefix, label):
    s = P(p).read_text()
    lines = s.split("\n")
    hits = [i for i, l in enumerate(lines) if l.startswith(prefix)]
    assert len(hits) == 1, f"{label}: {len(hits)} lines match {prefix!r}"
    del lines[hits[0]]
    P(p).write_text("\n".join(lines))
    print(f"  {label}: dropped line {hits[0] + 1}")

# ══ chat-workspace.tsx ════════════════════════════════════════════════
CW = "src/components/chat/chat-workspace.tsx"
repl(CW, 'import { BrowserLivePanel } from "@/components/chat/browser-live-panel";\n', "",
     "cw import")
repl(CW, 'type SidePanel = "platforms" | "files" | "timeline" | "logs" | "knowledge" | "browser" | null;',
     'type SidePanel = "platforms" | "files" | "timeline" | "logs" | "knowledge" | null;',
     "cw SidePanel type")
repl(CW, '  browser: { storageKey: "browser-live-width", defaultWidth: 460 },\n', "",
     "cw width pref")
repl(CW, '  const browserOpen = sidePanel === "browser" && !subagentOpen;\n', "",
     "cw browserOpen")
repl(CW, '''            : panel === "knowledge"
              ? knowledgeOpen
              : panel === "browser"
                ? browserOpen
                : logsOpen;''',
     '''            : panel === "knowledge"
              ? knowledgeOpen
              : logsOpen;''',
     "cw ternary")
repl(CW, '''            {/* BROWSER TAB (user directive 2026-10-21) — the LIVE view of the
                sandbox browser (CloakBrowser, headed under Xvfb) as a docked
                panel. Kept VISIBLE on the header next to the chat name; every
                other option lives in the ⋮ menu below. */}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => toggleSidePanel("browser")}
              className={
                "animate-press fluid-chip h-8 w-8 p-0 " +
                (browserOpen
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground")
              }
              title="Browser (live view)"
              aria-label="Toggle browser live view"
              aria-expanded={browserOpen}
              aria-controls="browser-live-panel"
            >
              <AppWindow className="h-4 w-4" />
            </Button>
''', "", "cw browser tab button")
repl(CW, '''      {/* BROWSER LIVE VIEW (user directive 2026-10-21) — the real sandbox
          browser (CloakBrowser, headed under Xvfb) as a docked panel: JPEG
          screencast of the active tab + live state, streamed from the driver.
          The use_browser tool itself stays a plain tool call + output in the
          chat flow — the watching happens here. */}
      <DockedPanel
        id="browser-live-panel"
        label="Browser"
        open={browserOpen}
        onClose={() => setSidePanel(null)}
        storageKey="browser-live-width"
        defaultWidth={460}
        minWidth={320}
        maxWidth={900}
        sheetCloseButton
        sheetClassName="w-[92vw] sm:max-w-md"
      >
        <BrowserLivePanel />
      </DockedPanel>
''', "", "cw docked panel")
s = P(CW).read_text()
if s.count("AppWindow") == 1:  # only the import remains
    s = s.replace('  AppWindow,\n', "")
    P(CW).write_text(s)
    print("  cw AppWindow import removed")

# ══ tool-call-card.tsx ════════════════════════════════════════════════
TC = "src/components/chat/tool-call-card.tsx"
repl(TC, 'import { BrowserResult, parseBrowserResult } from "./tool-results/use-browser";\n', "",
     "tcc import")
repl(TC, '''  // use_browser — the ONE unified browser tool: its result card carries the
  // 🌐 Browser identity (never a Composio integration, PRD §21/§25).
  const browserResultSpec = useMemo(
    () =>
      toolCall.name === "use_browser" && toolCall.status === "completed"
        ? parseBrowserResult(toolCall.result)
        : null,
    [toolCall.name, toolCall.status, toolCall.result],
  );
  const isBrowserResult = browserResultSpec !== null;
''', "", "tcc spec block")
repl(TC, " || isWebSessionResult || isBrowserResult || isWebFetch;",
     " || isWebSessionResult || isWebFetch;", "tcc special renderer list")
repl(TC, '''    : isBrowserResult
    ? "Browser"
''', "", "tcc friendlyName branch")

# ══ headless-agent.ts ═════════════════════════════════════════════════
HA = "src/lib/e2b/headless-agent.ts"
repl(HA,
     ''' *  v3: native use_browser — the background agent can drive the CloakBrowser
 *  driver through its file protocol (PRD §10: browser tasks survive the
 *  frontend disconnecting).''',
     ''' *  v3: native use_browser bridge (RETIRED in Task 65 — browser automation
 *  now runs through the cloak-browser skill via run_python/run_terminal).''',
     "ha v3 comment")
# tool table entry (LAST in the table): entry start → the table's closing "]"
splice(HA,
       '''    {
        "type": "function",
        "function": {
            "name": "use_browser",''',
       "\n]",
       "ha tool table entry",
       include_end=False)
# python bridge (banner → just before tool_manage_todo)
splice(HA,
       '''# ---------------------------------------------------------------------------
# use_browser — native bridge to the sandbox-resident CloakBrowser driver''',
       "def tool_manage_todo(args):",
       "ha python bridge",
       include_end=False)
repl(HA, '    "use_browser": tool_use_browser,\n', "", "ha dispatch")

# ══ personality-orb ═══════════════════════════════════════════════════
repl("src/components/assistant-ui/elements/personality-orb.tsx",
     '''      if (c.name === "use_browser") return "tool";
''', "", "orb branch")

# ══ create-project-dialog ═════════════════════════════════════════════
repl("src/components/projects/create-project-dialog.tsx",
     '''        // Built-in tools from the live registry (terminal + browser get their
        // own capability rows below; ask_user is the core interaction channel).
        const EXCLUDE = new Set(["run_terminal", "use_browser", "ask_user"]);''',
     '''        // Built-in tools from the live registry (terminal gets its own
        // capability row below; ask_user is the core interaction channel).
        const EXCLUDE = new Set(["run_terminal", "ask_user"]);''',
     "cpd EXCLUDE")
repl("src/components/projects/create-project-dialog.tsx",
     '''          {
            key: "browser:browser",
            resource_type: "browser",
            resource_id: "browser",
            label: "Browser (use_browser)",
            defaultPermission: perm("use_browser"),
            hint: "Headless browser automation.",
          },
''', "", "cpd browser row")

# ══ tool-stack-summaries ══════════════════════════════════════════════
repl("src/lib/tool-stack-summaries.ts", '  use_browser: rule("Browsed", "Page"),\n', "",
     "summaries rule")

# ══ web_fetch description ═════════════════════════════════════════════
repl("src/lib/tools/web_fetch.ts",
     "Much faster and cheaper than the browser: use this for plain reading, and reserve use_browser for pages that need real interaction (clicks, forms, login, JS, anti-bot walls).",
     "Much faster and cheaper than a browser: use this for plain reading; for pages that need real interaction (clicks, forms, login, JS, anti-bot walls) use the cloak-browser skill through run_python/run_terminal (read /home/user/skills/cloak-browser/SKILL.md first).",
     "web_fetch desc")

# ══ webcmd comment ═══════════════════════════════════════════════════
repl("src/lib/tools/webcmd.ts",
     '''// OnyxAgent ships two browser engines with different homes:
//
//   use_browser  → CloakBrowser INSIDE the user's E2B sandbox (cloud, needs
//                  an E2B key) — the default interactive surface.''',
     '''// OnyxAgent ships two browser paths with different homes:
//
//   cloak-browser skill → CloakBrowser INSIDE the user's E2B sandbox, run
//                  directly through run_python/run_terminal (self-healing
//                  recipes in /home/user/skills/cloak-browser/SKILL.md) —
//                  the default interactive surface.''',
     "webcmd comment")

# ══ mcp_tools message ═════════════════════════════════════════════════
repl("src/lib/tools/mcp_tools.ts",
     "(3) the needed capability may already exist as a built-in tool (web_search, web_fetch, use_browser, run_terminal …) — prefer it when it fits.",
     "(3) the needed capability may already exist as a built-in tool (web_search, web_fetch, run_python, run_terminal …) or a library skill (browser automation = cloak-browser in /home/user/skills) — prefer it when it fits.",
     "mcp message")

# ══ consolidated.ts ════════════════════════════════════════════════════
repl("src/lib/tools/consolidated.ts",
     '''- "web_fetch" (url) — read a page's full text — the DEFAULT way to READ any page (try /llms.txt for docs). For pages that need real interaction (clicks, login, JS, anti-bot) use the use_browser tool instead.''',
     '''- "web_fetch" (url) — read a page's full text — the DEFAULT way to READ any page (try /llms.txt for docs). For pages that need real interaction (clicks, login, JS, anti-bot) use the cloak-browser SKILL through run_python/run_terminal (read /home/user/skills/cloak-browser/SKILL.md first).''',
     "consolidated web desc")

# ══ request-scoping ══════════════════════════════════════════════════
repl("src/lib/tools/request-scoping.ts",
     '''  "web", "use_browser",''',
     '''  "web",''',
     "scoping essential tools")

# ══ todos.test comment ════════════════════════════════════════════════
repl("src/lib/tools/todos.test.ts",
     '''// (models mix "action" and "operation" — media_generation and use_browser
// gate on "operation"). The handler now accepts BOTH keys, plus''',
     '''// (models mix "action" and "operation" — media_generation gated on
// "operation"). The handler now accepts BOTH keys, plus''',
     "todos.test comment")

# ══ param-policy comment ══════════════════════════════════════════════
repl("src/lib/agent/param-policy.ts",
     ''' * that evidence silently stripped the ENTIRE tool surface — use_browser,
 * web_search, everything — from every later request for that provider, and''',
     ''' * that evidence silently stripped the ENTIRE tool surface — every tool
 * with the same parameter shape — from every later request for that provider, and''',
     "param-policy comment")

# ══ runtime.ts comments ═══════════════════════════════════════════════
repl("src/lib/agent/runtime.ts",
     '''  // 400 (content-filter false positive) must NOT strip this turn's tools —
  // use_browser et al. get a fresh chance every turn ("browser tool isn't
  // available in this mode" fix).''',
     '''  // 400 (content-filter false positive) must NOT strip this turn's tools —
  // previously-stripped tools get a fresh chance every turn ("tool isn't
  // available in this mode" fix).''',
     "runtime comment 1")
repl("src/lib/agent/runtime.ts",
     '''        // false positive; the next turn re-attempts with the full tool
        // surface (use_browser included). This was the root cause of the
        // "browser tool isn't available in this mode" regression.''',
     '''        // false positive; the next turn re-attempts with the full tool
        // surface. This was the root cause of the
        // "tool isn't available in this mode" regression.''',
     "runtime comment 2")

# ══ onyx-md.ts ════════════════════════════════════════════════════════
drop_line("src/lib/agent/onyx-md.ts", "| **use_browser** |", "onyx-md tool row")
repl("src/lib/agent/onyx-md.ts",
     "call \\`use_browser\\` action \\`remember_page\\` (optionally with a curated \\`note\\` explaining why it matters) — it captures the page AND saves it to the Knowledge Base in one shot.",
     "capture the page's text + URL with the cloak-browser skill (run_python) and save them with \\`knowledge_base\\` action \\`save\\` — optionally with a curated \\`note\\` explaining why it matters.",
     "onyx-md remember policy")

# ══ onyx-md-digest.ts ═════════════════════════════════════════════════
drop_line("src/lib/agent/onyx-md-digest.ts", "- use_browser —", "digest row")
repl("src/lib/agent/onyx-md-digest.ts",
     '"workflow","use_browser","ask_user","current_datetime"]',
     '"workflow","ask_user","current_datetime"]',
     "digest tools array")

# ══ tool-results + misc comments ═════════════════════════════════════
repl("src/components/chat/tool-results/web-session.tsx",
     ''' *  kept so OLD conversations in history keep rendering; new browser runs
 *  use use_browser + use-browser.tsx). */''',
     ''' *  kept so OLD conversations in history keep rendering; new browser runs
 *  go through the cloak-browser skill via run_python). */''',
     "web-session comment")
repl("src/components/chat/tool-results/web-page.tsx",
     ''' *  - No iframe, no webpage snapshot — visual browsing belongs to the
 *    Browser tool (BrowserLivePanel + use_browser cards). Web Fetch
 *    retrieves information; it does not preview sites.''',
     ''' *  - No iframe, no webpage snapshot — visual browsing belongs to the
 *    cloak-browser skill (run_python). Web Fetch retrieves information;
 *    it does not preview sites.''',
     "web-page comment")
repl("src/components/chat/tool-stack-group.tsx",
     "  /** The rendered row units (ToolCallCard rows + BrowserUseGroup frames). */",
     "  /** The rendered row units (ToolCallCard rows). */",
     "tool-stack-group comment")
repl("src/components/assistant-ui/elements/computer-use.tsx",
     ''' *     `n/total` counter — the play-once animation lives in the consumer
 *     (BrowserUseGroup), which advances `activeIndex` on a timer.''',
     ''' *     `n/total` counter — the play-once animation lives in the consumer,
 *     which advances `activeIndex` on a timer.''',
     "computer-use comment")

print("PART 2 COMPLETE")
