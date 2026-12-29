// @vitest-environment jsdom
/**
 * TOOL SURFACE PARITY AUDIT (the tool-calling fix's compatibility report).
 *
 * After the E2B-based API integration the model only ever saw the runner's
 * 6 native tools while the system prompt advertised the FULL registry —
 * the model literally could not call web_search/web_fetch/ask_user. This
 * suite pins the restored contract end to end, at every lifecycle stage:
 *
 *   · Registration — every RUNNER_NATIVE_TOOL_NAME is registered in the
 *     runner's Python TOOLS list AND its TOOL_HANDLERS map (name spelled
 *     identically in both — a drift is a silent disappearance).
 *   · Schema validity — every native tool carries a JSON-schema
 *     `parameters` object in the Python source.
 *   · Model visibility — the dispatch serializes the merged surface
 *     (app_url + bridge_tools ride the run config).
 *   · No shadowing — the browser bridge NEVER bridges a native name (a
 *     tool must execute in exactly one environment).
 *   · Coverage — the union surface contains the four previously-missing
 *     capabilities: web research (web_search, web_fetch), user
 *     clarification (ask_user) and task tracking (manage_todo).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  HEADLESS_RUNNER_PY,
  RUNNER_NATIVE_TOOL_NAMES,
} from "./headless-agent";
import { collectBridgeableTools } from "@/lib/agent/browser-tool-bridge";
import { hasTool } from "@/lib/tools/registry";
import "@/lib/tools"; // Side-effect: registers all built-in tools.

const RUNNER_SRC =
  typeof HEADLESS_RUNNER_PY === "string"
    ? HEADLESS_RUNNER_PY
    : readFileSync(path.join(process.cwd(), "src/lib/e2b/headless-agent.ts"), "utf8");

/** Names declared in the runner's Python TOOLS list. */
function pythonToolNames(): string[] {
  return [...RUNNER_SRC.matchAll(/"name":\s*"([a-z_]+)",/g)].map((m) => m[1]!);
}

/** Names in the runner's Python TOOL_HANDLERS dispatch map. */
function pythonHandlerNames(): string[] {
  const m = RUNNER_SRC.match(/TOOL_HANDLERS = \{([\s\S]*?)\n\}/);
  expect(m, "TOOL_HANDLERS map found in the runner source").toBeTruthy();
  return [...m[1]!.matchAll(/"([a-z_]+)":\s*tool_/g)].map((x) => x[1]!);
}

describe("tool surface parity audit (the E2B tool-calling fix)", () => {
  it("RUNNER_NATIVE_TOOL_NAMES has no duplicates; every ADVERTISED name is declared in the Python TOOLS list", () => {
    expect(new Set(RUNNER_NATIVE_TOOL_NAMES).size).toBe(RUNNER_NATIVE_TOOL_NAMES.length);
    // write_file is a HANDLER ALIAS (dispatches to create_file's handler)
    // — accepted by the runner but never advertised to the model.
    const aliases = new Set(["write_file"]);
    const py = pythonToolNames();
    for (const name of RUNNER_NATIVE_TOOL_NAMES) {
      if (aliases.has(name)) continue;
      expect(py, `native tool ${name} declared in the runner's TOOLS`).toContain(name);
    }
  });

  it("Registration: every native tool also has a dispatch handler (no name drift)", () => {
    const handlers = pythonHandlerNames();
    for (const name of RUNNER_NATIVE_TOOL_NAMES) {
      expect(handlers, `${name} has a handler in TOOL_HANDLERS`).toContain(name);
    }
  });

  it("Schema validity: every ADVERTISED native tool declares a JSON-schema parameters object", () => {
    for (const name of RUNNER_NATIVE_TOOL_NAMES.filter((n) => n !== "write_file")) {
      const m = new RegExp(
        `"name":\\s*"${name}",[\\s\\S]*?"parameters":\\s*\\{[\\s\\S]*?"type":\\s*"object"`,
      );
      expect(
        m.test(RUNNER_SRC),
        `${name} carries an object-typed parameters schema`,
      ).toBe(true);
    }
  });

  it("No shadowing: the bridge NEVER bridges a native tool name", () => {
    const native = new Set(RUNNER_NATIVE_TOOL_NAMES);
    const bridged = collectBridgeableTools(native);
    for (const t of bridged) {
      expect(native.has(t.name), `bridged tool ${t.name} must not be native`).toBe(false);
    }
  });

  it("Coverage: web research, ask_user and todo tracking all reach the model in the E2B lane", () => {
    const native = new Set(RUNNER_NATIVE_TOOL_NAMES);
    const bridged = collectBridgeableTools(native);
    const surface = new Set([...native, ...bridged.map((t) => t.name)]);
    // The four capabilities the integration lost — each now reachable.
    expect(surface.has("web_search"), "web_search reachable").toBe(true);
    expect(surface.has("web_fetch"), "web_fetch reachable").toBe(true);
    expect(surface.has("ask_user"), "ask_user reachable").toBe(true);
    expect(surface.has("manage_todo"), "manage_todo reachable").toBe(true);
  });

  it("Bridged defs are well-formed (name + description + object schema) — schemas survive serialization", () => {
    const bridged = collectBridgeableTools(new Set(RUNNER_NATIVE_TOOL_NAMES));
    expect(bridged.length).toBeGreaterThan(10); // the real registry ships dozens
    for (const t of bridged.slice(0, 40)) {
      expect(typeof t.name).toBe("string");
      expect(t.name.length).toBeGreaterThan(0);
      expect(typeof t.description).toBe("string");
      expect(
        (t.parameters as { type?: string }).type,
        `${t.name} schema is object-typed`,
      ).toBe("object");
      expect(t.parameters).toHaveProperty("properties");
    }
  });

  it("Model visibility: the merged-surface loader ships BOTH native and bridged defs to llm_chat", () => {
    expect(RUNNER_SRC).toContain('body["tools"] = ACTIVE_TOOLS');
    expect(RUNNER_SRC).toContain("def load_bridge_tools(cfg):");
    expect(RUNNER_SRC).toContain('"bridge_tools"');
    expect(RUNNER_SRC).toContain('RUN_CONFIG = cfg');
    expect(RUNNER_SRC).toContain('"app_url"');
  });

  it("Bridge dispatch: browser_tool_call events flow from the runner (protocol present)", () => {
    expect(RUNNER_SRC).toContain('emit_event("browser_tool_call"');
    expect(RUNNER_SRC).toContain("BRIDGE_ACK_FASTFAIL");
    expect(RUNNER_SRC).toContain('"ask_user": 900');
  });

  it("Todo lifecycle: mutations emit todo_event (the live panel follows the run)", () => {
    expect(RUNNER_SRC).toContain('emit_event("todo_event"');
    // The runner's REAL mutation actions (2026-12-20 audit: this test used
    // to assert "updated"/"removed", names the runner NEVER emitted — the
    // stale assertion hid the real lifecycle wiring). Every mutation emits
    // a full all_todos snapshot, so the frontend store follows each state.
    // (No closing paren: the calls pass the todos argument.)
    for (const action of ["created", "status_changed", "deleted", "cleared"]) {
      expect(RUNNER_SRC).toContain(`_emit_todo_event("${action}"`);
    }
  });

  it("FULL REGISTRY (user directive): every umbrella ships through the bridge alongside the natives", () => {
    const native = new Set(RUNNER_NATIVE_TOOL_NAMES);
    const bridged = collectBridgeableTools(native);
    const bridgedNames = new Set(bridged.map((t) => t.name));
    // All eleven registry umbrellas — the model gets the full capability
    // surface (the always-available native granulars PLUS the richer
    // bridged umbrella actions like ocr_document, send_file, image_search).
    // ("code_exec" was REMOVED as an umbrella — Agent-Honesty PRD §8: the
    // model kept calling it and failing; run_python / run_terminal are now
    // DIRECT native keepers, asserted below.)
    for (const umbrella of [
      "files", "web", "subagents",
      "integrations", "chats", "memory", "todos", "media",
      "workspace", "custom_tools",
    ]) {
      expect(bridgedNames.has(umbrella), `umbrella ${umbrella} bridges to the registry`).toBe(true);
    }
    expect(bridgedNames.has("code_exec"), "the dead code_exec umbrella is gone").toBe(false);
    // The execution tools ship DIRECTLY, not behind the dead umbrella:
    // run_terminal is a runner native; run_python is its own registry tool.
    expect(native.has("run_terminal"), "run_terminal is a direct native tool").toBe(true);
    expect(
      bridgedNames.has("run_python"),
      "run_python bridges as its own direct tool (no code_exec umbrella)",
    ).toBe(true);
  });

  it("Registry sanity: ask_user registers and ships through the bridge (the E2B lane's real consumer)", () => {
    expect(hasTool("ask_user")).toBe(true);
    const bridged = collectBridgeableTools(new Set(RUNNER_NATIVE_TOOL_NAMES));
    const bridgedNames = new Set(bridged.map((t) => t.name));
    expect(bridgedNames.has("ask_user")).toBe(true);
    // The bridge keeps the rich browser-only capabilities.
    for (const name of ["subagents", "memory", "media", "integrations"]) {
      expect(bridgedNames.has(name), `${name} bridges to the browser registry`).toBe(true);
    }
  });

  // ── ASK-BEFORE-EXECUTE (PRD-A; user report 2026-12-23) ────────────────────
  // In the detached lane the model's tool schemas never carried the ask_user
  // field and the sandbox-native handlers had NO gate — "ask_user: true"
  // literally did nothing. These assertions pin the runner-side contract.

  it("ASK-BEFORE-EXECUTE: every tool schema the model sees advertises ask_user", () => {
    expect(RUNNER_SRC).toContain("def inject_ask_user_schemas():");
    expect(RUNNER_SRC).toContain('ASK_USER_PROP = {');
    expect(RUNNER_SRC).toContain('props["ask_user"] = ASK_USER_PROP');
    expect(RUNNER_SRC).toContain('inject_ask_user_schemas()');
  });

  it("ASK-BEFORE-EXECUTE: the user's mode gates the run (no-bypass) and native calls confirm via the bridge", () => {
    expect(RUNNER_SRC).toContain("ASK_MODE = cfg.get(\"ask_mode\") is True");
    expect(RUNNER_SRC).toContain("if ask_flag or ASK_MODE:");
    expect(RUNNER_SRC).toContain("def tool_confirm_roundtrip(");
    // The confirm rides the browser_tool_call protocol with confirm_only.
    expect(RUNNER_SRC).toContain('"confirm_only": True');
    expect(RUNNER_SRC).toContain("CONFIRM_TIMEOUT_SECONDS = 900");
    // A refused review NEVER dispatches the handler and settles not-ok.
    expect(RUNNER_SRC).toContain("USER_REVIEW_NOT_APPROVED");
    expect(RUNNER_SRC).toContain("forced_not_ok = True");
    expect(RUNNER_SRC).toContain("tool_ok = (not forced_not_ok)");
  });

  it("ASK-BEFORE-EXECUTE: the runner version is stamped for redeploy", () => {
    // v25: DeltaBatcher first-token flush (PRD §7 real-time streaming).
    expect(HEADLESS_RUNNER_PY).toContain("RUNNER_VERSION = 25");
  });
});
