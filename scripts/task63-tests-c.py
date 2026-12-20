#!/usr/bin/env python3
"""Task 63 part 4c — live-panel badge tests + self-recovery lightpanda pin."""
import pathlib

def repl(path, old, new, label):
    s = pathlib.Path(path).read_text()
    if old not in s and new in s:
        print(f"  {label}: already applied"); return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    pathlib.Path(path).write_text(s.replace(old, new))
    print(f"  {label}: applied")

LP = "src/components/chat/browser-live-panel.test.tsx"

# 1. remove the lightpanda/patchright/chromium mapping tests; the cloak
#    test stays (it's the only engine now)
repl(LP,
'''  it("maps lightpanda → 'lightpanda' (the primary rung, 2026-11-28)", () => {
    setState("lightpanda");
    const { container } = render(React.createElement(BrowserLivePanel));
    expect(badge(container)).toBe("lightpanda");
    expect(tooltip(container)).toContain("no visual rendering");
  });

  it("maps patchright → 'chrome' (presents as real Chrome)", () => {
    setState("patchright");
    const { container } = render(React.createElement(BrowserLivePanel));
    expect(badge(container)).toBe("chrome");
    expect(tooltip(container)).toContain("presents as real Chrome");
  });

  it("maps chromium → 'chromium' (honest fallback label)", () => {
    setState("chromium");
    const { container } = render(React.createElement(BrowserLivePanel));
    expect(badge(container)).toBe("chromium");
    expect(tooltip(container)).toContain("stealth engine unavailable");
  });''',
'''  it("maps the single engine cloakbrowser → 'stealth' (Task 63: the ladder is gone)", () => {
    // The removed rungs never render: any legacy runtime string that a
    // stale live.json might still carry falls through to itself, but the
    // badge only special-cases cloakbrowser.
    setState("cloakbrowser");
    const { container } = render(React.createElement(BrowserLivePanel));
    expect(badge(container)).toBe("stealth");
    expect(tooltip(container)).toContain("CloakBrowser");
  });''',
"live-panel mapping tests")

# 2. self-recovery: the lightpanda primary-rung pin → single-engine pin
repl("src/lib/agent/self-recovery-prd.test.ts",
'''  it("browser-driver.ts has the Lightpanda primary rung + capability gate", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync("src/lib/e2b/browser-driver.ts", "utf8"),
    );
    // Primary rung before the stealth engines; the cloak rung (Task 59:
    // the KEYLESS 0.6.5 — no license code, verified live) sits between.
    const lp = src.indexOf("attempt 0 (PRIMARY): Lightpanda");
    const cloak = src.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    const patch = src.indexOf("attempt 2: patchright");
    expect(lp).toBeGreaterThan(-1);
    expect(cloak).toBeGreaterThan(lp);
    expect(patch).toBeGreaterThan(cloak);
    // OPTIONAL-key invariant (Task 60): the key is read ONLY as an
    // optional upgrade to the latest Pro binary; when it is unset the
    // rung stays on the KEYLESS free binary (the default). The key must
    // never be REQUIRED: strip() + empty-check + default-off kwargs.
    expect(src).toContain('os.environ.get("CLOAKBROWSER_LICENSE_KEY", "").strip()');
    expect(src).toContain('_cb_kwargs = {}');
    // Install via the OFFICIAL vendor script (pinned).
    expect(src).toContain("curl -fsSL https://pkg.lightpanda.io/install.sh");
    // CDP connect + serving probe.
    expect(src).toContain('connect_over_cdp(LIGHTPANDA_CDP)');
    expect(src).toContain("def _lightpanda_serving");
    // Capability gate with escape hatch + port handover.
    expect(src).toContain("def capability_gate");
    expect(src).toContain("wanted_capabilities");
    expect(src).toContain("def _stop_lightpanda");
    // Live cast skipped on the non-rendering engine.
    expect(src).toContain('if runtime == "lightpanda"');
  });''',
'''  it("browser-driver.ts is the single cloakbrowser engine (Task 63: ladder removed)", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync("src/lib/e2b/browser-driver.ts", "utf8"),
    );
    // SINGLE ENGINE: cloakbrowser 0.6.5 is the only launch path.
    expect(src).toContain("from cloakbrowser import launch_persistent_context as cb_launch");
    // The removed rungs must not reappear (the lightpanda installer's
    // 300s timeout was the 4-5 min browser-tool latency).
    expect(src).not.toContain("LIGHTPANDA_CDP");
    expect(src).not.toContain("def _lightpanda_serving");
    expect(src).not.toContain("def _stop_lightpanda");
    expect(src).not.toContain("curl -fsSL https://pkg.lightpanda.io/install.sh");
    expect(src).not.toContain('if runtime == "lightpanda"');
    expect(src).not.toContain("attempt 2: patchright");
    expect(src).not.toContain("attempt 3: stock Playwright Chromium");
    // A failed cloak launch raises BootFailure (no silent fallback).
    expect(src).toContain("raise BootFailure(boot_error)");
    // OPTIONAL-key invariant (Task 60): the key is read ONLY as an
    // optional upgrade to the latest Pro binary; when it is unset the
    // engine stays on the KEYLESS free binary (the default). The key must
    // never be REQUIRED: strip() + empty-check + default-off kwargs.
    expect(src).toContain('os.environ.get("CLOAKBROWSER_LICENSE_KEY", "").strip()');
    expect(src).toContain('_cb_kwargs = {}');
    // The capability gate stays as a pass-through call site.
    expect(src).toContain("def capability_gate");
  });''',
"self-recovery single-engine pin")

print("done")
