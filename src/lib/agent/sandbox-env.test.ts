// Task 65 — the CloakBrowser Pro-key env merge (Settings → API Keys → the
// cloak-browser skill's sandbox executions).
import { describe, expect, it } from "vitest";
import {
  CLOAKBROWSER_LICENSE_ENV,
  mergeSandboxEnvVars,
} from "@/lib/agent/sandbox-env";

describe("mergeSandboxEnvVars (the cloak-browser Pro key injection)", () => {
  it("injects CLOAKBROWSER_LICENSE_KEY when the user saved a CloakBrowser key", () => {
    expect(mergeSandboxEnvVars(undefined, "cb_live_key")).toEqual({
      CLOAKBROWSER_LICENSE_KEY: "cb_live_key",
    });
    expect(mergeSandboxEnvVars({ FOO: "1" }, "cb_live_key")).toEqual({
      FOO: "1",
      CLOAKBROWSER_LICENSE_KEY: "cb_live_key",
    });
  });

  it("keyless by default — no key, no injection (the free stealth Chromium runs)", () => {
    expect(mergeSandboxEnvVars({ FOO: "1" }, null)).toEqual({ FOO: "1" });
    expect(mergeSandboxEnvVars({ FOO: "1" }, undefined)).toEqual({ FOO: "1" });
    expect(mergeSandboxEnvVars(undefined, "")).toEqual({});
  });

  it("an explicit user env var ALWAYS wins over the stored key", () => {
    const merged = mergeSandboxEnvVars(
      { CLOAKBROWSER_LICENSE_KEY: "user-override" },
      "stored-key",
    );
    expect(merged[CLOAKBROWSER_LICENSE_ENV]).toBe("user-override");
  });

  it("never mutates the base dict (each execution env is fresh)", () => {
    const base: Record<string, string> = {};
    mergeSandboxEnvVars(base, "key");
    expect(base).toEqual({});
  });
});
