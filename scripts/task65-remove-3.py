#!/usr/bin/env python3
"""Task 65 removal — part 3: the browser-run grouping model + remaining refs."""
import pathlib

def P(p): return pathlib.Path(p)

def repl(p, old, new, label, count=1):
    s = P(p).read_text()
    got = s.count(old)
    assert got == count, f"{label}: count {got} != {count}"
    P(p).write_text(s.replace(old, new))
    print(f"  {label}: ok")

def splice(p, start_marker, end_marker, label, include_end=False, replace_with=""):
    s = P(p).read_text()
    i = s.index(start_marker)
    j = s.index(end_marker, i + len(start_marker)) + (len(end_marker) if include_end else 0)
    P(p).write_text(s[:i] + replace_with + s[j:])
    print(f"  {label}: ok")

# ══ delete the runs model ══════════════════════════════════════════════
P("src/lib/browser-run-group.ts").unlink()
print("  deleted src/lib/browser-run-group.ts")

# ══ message-item.tsx ═══════════════════════════════════════════════════
MI = "src/components/chat/message-item.tsx"
repl(MI, 'import { BrowserUseGroup } from "./tool-results/use-browser";\n', "", "mi BrowserUseGroup import")
repl(MI, 'import { mapBrowserRunStarts } from "@/lib/browser-run-group";\n', "", "mi runs import")
repl(MI,
     '''  const flow = React.useMemo(() => {
    const items = buildFlowItems(parts);
    const browserRuns = mapBrowserRunStarts(
      items.map((it) => (it.kind === "tool" ? it.toolCall : null)),
    );
    return { items, browserRuns };
  }, [parts]);''',
     '''  const flow = React.useMemo(() => {
    const items = buildFlowItems(parts);
    return { items };
  }, [parts]);''',
     "mi flow memo")
repl(MI,
     '''          const items = flow.items;
          const browserRuns = flow.browserRuns;
''',
     '''          const items = flow.items;
''',
     "mi browserRuns destructure")
repl(MI,
     '''          // ── Shared row renderer (both paths). ─────────────────────────
          // Live reasoning streams with its own header; settled thinking
          // folds into its "Thought for Ns" row; browser runs collapse
          // into ONE BrowserUseGroup frame (continuations render nothing);
          // other tools keep their ToolCallCard; texts are full-ink
          // assistant bubbles.
          const renderItem = (
            it: FlowItem,
            runs: { isContinuation(id: string): boolean; runStartedBy(id: string): unknown },
          ) => {''',
     '''          // ── Shared row renderer (both paths). ─────────────────────────
          // Live reasoning streams with its own header; settled thinking
          // folds into its "Thought for Ns" row; other tools keep their
          // ToolCallCard; texts are full-ink assistant bubbles.
          const renderItem = (it: FlowItem) => {''',
     "mi renderItem signature")
repl(MI,
     '''            if (it.kind === "tool") {
              const run = runs.runStartedBy(it.toolCall.id);
              if (run) {
                return (
                  <div key={it.partId} className="w-full">
                    <BrowserUseGroup toolCalls={run as never} />
                  </div>
                );
              }
              if (runs.isContinuation(it.toolCall.id)) return null;
              return (''',
     '''            if (it.kind === "tool") {
              return (''',
     "mi tool branch")

# the renderItem invocation + countToolUnits callers
s = P(MI).read_text()
for old, new, label in [
    ("                  renderItem(it, browserRuns)", "                  renderItem(it)", "mi renderItem call 1"),
    ("                    renderItem(it, browserRuns)", "                    renderItem(it)", "mi renderItem call 2"),
]:
    if old in s:
        assert s.count(old) == 1, f"{label}: {s.count(old)}"
        s = s.replace(old, new)
        print(f"  {label}: ok")
# countToolUnits: drop the runs param
old_ctu = '''          const countToolUnits = (
            calls: readonly { id: string }[],
            runs: { isContinuation(id: string): boolean },
          ) => {
            let units = 0;
            for (const tc of calls) if (!runs.isContinuation(tc.id)) units += 1;
            return units;
          };'''
new_ctu = '''          const countToolUnits = (calls: readonly { id: string }[]) => calls.length;'''
assert s.count(old_ctu) == 1, f"countToolUnits: {s.count(old_ctu)}"
s = s.replace(old_ctu, new_ctu)
s = s.replace("countToolUnits(toolCallsForBar, browserRuns)", "countToolUnits(toolCallsForBar)")
P(MI).write_text(s)
print("  mi countToolUnits simplified")

# ══ tool-stack-group.tsx ═══════════════════════════════════════════════
TSG = "src/components/chat/tool-stack-group.tsx"
repl(TSG, 'import { mapBrowserRunStarts } from "@/lib/browser-run-group";\n', "", "tsg runs import")
repl(TSG,
     '''  // Unit count — browser continuations fold into their run's frame, so
  // only run-starts and non-browser calls count. Memoized on the array
  // identity (the store swaps it immutably only when a tool changes).
  const unitCount = useMemo(() => {
    const runs = mapBrowserRunStarts(toolCalls);
    let units = 0;
    for (const tc of toolCalls) {
      if (runs.isContinuation(tc.id)) continue;
      units += 1;
    }
    return units;
  }, [toolCalls]);''',
     '''  // Unit count. Memoized on the array identity (the store swaps it
  // immutably only when a tool changes).
  const unitCount = useMemo(() => toolCalls.length, [toolCalls]);''',
     "tsg unitCount")

# ══ agent-friendly-steps.ts ═══════════════════════════════════════════
AFS = "src/lib/agent-friendly-steps.ts"
repl(AFS,
     '''  use_browser: {
    past: "Used the browser",
    present: "Using the browser",
    icon: Globe,
  },
''', "", "afs RULES entry")
repl(AFS,
     '''  // use_browser — the ONE browser tool, action-aware narration ("Opened
  // example.com" / "Clicked “Sign in”" / "Took a screenshot").
  if (name === "use_browser") {
    return browserStep(toolCall);
  }
''', "", "afs dispatch")
splice(AFS, '/** Action-aware narration for the unified browser tool (🌐 Browser). */\nfunction browserStep(',
       '\n}\n', "afs browserStep fn", include_end=True, replace_with="")

# ══ agent-step-captions.ts ═════════════════════════════════════════════
repl("src/lib/agent-step-captions.ts", '  use_browser: "Using the browser",\n', "", "captions entry")

# ══ headless-agent.ts line-8 comment ═══════════════════════════════════
repl("src/lib/e2b/headless-agent.ts",
     "// browser driver uses — see src/lib/e2b/browser-session.ts).",
     "// detached-spawn launcher uses — see src/lib/e2b/detached-spawn.ts).",
     "headless comment 2")

# ══ runtime.ts prompt texts ═════════════════════════════════════════════
RT = "src/lib/agent/runtime.ts"
repl(RT,
     '''  // SINGLE SOURCE OF TRUTH (the "I don't have access to use_browser this
  // turn" fix): the tools array AND the prompt's tool list are built from
  // the SAME scoped snapshot. Previously the prompt listed the FULL
  // registry (including run_python / run_terminal / create_file … that are
  // NOT sent), so the model learned the list lies and generalized to "I
  // don't have access to use_browser this turn" — a hallucination bred by
  // our own inconsistency. Now the two can never disagree.''',
     '''  // SINGLE SOURCE OF TRUTH (the "I don't have access to <tool> this
  // turn" fix): the tools array AND the prompt's tool list are built from
  // the SAME scoped snapshot. Previously the prompt listed the FULL
  // registry (including run_python / run_terminal / create_file … that are
  // NOT sent), so the model learned the list lies and generalized to "I
  // don't have access to <tool> this turn" — a hallucination bred by
  // our own inconsistency. Now the two can never disagree.''',
     "rt source-of-truth comment")
repl(RT,
     '''NEVER claim you lack a tool that is named above. If you suspect a tool might not work (missing key, not configured, site unreachable), CALL IT ANYWAY and report the real error it returns — e.g. never say "I don't have access to the use_browser tool this turn" when use_browser is in this list; call it, and if the browser is not configured the call itself returns a clear, actionable error you can relay. Choose the RIGHT tool for the job: web_fetch is the DEFAULT for reading a page's text (articles, docs, APIs) — use_browser is ONLY for pages that need real interaction (clicks, forms, login, JS, anti-bot walls); spinning up the browser for a plain read is a failure mode, and so is substituting an inferior workaround for the tool a task actually needs.''',
     '''NEVER claim you lack a tool that is named above. If you suspect a tool might not work (missing key, not configured, site unreachable), CALL IT ANYWAY and report the real error it returns — e.g. never say "I don't have access to <tool> this turn" when it is in this list; call it, and if it is not configured the call itself returns a clear, actionable error you can relay. Choose the RIGHT tool for the job: web_fetch is the DEFAULT for reading a page's text (articles, docs, APIs) — real browser interaction (clicks, forms, login, JS, anti-bot walls) is the cloak-browser SKILL's job, run through run_python/run_terminal (read /home/user/skills/cloak-browser/SKILL.md first); spinning up a browser for a plain read is a failure mode, and so is substituting an inferior workaround for the tool a task actually needs.''',
     "rt tool-list prompt")
repl(RT,
     "5. Real browser interaction (login, click, JS apps, anti-bot) → \\`use_browser\\`; plain page reading → \\`web_fetch\\`.",
     "5. Real browser interaction (login, click, JS apps, anti-bot) → the \\`cloak-browser\\` skill via \\`run_python\\`/\\`run_terminal\\` (read /home/user/skills/cloak-browser/SKILL.md first); plain page reading → \\`web_fetch\\`.",
     "rt routing line 5")
repl(RT,
     "(d) the capability also exists as a built-in tool (web_search, web_fetch, use_browser, run_terminal …) → just use the built-in.",
     "(d) the capability also exists as a built-in tool (web_search, web_fetch, run_python, run_terminal …) or a library skill (cloak-browser in /home/user/skills) → just use that.",
     "rt decision order d")
repl(RT,
     '''  // Live workspace context. CRITICAL (the "I don't have access to
  // use_browser" fix): `workspaceAvailable` reports the E2B sandbox for
  // FILES/CODE only — local file mode forces it false even when a key is
  // configured, and use_browser resolves its OWN sandbox key at call time,
  // so a false value here must NEVER be read as "the browser is
  // unavailable". The line below says so explicitly.
  const workspaceStatusText = `\\n\\n## Live Workspace Context\\n- workspaceAvailable: ${!!sandboxApiKey} (E2B sandbox for files/code)\\n- use_browser: independent of workspaceAvailable — it is in your tool list this turn and resolves its own sandbox when called; if the browser is not configured, the CALL returns a clear actionable error. Never assume it (or any listed tool) is unavailable — call it.`;''',
     '''  // Live workspace context. CRITICAL (the "I don't have access to
  // <tool>" fix): `workspaceAvailable` reports the E2B sandbox for
  // FILES/CODE only — local file mode forces it false even when a key is
  // configured, so a false value here must NEVER be read as "the
  // sandbox is unavailable" for a tool that is in the list this turn.
  const workspaceStatusText = `\\n\\n## Live Workspace Context\\n- workspaceAvailable: ${!!sandboxApiKey} (E2B sandbox for files/code — run_python, run_terminal, the cloak-browser skill and every library skill all run in it). Never assume a listed tool is unavailable — call it; an unconfigured tool returns a clear, actionable error.`;''',
     "rt workspace status text")
repl(RT,
     "(`[Used tools: web_search, use_browser]`) on assistant messages",
     "(`[Used tools: web_search, run_python]`) on assistant messages",
     "rt annotation example")

# ══ wire-compat comment ═════════════════════════════════════════════════
repl("src/lib/agent/wire-compat.ts",
     ''' * model truthfully claimed it lacked use_browser and fell back to plain
 * search. toolText / system steps stay learned (they only change message''',
     ''' * model truthfully claimed it lacked tools and fell back to plain
 * search. toolText / system steps stay learned (they only change message''',
     "wire-compat comment")

# ══ permissions comment ════════════════════════════════════════════════
repl("src/lib/projects/permissions.ts",
     ''' *  - use_browser's download action — action-level, same reason. */''',
     ''' */''',
     "permissions comment")

print("PART 3 COMPLETE")
