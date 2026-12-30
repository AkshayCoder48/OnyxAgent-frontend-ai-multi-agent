#!/usr/bin/env python3
"""Task 63 part 4d — fix the remaining failing tests for the single engine."""
import pathlib

def repl(path, old, new, label):
    s = pathlib.Path(path).read_text()
    if old not in s and new in s:
        print(f"  {label}: already applied"); return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    pathlib.Path(path).write_text(s.replace(old, new))
    print(f"  {label}: applied")

DT = "src/lib/e2b/browser-driver.test.ts"

# 1. "STOPS the fallback's playwright instance" → the single engine's own
#    failure path unpoisons (cloakbrowser stops its own playwright).
repl(DT,
'''  it("STOPS the fallback's playwright instance on failure (never leaks)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const fallbackStartAt = boot.indexOf("pw = sync_playwright().start()");
    const pwStopAt = boot.indexOf("pw.stop()", fallbackStartAt);
    expect(pwStopAt).toBeGreaterThan(-1);
    // …and it happens INSIDE the failure path, after the launch attempt.
    expect(pwStopAt).toBeGreaterThan(boot.indexOf('runtime = "chromium"'));
  });''',
'''  it("the cloak launch failure path unpoisons the thread (never leaks a loop flag)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    const cloakExceptAt = boot.indexOf("except Exception as e:", cloakAt);
    expect(cloakExceptAt).toBeGreaterThan(-1);
    // The failure path unpoisons AND raises BootFailure (single engine:
    // no fallback rung — the driver exits, the next command retries).
    const unpoisonAt = boot.indexOf("_unpoison_asyncio()", cloakExceptAt);
    expect(unpoisonAt).toBeGreaterThan(-1);
    expect(boot.indexOf("raise BootFailure(boot_error)", cloakExceptAt)).toBeGreaterThan(-1);
  });''',
"fallback-stop test")

# 2. events test — BROWSER_DOWNLOAD_START/COMPLETE now live in boot.sh
#    (evt) only; driver.py still logs them for the lightpanda install —
#    WAIT: it doesn't anymore. The events test asserts SRC (driver.py).
#    Keep the contract honest: these events are boot.sh-side now.
repl(DT,
'''    for (const ev of [
      "BROWSER_DRIVER_START",
      "BROWSER_INITIALIZATION",
      "BROWSER_READY",
      "BROWSER_DOWNLOAD_START",
      "BROWSER_DOWNLOAD_COMPLETE",
      "BROWSER_ACTION_START",
      "BROWSER_ACTION_COMPLETE",
      "BROWSER_ACTION_FAILED",
      "BROWSER_TIMEOUT",
      "BROWSER_SESSION_CLOSED",
      "BROWSER_EXECUTION_COMPLETE",
    ]) {
      expect(SRC).toContain(ev);
    }''',
'''    for (const ev of [
      "BROWSER_DRIVER_START",
      "BROWSER_INITIALIZATION",
      "BROWSER_READY",
      "BROWSER_ACTION_START",
      "BROWSER_ACTION_COMPLETE",
      "BROWSER_ACTION_FAILED",
      "BROWSER_TIMEOUT",
      "BROWSER_SESSION_CLOSED",
      "BROWSER_EXECUTION_COMPLETE",
    ]) {
      expect(SRC).toContain(ev);
    }
    // Download events moved to boot.sh's evt() when the lightpanda
    // installer left driver.py (Task 63) — assert them there.
    expect(BOOT).toContain("BROWSER_DOWNLOAD_START");
    expect(BOOT).toContain("BROWSER_DOWNLOAD_COMPLETE");''',
"events test")

# 3. profile-retry wrapper count: def + 1 cloak call site (+ the internal
#    retry) — 2 total
repl(DT,
'''    // ALL launch sites are wrapped (patchright + stock + the post-install
    // retry — lightpanda CONNECTS over CDP rather than launching): no
    // direct launch_persistent_context call remains outside a lambda
    // passed to the wrapper.
    const wrapped = all(SRC, "_launch_with_profile_retry(").length;
    expect(wrapped).toBeGreaterThanOrEqual(4); // def + call sites''',
'''    // ALL launch sites are wrapped (the single cloak engine — lightpanda
    // and its CDP connect are gone): no direct launch_persistent_context
    // call remains outside a lambda passed to the wrapper.
    const wrapped = all(SRC, "_launch_with_profile_retry(").length;
    expect(wrapped).toBeGreaterThanOrEqual(2); // def + cloak call site''',
"wrapper-count test")

# 4. reaps-before-ladder → reaps-before-cloak
repl(DT,
'''  it("boot_browser reaps with verification up front too (before the ladder)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const reapAt = boot.indexOf("_reap_orphan_chromium()");
    const lpAt = boot.indexOf("pw.chromium.connect_over_cdp(LIGHTPANDA_CDP)");
    expect(reapAt).toBeGreaterThan(-1);
    expect(lpAt).toBeGreaterThan(reapAt);
  });''',
'''  it("boot_browser reaps with verification up front too (before the launch)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const reapAt = boot.indexOf("_reap_orphan_chromium()");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(reapAt).toBeGreaterThan(-1);
    expect(cloakAt).toBeGreaterThan(reapAt);
  });''',
"reaps-before-launch test")

# 5. self-recovery: use_browser schema test — "Lightpanda" pin out
repl("src/lib/agent/self-recovery-prd.test.ts",
'''    expect(src).toContain("wanted_capabilities");
    expect(src).toContain('enum: ["visual"]');
    expect(src).toContain("Lightpanda");
  });''',
'''    expect(src).toContain("wanted_capabilities");
    expect(src).toContain('enum: ["visual"]');
    // Task 63: the field is wire-compat only (accepted + ignored) — the
    // single stealth engine renders pixels, so no engine selection text.
    expect(src).not.toContain("Lightpanda");
    expect(src).toContain("renders real pixels");
  });''',
"use_browser schema test")

print("done")
