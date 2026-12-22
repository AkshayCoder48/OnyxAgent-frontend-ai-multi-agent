// @vitest-environment node
/**
 * CLOUD TOOLBOX (Autonomous Cloud Agent PRD Parts 4–6) — recipe registry
 * sanity + the tool's registration. The live sandbox actions (check /
 * ensure_tools / ensure_browser / tunnel) are exercised end-to-end by the
 * PRD's acceptance tests against a real sandbox; here we pin the catalog.
 */

import { describe, expect, it } from "vitest";
import { TOOL_RECIPES } from "./cloud_toolbox";
import { hasTool } from "./registry";

describe("cloud_toolbox recipe registry", () => {
  it("registers as a tool", () => {
    expect(hasTool("cloud_toolbox")).toBe(true);
  });

  it("every recipe is well-formed with unique names", () => {
    const seen = new Set<string>();
    for (const r of TOOL_RECIPES) {
      expect(r.name, "recipe name").toBeTruthy();
      expect(seen.has(r.name), `duplicate recipe '${r.name}'`).toBe(false);
      seen.add(r.name);
      expect(r.purpose.length).toBeGreaterThan(10);
      expect(r.probe).toMatch(/[a-z]/);
      if (r.name !== "cloudflared") {
        // probe-only entries exist (informational); installs optional but
        // probe must produce distinguishable output.
        expect(r.probe).toBeTruthy();
      }
    }
  });

  it("covers the PRD Part 4 networking + media + db-client essentials", () => {
    const names = new Set(TOOL_RECIPES.map((r) => r.name));
    for (const must of [
      "cloudflared", // tunnels
      "localtunnel", // tunnel fallback
      "httpie",
      "jq",
      "yq",
      "ffmpeg",
      "imagemagick",
      "sqlite3",
      "postgresql-client",
      "redis-tools",
      "mysql-client",
      "ripgrep",
      "tmux",
      "htop",
    ]) {
      expect(names.has(must), `recipe '${must}' missing`).toBe(true);
    }
  });

  it("cloudflared installs user-level (no root, works on restricted images)", () => {
    const cf = TOOL_RECIPES.find((r) => r.name === "cloudflared");
    expect(cf?.install).toMatch(/\.local\/bin/);
    expect(cf?.install).not.toMatch(/apt-get/);
  });

  it("installs are idempotent-friendly: probes verify before installs run", () => {
    for (const r of TOOL_RECIPES) {
      if (r.install) {
        // Probe must be present so ensure_tools can short-circuit.
        expect(r.probe.length).toBeGreaterThan(3);
      }
    }
  });
});
