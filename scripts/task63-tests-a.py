#!/usr/bin/env python3
"""Task 63 part 4 — rewrite the ladder-pinning tests for the single cloak
engine. Replaces: ladder-order test, runtime-names test, patchright
self-install test, prefetch-order test, boot.sh event test (lightpanda/
patchright asserts), the unpoison-order test (lightpanda/patchright
anchors), and the live-panel/self-recovery lightpanda pins."""
import pathlib

def repl(path, old, new, label):
    s = pathlib.Path(path).read_text()
    if old not in s and new in s:
        print(f"  {label}: already applied"); return
    assert s.count(old) == 1, f"{label}: count {s.count(old)}"
    pathlib.Path(path).write_text(s.replace(old, new))
    print(f"  {label}: applied")

DT = "src/lib/e2b/browser-driver.test.ts"

# ── 1. Singleton-locks test: lightpanda anchor → cloak anchor ──────────
repl(DT,
'''  it("clears stale Chromium profile Singleton locks before launching", () => {
    expect(SRC).toContain("def _clear_stale_profile_locks");
    expect(SRC).toContain("SingletonLock");
    const boot = section("def boot_browser", "def ensure_pages");
    const locksAt = boot.indexOf("_clear_stale_profile_locks()");
    const lpAt = boot.indexOf("pw.chromium.connect_over_cdp(LIGHTPANDA_CDP)");
    expect(locksAt).toBeGreaterThan(-1);
    expect(lpAt).toBeGreaterThan(-1);
    // Locks are cleared BEFORE the first launch attempt.
    expect(locksAt).toBeLessThan(lpAt);
  });''',
'''  it("clears stale Chromium profile Singleton locks before launching", () => {
    expect(SRC).toContain("def _clear_stale_profile_locks");
    expect(SRC).toContain("SingletonLock");
    const boot = section("def boot_browser", "def ensure_pages");
    const locksAt = boot.indexOf("_clear_stale_profile_locks()");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(locksAt).toBeGreaterThan(-1);
    expect(cloakAt).toBeGreaterThan(-1);
    // Locks are cleared BEFORE the cloak launch attempt.
    expect(locksAt).toBeLessThan(cloakAt);
  });''',
"singleton-locks test")

# ── 2. unpoison-order test: single engine — before the cloak attempt and
#       in its except path ──────────────────────────────────────────────
repl(DT,
'''  it("unpoisons the asyncio running-loop flag before EVERY launch attempt", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const unpoisonCalls = all(boot, "_unpoison_asyncio()");
    expect(unpoisonCalls.length).toBeGreaterThanOrEqual(3);
    const lpAt = boot.indexOf("pw.chromium.connect_over_cdp(LIGHTPANDA_CDP)");
    const patchAt = boot.indexOf("from patchright.sync_api import sync_playwright as pr_sync");
    const fallbackStartAt = boot.indexOf("pw = sync_playwright().start()");
    expect(lpAt).toBeGreaterThan(-1);
    expect(patchAt).toBeGreaterThan(lpAt);
    // One call BEFORE the first (lightpanda) attempt…
    expect(unpoisonCalls[0]!).toBeLessThan(lpAt);
    // …one between the lightpanda failure and the patchright start…
    const between = unpoisonCalls.find((i) => i > lpAt && i < patchAt);
    expect(between).toBeDefined();
    // …and the fallback's own except path unpoisons after a failed stop.
    const fallbackExceptAt = boot.indexOf("except Exception as e:", fallbackStartAt);
    expect(fallbackExceptAt).toBeGreaterThan(-1);
    const afterFallback = unpoisonCalls.find((i) => i > fallbackExceptAt);
    expect(afterFallback).toBeDefined();
  });''',
'''  it("unpoisons the asyncio running-loop flag before EVERY launch attempt", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const unpoisonCalls = all(boot, "_unpoison_asyncio()");
    expect(unpoisonCalls.length).toBeGreaterThanOrEqual(2);
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(cloakAt).toBeGreaterThan(-1);
    // One call BEFORE the cloak attempt…
    expect(unpoisonCalls[0]!).toBeLessThan(cloakAt);
    // …and the cloak except path unpoisons (the single engine has no
    // fallback rung — a failed launch raises BootFailure).
    const cloakExceptAt = boot.indexOf("except Exception as e:", cloakAt);
    expect(cloakExceptAt).toBeGreaterThan(-1);
    const afterExcept = unpoisonCalls.find((i) => i > cloakExceptAt);
    expect(afterExcept).toBeDefined();
  });''',
"unpoison-order test")

# ── 3. boot.sh events test: drop lightpanda/patchright/chromium asserts ─
repl(DT,
'''  it("emits structured download events and pre-fetches the binaries", () => {
    expect(BOOT).toContain("BROWSER_DOWNLOAD_START");
    expect(BOOT).toContain("BROWSER_DOWNLOAD_COMPLETE");
    expect(BOOT).toContain("BROWSER_BINARY_CACHED");
    expect(BOOT).toContain("pkg.lightpanda.io/install.sh");
    expect(BOOT).toContain("patchright install chromium");
    expect(BOOT).toContain("playwright install chromium");
  });''',
'''  it("emits structured download events and pre-fetches the cloak binary", () => {
    expect(BOOT).toContain("BROWSER_DOWNLOAD_START");
    expect(BOOT).toContain("BROWSER_DOWNLOAD_COMPLETE");
    expect(BOOT).toContain("BROWSER_BINARY_CACHED");
    // Single engine (Task 63): only cloakbrowser's binary is pre-fetched —
    // the lightpanda/patchright/stock-chromium fetchers are gone.
    expect(BOOT).toContain("from cloakbrowser import ensure_binary; ensure_binary()");
    expect(BOOT).not.toContain("pkg.lightpanda.io");
    expect(BOOT).not.toContain("patchright install chromium");
    expect(BOOT).not.toContain("playwright install chromium");
  });''',
"boot.sh events test")

# ── 4. the whole engine-ladder describe → single-engine describe ───────
old_ladder = '''// ENGINE LADDER (Task 58, 2026-11-29 — KEYLESS, cloak REMOVED): Lightpanda
// PRIMARY (DOM+JS engine for AI agents, no visual rendering), then the
// stealth Chromium rungs: patchright (free patched Playwright), stock
// Chromium last. NO license key, NO API key anywhere in the ladder.
// ─────────────────────────────────────────────────────────────────────────────
describe("browser-driver engine ladder (lightpanda → patchright → chromium, ALL keyless)", () => {
  it("boot_browser tries the engines in ladder ORDER", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const lpAt = boot.indexOf("pw.chromium.connect_over_cdp(LIGHTPANDA_CDP)");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    const patchAt = boot.indexOf("from patchright.sync_api import sync_playwright as pr_sync");
    const stockAt = boot.indexOf("attempt 3: stock Playwright Chromium");
    expect(lpAt).toBeGreaterThan(-1);
    expect(cloakAt).toBeGreaterThan(-1);
    expect(patchAt).toBeGreaterThan(-1);
    expect(stockAt).toBeGreaterThan(-1);
    // Lightpanda FIRST, cloak (keyless stealth) second, patchright third,
    // stock last.
    expect(lpAt).toBeLessThan(cloakAt);
    expect(cloakAt).toBeLessThan(patchAt);
    expect(patchAt).toBeLessThan(stockAt);
  });

  it("cloakbrowser rung: pinned 0.6.5 ONLY + OPTIONAL user key (Task 60)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    // The rung imports and launches…
    expect(boot).toContain("from cloakbrowser import launch_persistent_context as cb_launch");
    // …enforces the PINNED VERSION — a warm sandbox carrying 0.7.x (the
    // sleep-patching, key-mandatory line) must fall through, never launch.
    expect(boot).toContain('_cb.__version__ != "0.6.5"');
    // OPTIONAL KEY (Task 60): the user's key, when set in Settings → API
    // keys, unlocks the LATEST Pro binary; when unset, the keyless free
    // binary runs. The key path is additive — never required.
    expect(boot).toContain('os.environ.get("CLOAKBROWSER_LICENSE_KEY", "").strip()');
    expect(boot).toContain('_cb_kwargs["license_key"] = _cb_key');
    // humanize=True is SAFE on 0.6.5 (verified live: no time.sleep patch —
    // that was 0.7.x-only) and geoip coherence is on.
    expect(boot).toContain("humanize=True");
    expect(boot).toContain("geoip=True");
  });

  it("runtime names identify the actual engine (lightpanda / patchright / chromium)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    expect(boot).toContain('runtime = "lightpanda"');
    expect(boot).toContain('runtime = "patchright"');
    expect(boot).toContain('runtime = "chromium"');
    // READY bookkeeping is shared: _mark_ready(rt) emits BROWSER_READY with
    // the engine's runtime name, and every rung routes through it.
    const markFnAt = boot.indexOf("def _mark_ready(rt):");
    expect(markFnAt).toBeGreaterThan(-1);
    const marks = all(boot, "_mark_ready(");
    expect(marks.length).toBeGreaterThanOrEqual(4); // def + 3 call sites
    // The mark emits with the EXACT runtime string passed in.
    expect(boot).toContain('event("BROWSER_READY", runtime=rt, headed=HEADED)');
  });'''
new_ladder = '''// SINGLE ENGINE (Task 63, 2026-11-29 — user directive): cloakbrowser 0.6.5
// ONLY — keyless free stealth Chromium v146 by default, latest Pro binary
// when CLOAKBROWSER_LICENSE_KEY is set. The lightpanda rung (its 300s
// curl|bash installer was the 4-5 min browser-tool latency), patchright
// and stock-chromium fallbacks are REMOVED.
// ─────────────────────────────────────────────────────────────────────────────
describe("browser-driver single engine (cloakbrowser 0.6.5, Task 63)", () => {
  it("boot_browser launches cloakbrowser ONLY — no ladder, no fallback rungs", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(cloakAt).toBeGreaterThan(-1);
    // The removed rungs must NOT reappear…
    expect(boot).not.toContain("LIGHTPANDA_CDP");
    expect(boot).not.toContain("patchright");
    expect(boot).not.toContain("attempt 3: stock Playwright Chromium");
    // …and a failed cloak launch is a hard BootFailure (single engine: no
    // silent substitution — the driver exits, the next command retries).
    const cloakExceptAt = boot.indexOf("except Exception as e:", cloakAt);
    const bootFailAt = boot.indexOf("raise BootFailure(boot_error)", cloakExceptAt);
    expect(bootFailAt).toBeGreaterThan(-1);
  });

  it("cloakbrowser engine: pinned 0.6.5 ONLY + OPTIONAL user key (Task 60)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    // The engine imports and launches…
    expect(boot).toContain("from cloakbrowser import launch_persistent_context as cb_launch");
    // …enforces the PINNED VERSION — a warm sandbox carrying 0.7.x (the
    // sleep-patching, key-mandatory line) must fail the boot, never launch.
    expect(boot).toContain('_cb.__version__ != "0.6.5"');
    // OPTIONAL KEY (Task 60): the user's key, when set in Settings → API
    // keys, unlocks the LATEST Pro binary; when unset, the keyless free
    // binary runs. The key path is additive — never required.
    expect(boot).toContain('os.environ.get("CLOAKBROWSER_LICENSE_KEY", "").strip()');
    expect(boot).toContain('_cb_kwargs["license_key"] = _cb_key');
    // humanize=True is SAFE on 0.6.5 (verified live: no time.sleep patch —
    // that was 0.7.x-only) and geoip coherence is on.
    expect(boot).toContain("humanize=True");
    expect(boot).toContain("geoip=True");
  });

  it("the runtime name identifies the engine (cloakbrowser)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    expect(boot).toContain('runtime = "cloakbrowser"');
    // READY bookkeeping: _mark_ready(rt) emits BROWSER_READY with the
    // engine's runtime name — the single call site routes through it.
    const markFnAt = boot.indexOf("def _mark_ready(rt):");
    expect(markFnAt).toBeGreaterThan(-1);
    const marks = all(boot, "_mark_ready(");
    expect(marks.length).toBeGreaterThanOrEqual(2); // def + call site
    // The mark emits with the EXACT runtime string passed in.
    expect(boot).toContain('event("BROWSER_READY", runtime=rt, headed=HEADED)');
  });'''
repl(DT, old_ladder, new_ladder, "engine-ladder describe → single engine")

# ── 5. patchright self-install test → PREBOOT_BUDGET pin ───────────────
repl(DT,
'''  it("the patchright rung self-installs its binary when missing (like stock chromium)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const patchSection = boot.slice(
      boot.indexOf("attempt 2: patchright"),
      boot.indexOf("attempt 3: stock Playwright"),
    );
    expect(patchSection).toContain('"-m", "patchright", "install", "chromium"');
    // A failed patchright rung STOPs its playwright instance (never leaks).
    expect(patchSection).toContain("pw.stop()");
  });''',
'''  it("the preboot budget is sized for a LAUNCH, not a download (Task 63 latency fix)", () => {
    // The ~200 MB binary pre-fetch lives in boot.sh; the lightpanda 300s
    // installer is gone. The preboot watchdog budget must stay a LAUNCH
    // budget (120s) — a 300s value would reintroduce the 4-5 min stall.
    expect(SRC).toContain("PREBOOT_BUDGET = 120");
  });''',
"patchright self-install → preboot budget pin")

# ── 6. prefetch-order test → single fetcher ────────────────────────────
repl(DT,
'''  it("pre-fetches the patchright stealth binary FIRST, then lightpanda, then stock", () => {
    const patchFetchAt = BOOT.indexOf("-m patchright install chromium");
    const lpFetchAt = BOOT.indexOf("pkg.lightpanda.io/install.sh");
    const stockFetchAt = BOOT.indexOf("-m playwright install chromium");
    expect(patchFetchAt).toBeGreaterThan(-1);
    expect(lpFetchAt).toBeGreaterThan(-1);
    expect(stockFetchAt).toBeGreaterThan(-1);
    expect(patchFetchAt).toBeLessThan(stockFetchAt);
    // The lightpanda pre-fetch is skipped when the binary already exists
    // (idempotent — never re-download what is cached).
    expect(BOOT).toContain('.local/bin/lightpanda" ]');
  });''',
'''  it("pre-fetches ONLY the cloakbrowser binary (single engine)", () => {
    expect(BOOT).toContain("ensure_binary(); ensure_binary()");
    expect(BOOT).not.toContain("pkg.lightpanda.io");
    expect(BOOT).not.toContain("-m patchright install chromium");
    expect(BOOT).not.toContain("-m playwright install chromium");
  });''',
"prefetch-order → single fetcher")

print("part A done (driver tests)")
