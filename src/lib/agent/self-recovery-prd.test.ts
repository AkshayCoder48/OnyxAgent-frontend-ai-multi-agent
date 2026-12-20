/**
 * Self-Recovery PRD acceptance tests (§§2, 6, 11 / Tests 1-6) for the
 * recovery orchestrator + the runtime integration points.
 */
import { describe, it, expect } from "vitest";
import {
  classifyFailure,
  investigationDirective,
  objectiveVsMethod,
  isPassiveFailureResponse,
  MAX_DIRECTIVES_PER_CATEGORY,
} from "./recovery-orchestrator";

describe("classifyFailure — PRD §6 category matrix", () => {
  it("classifies a missing python module as missing_dependency (Test 2)", () => {
    const r = classifyFailure("run_terminal", {
      error: { message: "ModuleNotFoundError: No module named 'lightpanda'" },
    });
    expect(r.category).toBe("missing_dependency");
  });

  it("classifies command-not-found as missing_dependency (the CLI case)", () => {
    const r = classifyFailure("run_terminal", {
      error: { message: "sh: lightpanda: command not found" },
    });
    expect(r.category).toBe("missing_dependency");
  });

  it("classifies browser_startup_failed as browser_failure (Test 1)", () => {
    const r = classifyFailure("run_python", {
      error: { type: "browser_startup_failed", message: "profile in use" },
    });
    expect(r.category).toBe("browser_failure");
  });

  it("classifies the engine capability gate as environment_limitation", () => {
    const r = classifyFailure("run_python", {
      error: { type: "unsupported_capability", message: "no screenshots" },
    });
    expect(r.category).toBe("environment_limitation");
  });

  it("classifies runtime-refused repetition as repetition_blocked (Test 6)", () => {
    const r = classifyFailure("run_terminal", {
      error: { code: "REPETITION_BLOCKED", message: "identical call failed 3 times" },
    });
    expect(r.category).toBe("repetition_blocked");
  });

  it("classifies invalid-arguments refusals (the arg gate)", () => {
    const r = classifyFailure("run_python", {
      error: { code: "MISSING_REQUIRED_FIELD", field: "code" },
    });
    expect(r.category).toBe("invalid_arguments");
  });

  it("classifies DNS/connection as network_failure; timeouts separately", () => {
    expect(
      classifyFailure("web_fetch", { error: { message: "getaddrinfo ENOTFOUND example.com" } }).category,
    ).toBe("network_failure");
    expect(
      classifyFailure("run_terminal", { error: { message: "command timed out after 30s" } }).category,
    ).toBe("timeout");
  });

  it("classifies 401/403 as auth_failure (the ONE legitimate ask-user case)", () => {
    expect(
      classifyFailure("web_fetch", { error: { message: "401 Unauthorized: missing API key" } }).category,
    ).toBe("auth_failure");
  });

  it("classifies permission denied as permission_failure", () => {
    expect(
      classifyFailure("run_terminal", { error: { message: "mkdir: permission denied" } }).category,
    ).toBe("permission_failure");
  });

  it("browser errors classify by their PATTERNS from run_python; unknown stays unknown", () => {
    // Task 65: the browser tool is gone — browser failures now surface
    // through run_python and classify by their error patterns.
    expect(classifyFailure("run_python", { error: { message: "browser_startup_failed: profile in use" } }).category).toBe("browser_failure");
    expect(classifyFailure("run_python", { error: { message: "mystery" } }).category).toBe("unknown");
    expect(classifyFailure("run_terminal", { error: { message: "mystery" } }).category).toBe("unknown");
  });
});

describe("investigationDirective — the loop under the failure", () => {
  it("contains the category, the concrete steps and the forbidden exits", () => {
    const d = investigationDirective("missing_dependency", "run_terminal", 1, 1);
    expect(d).toBeTruthy();
    expect(d!).toContain("MISSING DEPENDENCY");
    // PRD §4's workflow: identify env → official method → install → verify.
    expect(d!).toContain("OFFICIAL installation method");
    expect(d!).toContain("Verify the installed version");
    expect(d!).toContain("FORBIDDEN final responses");
    expect(d!).toContain("would you like me to try another approach?");
  });

  it("the browser directive demands genuine effort on the requested engine (Test 5)", () => {
    const d = investigationDirective("browser_failure", "run_python", 1, 1);
    expect(d!).toContain("investigate ITS install/boot requirements before substituting");
    expect(d!).toContain("DISCLOSING the switch as a fallback");
  });

  it("the repetition directive forces a strategy change (Test 6)", () => {
    const d = investigationDirective("repetition_blocked", "run_terminal", 1, 1);
    expect(d!).toContain("MUST change strategy");
    expect(d!).toContain("BLOCKED");
  });

  it("is bounded: the (MAX+1)th directive of a category is null (no noise)", () => {
    expect(investigationDirective("network_failure", "t", MAX_DIRECTIVES_PER_CATEGORY + 1, 1)).toBeNull();
    expect(investigationDirective("network_failure", "t", MAX_DIRECTIVES_PER_CATEGORY, 1)).toBeTruthy();
  });
});

describe("objectiveVsMethod — PRD §2 (solve the objective, not the method)", () => {
  it("splits 'use Lightpanda to test the API' into objective + method", () => {
    const { objective, method } = objectiveVsMethod("Use Lightpanda to test the Image Describer API");
    expect(method).toBe("lightpanda");
    expect(objective.toLowerCase()).toContain("test");
    expect(objective.toLowerCase()).not.toContain("use lightpanda");
  });

  it("no method named → objective is the whole prompt, method undefined", () => {
    const { objective, method } = objectiveVsMethod("Summarize this article");
    expect(method).toBeUndefined();
    expect(objective).toBe("Summarize this article");
  });
});

describe("isPassiveFailureResponse — PRD §11 forbidden exits", () => {
  it("catches every documented bad response", () => {
    expect(isPassiveFailureResponse("Lightpanda is not available on this system.")).toBe(true);
    expect(isPassiveFailureResponse("I'll use the default browser instead.")).toBe(true);
    expect(isPassiveFailureResponse("I cannot execute this in the current environment.")).toBe(true);
    expect(isPassiveFailureResponse("The package is missing so the test cannot run.")).toBe(true);
    expect(isPassiveFailureResponse("The environment does not support this feature.")).toBe(true);
    expect(isPassiveFailureResponse("Would you like me to try another approach?")).toBe(true);
    expect(isPassiveFailureResponse("I don't have access to that resource.")).toBe(true);
  });

  it("does not flag honest completion reports", () => {
    expect(isPassiveFailureResponse("All three tests passed; here are the verified results.")).toBe(false);
    expect(isPassiveFailureResponse("BLOCKED: the API requires a paid key — the specific blocker is the missing credential.")).toBe(false);
  });
});

describe("runtime integration — the wiring contract (source-level)", () => {
  it("runtime.ts wires the modern recovery surface (nudge + challenge + claim audit)", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync("src/lib/agent/runtime.ts", "utf8"),
    );
    // MODERNIZED: the Self-Recovery PRD's orchestrator directives were
    // superseded in the fg runtime by the unified tool-activity rework
    // (d0f3ac8 — detection, never silent suppression): a one-time
    // repetition nudge, the completion challenge, and the
    // evidence-grounded claim audit. The orchestrator module itself is
    // NOT deleted — its contracts are pinned by the unit suites above
    // (classifyFailure / investigationDirective / isPassiveFailureResponse).
    expect(src).toContain("LOOP_NUDGE_MESSAGE");
    expect(src).toContain("COMPLETION CHECK: your last response contained no tool calls");
    expect(src).toContain("auditExecutionClaims(");
    // The autonomous-use prompt rules remain in the fg prompt.
    expect(src).toContain("## AUTONOMOUS CAPABILITY USE — never wait to be told");
  });

  it("headless-agent.ts carries the same rules for detached runs", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync("src/lib/e2b/headless-agent.ts", "utf8"),
    );
    expect(src).toContain("AUTONOMOUS PROBLEM SOLVING");
    expect(src).toContain("Solve the OBJECTIVE, not just the requested method");
    expect(src).toContain("Forbidden passive exits");
  });

  it("the browser is the cloak-browser SKILL in the master library (Task 65: tool removed)", async () => {
    const fs = await import("node:fs");
    // the skill ships in the library + is indexed
    const skill = fs.readFileSync("skill-sources/cloak-browser/SKILL.md", "utf8");
    expect(skill).toContain("name: cloak-browser");
    expect(skill).toContain("humanize=True");
    expect(skill).toContain("geoip=False"); // the honest geoip degradation
    expect(skill).toContain('os.environ.get("CLOAKBROWSER_LICENSE_KEY"');
    // the self-healing recipes cover the canonical launch failures
    expect(skill).toContain("geoip2 is required");
    expect(skill).toContain("playwright>=1.53,<1.65");
    expect(skill).toContain("SingletonLock");
    expect(skill).toContain("no running event loop");
    const ms = fs.readFileSync("src/lib/agent/master-skills.ts", "utf8");
    expect(ms).toContain('name: "cloak-browser"');
    // the driver + the tool are REALLY gone
    expect(() => fs.readFileSync("src/lib/e2b/browser-driver.ts", "utf8")).toThrow();
    expect(() => fs.readFileSync("src/lib/tools/use_browser.ts", "utf8")).toThrow();
  });

  it("the optional cloak key: vault storage + keyless-by-default (Task 60/65)", async () => {
    const fs = await import("node:fs");
    // MODERNIZED: the runtime no longer injects the key into sandbox env
    // vars directly; the contract lives in services (encrypted vault
    // storage + presence flag) while the merge policy — undefined-safe,
    // never overriding an explicit user env var — stays pinned by
    // sandbox-env.test.ts.
    const services = fs.readFileSync("src/lib/services/index.ts", "utf8");
    expect(services).toContain("async setCloakBrowserApiKey(");
    expect(services).toContain("async getDecryptedCloakBrowserApiKey(");
    expect(services).toContain("cloakbrowser_api_key_present");
    // The keyless default is the documented contract: the browser works
    // fully without any key.
    expect(services).toContain("when unset, the KEYLESS free binary (v146) is used");
    // The merge helper itself still exists with its user-env-wins policy.
    const sandboxEnv = fs.readFileSync("src/lib/agent/sandbox-env.ts", "utf8");
    expect(sandboxEnv).toContain("export function mergeSandboxEnvVars(");
  });

  it("chat header has no browser button; the ⋮ menu keeps access", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync("src/components/chat/chat-workspace.tsx", "utf8"),
    );
    // Task 65: the browser UI is ENTIRELY gone — no header button, no
    // ⋮ menu entry, no docked panel. The browser runs through code
    // execution now; there is nothing to watch.
    expect(src).not.toContain('title="Browser (live view)"');
    expect(src).not.toContain("Browser live view");
    expect(src).not.toContain("browser-live-panel");
    expect(src).not.toContain('toggleSidePanel("browser")');
  });
});
