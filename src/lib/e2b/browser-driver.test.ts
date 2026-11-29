/**
 * Browser-driver regression tests (CloakBrowser + E2B reimplementation,
 * 2026-11-01).
 *
 * Layer 1 — the ORIGINAL boot-hardening suite (the "Sync API inside the
 * asyncio loop" live incident): a leaked Playwright Sync instance parks its
 * dispatcher greenlet inside loop.run_until_complete() and leaves the owning
 * thread's running-loop flag set FOREVER. These pin the four layers of that
 * fix (unpoison before every attempt / stop the fallback's pw / clear stale
 * profile locks / BootFailure → reply → exit).
 *
 * Layer 2 — the REIMPLEMENTATION invariants (the "runs forever, no output"
 * incident): the per-action watchdog, the structured event log, the
 * guaranteed-output contract, and the full PRD action surface.
 *
 * Plus a LIVE python3 repro (skipped when python3/playwright are absent)
 * that exercises the driver's actual `_unpoison_asyncio` source.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BROWSER_DRIVER_PY_SOURCE, BROWSER_DRIVER_VERSION, BROWSER_BOOT_SH_SOURCE } from "./browser-driver";

const SRC = BROWSER_DRIVER_PY_SOURCE;
const BOOT = BROWSER_BOOT_SH_SOURCE;

/** All occurrence indexes of a literal substring. */
function all(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = haystack.indexOf(needle, i + needle.length);
  }
  return out;
}

function section(startMarker: string, endMarker: string): string {
  const s = SRC.indexOf(startMarker);
  expect(s, `${startMarker} not found`).toBeGreaterThan(-1);
  const e = SRC.indexOf(endMarker, s);
  expect(e, `${endMarker} not found after ${startMarker}`).toBeGreaterThan(s);
  return SRC.slice(s, e);
}

describe("browser-driver boot hardening (asyncio poisoning fix)", () => {
  it("the embedded Python has no backticks / ${ (packaging constraint)", () => {
    expect(SRC).not.toContain("`");
    expect(SRC).not.toContain("${");
  });

  it("the version stamp is interpolated into the driver source", () => {
    expect(SRC).toContain(`DRIVER_VERSION = "${BROWSER_DRIVER_VERSION}"`);
  });

  it("clears stale Chromium profile Singleton locks before launching", () => {
    expect(SRC).toContain("def _clear_stale_profile_locks");
    expect(SRC).toContain("SingletonLock");
    const boot = section("def boot_browser", "def ensure_pages");
    const locksAt = boot.indexOf("_clear_stale_profile_locks()");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(locksAt).toBeGreaterThan(-1);
    expect(cloakAt).toBeGreaterThan(-1);
    // Locks are cleared BEFORE the cloak launch attempt.
    expect(locksAt).toBeLessThan(cloakAt);
  });

  it("unpoisons the asyncio running-loop flag before EVERY launch attempt", () => {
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
  });

  it("the cloak launch failure path unpoisons the thread (never leaks a loop flag)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    const cloakExceptAt = boot.indexOf("except Exception as e:", cloakAt);
    expect(cloakExceptAt).toBeGreaterThan(-1);
    // The failure path unpoisons AND raises BootFailure (single engine:
    // no fallback rung — the driver exits, the next command retries).
    const unpoisonAt = boot.indexOf("_unpoison_asyncio()", cloakExceptAt);
    expect(unpoisonAt).toBeGreaterThan(-1);
    expect(boot.indexOf("raise BootFailure(boot_error)", cloakExceptAt)).toBeGreaterThan(-1);
  });

  it("a total boot failure raises BootFailure and the driver exits AFTER writing the reply", () => {
    expect(SRC).toContain("class BootFailure(RuntimeError)");
    const boot = section("def boot_browser", "def ensure_pages");
    expect(boot).toContain("raise BootFailure(boot_error)");
    const mainFn = section("def main():", 'if __name__ == "__main__":');
    const bootFailCatch = mainFn.indexOf("except BootFailure as e:");
    const genericCatch = mainFn.indexOf("except Exception as e:", bootFailCatch);
    expect(bootFailCatch).toBeGreaterThan(-1);
    // BootFailure is caught BEFORE the generic Exception handler.
    expect(genericCatch).toBeGreaterThan(bootFailCatch);
    // The reply is written (atomically) BEFORE the exit.
    const resWriteAt = mainFn.indexOf("_write_json_atomic(res_path, result)");
    const exitAt = mainFn.indexOf("os._exit(1)");
    expect(resWriteAt).toBeGreaterThan(-1);
    expect(exitAt).toBeGreaterThan(resWriteAt);
    // The exit is gated on the boot-failure flag OR recurrent dead-loop
    // poisoning (normal actions keep the driver alive) — and the flag is
    // initialized for EVERY command path.
    expect(mainFn).toContain("if boot_failed or dead_loop_hits >= 2:");
    expect(mainFn).toContain("boot_failed = False");
    // The reported error is marked recoverable so the model retries.
    expect(mainFn).toContain('"browser_startup_failed"');
  });

  it("do_close fully tears down (stops pw) so a close→reboot cannot poison the thread", () => {
    const doClose = section("def do_close(cmd):", "HANDLERS = {");
    expect(doClose).toContain("_reset_browser_state()");
  });

  it("a dead context (sandbox resume) is detected and rebuilt instead of erroring forever", () => {
    expect(SRC).toContain("def _context_alive");
    const boot = section("def boot_browser", "def ensure_pages");
    expect(boot).toContain("_context_alive()");
    expect(boot).toContain("_reset_browser_state()");
  });
});

describe("browser-driver watchdog (infinite-execution elimination)", () => {
  it("arms a per-command watchdog with an action budget and disarms after the handler", () => {
    const mainFn = section("def main():", 'if __name__ == "__main__":');
    expect(mainFn).toContain("_arm_watchdog(cid, action, budget)");
    // Disarmed in the FINALLY path of preboot AND right after the handler.
    expect(all(SRC, "_disarm_watchdog()").length).toBeGreaterThanOrEqual(2);
  });

  it("the watchdog kills the wedged browser AND answers the client itself", () => {
    const wd = section("def watchdog_loop", "def _sweep_stale_results");
    // Kill the browser to unblock ANY stuck Playwright call…
    expect(wd).toContain("_kill_browser_processes(");
    // …and after the grace window, write the timeout reply for the client.
    expect(wd).toContain('_write_json_atomic(res_path, payload)');
    expect(wd).toContain('"timeout"');
    expect(wd).toContain('WATCHDOG["answered"].add(cid)');
  });

  it("a wedged PREBOOT writes .boot-failed and exits the driver (never hangs .ready)", () => {
    const wd = section("def watchdog_loop", "def _sweep_stale_results");
    expect(wd).toContain('cid == "preboot"');
    expect(wd).toContain("BOOT_FAIL_PATH");
    const mainFn = section("def main():", 'if __name__ == "__main__":');
    expect(mainFn).toContain('_arm_watchdog("preboot", "preboot", PREBOOT_BUDGET)');
  });

  it("every action has a budget (PRD §6: configurable, no indefinite waits)", () => {
    const budgets = section("ACTION_BUDGETS = {", "DEFAULT_ACTION_BUDGET");
    for (const a of ["navigate", "screenshot", "snapshot", "click", "type", "scroll", "extract_text", "inspect", "wait", "back", "forward", "close"]) {
      expect(budgets).toContain(`"${a}"`);
    }
    expect(SRC).toContain("budget = ACTION_BUDGETS.get(action, DEFAULT_ACTION_BUDGET)");
  });

  it("the loop never overwrites a watchdog answer (exactly-one-reply discipline)", () => {
    const mainFn = section("def main():", 'if __name__ == "__main__":');
    expect(mainFn).toContain('answered = cid in WATCHDOG["answered"]');
    expect(mainFn).toContain("if not answered:");
  });
});

describe("browser-driver guaranteed output + structured events (PRD §5/§11)", () => {
  it("errors carry a readable output line — never an empty failure payload", () => {
    const errFn = section("def err_payload", "# ── Element targeting");
    expect(errFn).toContain('"output"');
  });

  it("every handler result is stamped with action + durationMs", () => {
    const mainFn = section("def main():", 'if __name__ == "__main__":');
    expect(mainFn).toContain('result.setdefault("durationMs", duration_ms)');
    expect(mainFn).toContain('result.setdefault("action", action)');
  });

  it("replies are written atomically (torn-file immunity loop vs watchdog)", () => {
    expect(SRC).toContain("def _write_json_atomic");
    const fn = section("def _write_json_atomic", "def watchdog_loop");
    expect(fn).toContain("os.replace(tmp, path)");
  });

  it("structured lifecycle events are logged for every transition", () => {
    expect(SRC).toContain("def event(");
    expect(SRC).toContain('EVENTS = os.path.join(DIR, "events.jsonl")');
    for (const ev of [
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
    expect(BOOT).toContain("BROWSER_DOWNLOAD_COMPLETE");
  });

  it("the full PRD action surface is registered (plus compat aliases)", () => {
    const handlers = section("HANDLERS = {", "# ── PER-ACTION WATCHDOG");
    for (const a of [
      "navigate", "screenshot", "snapshot", "click", "type", "scroll",
      "extract_text", "inspect", "wait", "back", "forward", "close",
      // compat aliases — old conversations keep working
      "read", "get_page", "get_elements", "press", "evaluate", "select",
      "upload", "download", "new_tab", "switch_tab", "close_tab",
      "go_back", "go_forward", "reload", "refresh", "screen_record",
    ]) {
      expect(handlers).toContain(`"${a}"`);
    }
    // snapshot is a REAL handler now (it was removed 2026-10-21 and
    // re-added by this reimplementation).
    expect(SRC).toContain("def do_snapshot");
    expect(SRC).toContain("def do_extract_text");
    // No stale "snapshot no longer exists" redirect may remain.
    expect(SRC).not.toContain("The snapshot action no longer exists");
  });
});

describe("browser-driver remember_page (KB auto-ingest, 2026-11-05)", () => {
  it("do_remember_page captures title/url/40k text + the nav log", () => {
    const fn = section("def do_remember_page(cmd):", "def do_snapshot(cmd):");
    // settle the challenge first (the read path), like extract_text
    expect(fn.indexOf("_settle_challenge")).toBeLessThan(fn.indexOf("document.body"));
    // generous budget — far beyond the read excerpt budgets
    expect(fn).toContain("limit = 40000");
    // the capture payload carries the browse history for KB ingestion
    expect(fn).toContain('"navLog": list(nav_log)');
    expect(fn).toContain('"title"');
    expect(fn).toContain('"text"');
    // honest stuck-challenge warning, same as extract_text
    expect(fn).toContain("the text is the interstitial, NOT the content");
  });

  it("every successful navigate appends to the nav log (browse history)", () => {
    const fn = section("def do_navigate(cmd):", "def do_click(cmd):");
    expect(fn).toContain('nav_log.append({"url": p.url, "title": title, "ts":');
    // the log is bounded
    expect(fn).toContain("del nav_log[:-NAV_LOG_MAX]");
    expect(SRC).toContain("NAV_LOG_MAX = 120");
  });

  it("remember_page is handler-registered and budgeted", () => {
    const handlers = section("HANDLERS = {", "# ── PER-ACTION WATCHDOG");
    expect(handlers).toContain('"remember_page": do_remember_page');
    const budgets = section("ACTION_BUDGETS = {", "DEFAULT_ACTION_BUDGET");
    expect(budgets).toContain('"remember_page": 40');
  });
});

describe("browser-driver boot.sh (creation-time parallel prepare)", () => {
  it("is valid bash with no backticks (command substitution uses $(…))", () => {
    expect(BOOT).toContain("#!/bin/bash");
    expect(BOOT).not.toContain("`");
    // NOTE: ${flags:-default} bash parameter expansion is LEGITIMATE here —
    // the no-"${" packaging constraint applies to the PYTHON source only
    // (String.raw template); boot.sh is a normal template literal where
    // every $ is escaped as \$.
  });

  it("is idempotent — a second kick waits on the .boot-lock instead of double-booting", () => {
    expect(BOOT).toContain(".boot-lock");
    expect(BOOT).toContain("another boot is already running");
  });

  it("emits structured download events and pre-fetches the cloak binary", () => {
    expect(BOOT).toContain("BROWSER_DOWNLOAD_START");
    expect(BOOT).toContain("BROWSER_DOWNLOAD_COMPLETE");
    expect(BOOT).toContain("BROWSER_BINARY_CACHED");
    // Single engine (Task 63): only cloakbrowser's binary is pre-fetched —
    // the lightpanda/patchright/stock-chromium fetchers are gone.
    expect(BOOT).toContain("from cloakbrowser import ensure_binary; ensure_binary()");
    expect(BOOT).not.toContain("pkg.lightpanda.io");
    expect(BOOT).not.toContain("patchright install chromium");
    expect(BOOT).not.toContain("playwright install chromium");
  });

  it("writes the .preboot marker so .ready means 'browser usable'", () => {
    expect(BOOT).toContain(": > .preboot");
  });
});

// ---------------------------------------------------------------------------
// LIVE repro — runs the driver's ACTUAL _unpoison_asyncio source under a
// real playwright install. Skipped when python3 or playwright is missing.
// ---------------------------------------------------------------------------

const PY = `import asyncio as _asyncio, re, sys
src = open(sys.argv[1], "r", encoding="utf-8").read()
m = re.search(r"def _unpoison_asyncio\\(\\):.*?(?=\\ndef |\\nclass )", src, re.S)
if not m:
    print("EXTRACT:FAIL"); sys.exit(1)
# The driver's module-level "import asyncio" is NOT part of the extracted
# function — provide it, or _unpoison_asyncio's NameError gets swallowed
# by its own except:pass and the test would no-op.
ns = {"asyncio": _asyncio}
exec(m.group(0), ns)
unpoison = ns["_unpoison_asyncio"]
from playwright.sync_api import sync_playwright
# 1. start + leak (what a failed launch did pre-fix)
try:
    pw1 = sync_playwright().start()
    print("A start OK")
except Exception as e:
    print("A FAIL", str(e)[:80]); sys.exit(1)
# 2. second start in the same thread -> the live incident's error
try:
    sync_playwright().start()
    print("B NOT-POISONED")
except Exception as e:
    print("B POISONED:", "asyncio loop" in str(e))
# 3. the driver's unpoison + a fresh start -> must succeed
unpoison()
try:
    pw3 = sync_playwright().start()
    pw3.stop()
    print("C UNPOISONED-OK")
except Exception as e:
    print("C FAIL", str(e)[:80]); sys.exit(1)
`;

function probe(cmd: string[]): boolean {
  try {
    execFileSync(cmd[0]!, cmd.slice(1), { timeout: 30_000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const hasPython = probe(["python3", "--version"]);
const hasPlaywright = hasPython && probe(["python3", "-c", "import playwright"]);

describe("browser-driver Cloudflare challenge settle (the 'Just a moment' incident)", () => {
  it("detects the interstitial by title + full-page selectors — a bare embedded .cf-turnstile widget is NOT a challenge", () => {
    expect(SRC).toContain("CF_TITLE_MARKERS");
    expect(SRC).toContain("CF_SELECTORS");
    expect(SRC).toContain("CF_IFRAME_SEL");
    const markers = section("CF_TITLE_MARKERS = (", ")");
    expect(markers).toContain('"just a moment"');
    expect(markers).not.toContain("cf-turnstile");
    const selectors = section("CF_SELECTORS = (", ")");
    expect(selectors).toContain('"#challenge-running"');
    expect(selectors).not.toContain("cf-turnstile");
  });

  it("navigate settles AFTER goto; reads settle BEFORE extracting text", () => {
    const nav = section("def do_navigate", "def do_click");
    const gotoAt = nav.indexOf("p.goto(url");
    const settleAt = nav.indexOf("_settle_challenge(p,");
    expect(gotoAt).toBeGreaterThan(-1);
    expect(settleAt).toBeGreaterThan(gotoAt);

    const read = section("def do_get_page", "def do_read");
    const rSettleAt = read.indexOf("_settle_challenge(p,");
    const rEvalAt = read.indexOf("document.body");
    expect(rSettleAt).toBeGreaterThan(-1);
    expect(rSettleAt).toBeLessThan(rEvalAt);

    const ex = section("def do_extract_text", "def do_snapshot");
    const eSettleAt = ex.indexOf("_settle_challenge(p,");
    const eEvalAt = ex.indexOf("document.body");
    expect(eSettleAt).toBeGreaterThan(-1);
    expect(eSettleAt).toBeLessThan(eEvalAt);
  });

  it("Turnstile clicks are humanized locator clicks AND bounded", () => {
    expect(SRC).toContain("MAX_TURNSTILE_CLICKS = 2");
    const settle = section("def _settle_challenge", "def do_navigate");
    expect(settle).toContain("clicks < MAX_TURNSTILE_CLICKS");
    const turnstile = section("def _click_turnstile", "def _settle_challenge");
    expect(turnstile).toContain(".first.click(timeout=4000)");
  });

  it("settle budgets are env-tunable and capped so goto + settle fits the watchdog budget", () => {
    const nav = section("def do_navigate", "def do_click");
    expect(nav).toContain('_env_int("ONYX_CF_SETTLE_MS", 18000, 30000)');
    expect(SRC).toContain('_env_int("ONYX_CF_SETTLE_READ_MS", 8000, 12000)');
    const budgets = section("ACTION_BUDGETS = {", "DEFAULT_ACTION_BUDGET");
    expect(budgets).toContain('"navigate": 80'); // 45 s goto + 30 s settle cap
    expect(budgets).toContain('"extract_text": 40');
    expect(budgets).toContain('"read": 40');
    expect(budgets).toContain('"get_page": 40'); // 12 s settle cap + extraction
  });

  it("the reply carries an honest challenge status, never a silent interstitial", () => {
    const nav = section("def do_navigate", "def do_click");
    expect(nav).toContain('out["challenge"] = status');
    expect(nav).toContain("cleared_after_click");
    expect(nav).toContain("STILL on a Cloudflare challenge");
    const read = section("def do_get_page", "def do_read");
    expect(read).toContain('"challenge": status');
    expect(read).toContain("the interstitial, NOT the content");
    const ex = section("def do_extract_text", "def do_snapshot");
    expect(ex).toContain('"challenge": status');
  });
});

describe("browser-driver target resolution (the arena.ai 'e19' + stringified-JSON incident)", () => {
  it("resolves BARE inspect refs — 'e19' routes to the ref map, not a CSS tag selector", () => {
    const resolve = section("def resolve_target", "def target_label");
    expect(resolve).toContain('if t.startswith("ref="):');
    // The bare-ref branch: e + digits, BEFORE the CSS fallthrough.
    const bareAt = resolve.indexOf('t[0] == "e" and t[1:].isdigit()');
    const cssFallAt = resolve.indexOf('if t.startswith("xpath=")');
    expect(bareAt).toBeGreaterThan(-1);
    expect(cssFallAt).toBeGreaterThan(bareAt);
    expect(resolve).toContain("_ref_locator(page, t)");
  });

  it("parses stringified JSON object targets instead of feeding them to CSS", () => {
    const resolve = section("def resolve_target", "def target_label");
    expect(resolve).toContain('t.startswith("{") and t.endswith("}")');
    expect(resolve).toContain("json.loads(t)");
    expect(resolve).toContain("return resolve_target(page, parsed)");
    // The JSON branch must sit BEFORE the selector fallthrough.
    const jsonAt = resolve.indexOf('t.startswith("{")');
    const cssFallAt = resolve.indexOf('if t.startswith("xpath=")');
    expect(jsonAt).toBeGreaterThan(-1);
    expect(jsonAt).toBeLessThan(cssFallAt);
  });

  it("all three ref forms share _ref_locator, whose error lists the live valid refs", () => {
    const refLoc = section("def _ref_locator", "def resolve_target");
    expect(refLoc).toContain("ref_map.get(rid)");
    expect(refLoc).toContain("Call inspect/get_elements again");
    expect(refLoc).toContain("sorted(ref_map.keys())");
    const resolve = section("def resolve_target", "def target_label");
    // ref=e12 (string), e12 (bare), {"ref": "e12"} (object) — one resolver.
    expect(resolve.match(/_ref_locator\(/g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe.skipIf(!hasPython || !hasPlaywright)(
  "live repro: leaked sync_playwright poisons the thread; the driver's _unpoison_asyncio fixes it",
  () => {
    it(
      "start → leak → poisoned start fails → _unpoison_asyncio → start OK",
      { timeout: 60_000 },
      () => {
        const dir = mkdtempSync(join(tmpdir(), "onyx-driver-"));
        try {
          const driverPy = join(dir, "driver.py");
          const reproPy = join(dir, "repro.py");
          writeFileSync(driverPy, SRC);
          writeFileSync(reproPy, PY);
          const out = execFileSync("python3", [reproPy, driverPy], {
            timeout: 55_000,
            encoding: "utf8",
          });
          expect(out).toContain("A start OK");
          // The poisoned start must reproduce the live incident's error…
          expect(out).toContain("B POISONED: True");
          // …and the driver's actual function must clear it.
          expect(out).toContain("C UNPOISONED-OK");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// SINGLE ENGINE (Task 63, 2026-11-29 — user directive): cloakbrowser 0.6.5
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
    // The removed rungs must NOT reappear as CODE (Task-63 comments may
    // name them historically)…
    expect(boot).not.toContain("LIGHTPANDA_CDP");
    expect(boot).not.toContain("pr_sync");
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
  });

  it("the poisoned-process exit: 2+ dead-loop hits end the driver (fresh process next)", () => {
    // The counter increments on every dead-loop detection…
    expect(SRC).toContain("dead_loop_hits += 1");
    // …the exit gate covers poisoning (not just boot failure)…
    expect(SRC).toContain("if boot_failed or dead_loop_hits >= 2:");
    expect(SRC).toContain("recurrent dead-loop poisoning");
    // …and the exit is a hard process exit (never serve from a poisoned
    // interpreter) with a structured event for the forensics trail.
    expect(SRC).toContain('event("BROWSER_DRIVER_EXIT", reason=why, hits=dead_loop_hits)');
    expect(SRC).toMatch(/os\._exit\(1\)/);
  });

  it("structured events carry thread + engine diagnostics (PRD §8)", () => {
    expect(SRC).toContain("threading.current_thread().name");
    expect(SRC).toContain('row["engine"] = runtime');
  });

  it("get_url action (PRD §5): registered, budgeted, structured reply", () => {
    expect(SRC).toContain("def do_get_url");
    expect(SRC).toContain('"get_url": do_get_url');
    const fn = section("def do_get_url", "def do_close");
    expect(fn).toContain('"url"');
    expect(fn).toContain('"title"');
  });

  it("the preboot budget is sized for a LAUNCH, not a download (Task 63 latency fix)", () => {
    // The ~200 MB binary pre-fetch lives in boot.sh; the lightpanda 300s
    // installer is gone. The preboot watchdog budget must stay a LAUNCH
    // budget (120s) — a 300s value would reintroduce the 4-5 min stall.
    expect(SRC).toContain("PREBOOT_BUDGET = 120");
  });

  it("humanized typing still prefers press_sequentially (all engines support it)", () => {
    expect(SRC).toContain("press_sequentially");
  });
});

describe("browser-driver boot.sh engine install (cloak-only, Task 63)", () => {
  it("boot.sh: version-ENFORCED install + quarantine + py<3.14 (Task 60)", () => {
    expect(BOOT).toContain("cloakbrowser[geoip]==0.6.5");
    expect(BOOT).not.toContain("patchright==1.64.4");
    // The <1.65 ceiling is REQUIRED: cloak 0.6.5 imports
    // playwright._impl._js_handle, removed in playwright 1.65 (verified
    // live: imports OK on 1.64.1, ModuleNotFoundError on 1.65.2).
    expect(BOOT).toContain("playwright>=1.53,<1.65");
    // VERSION-ENFORCED PROBE: the warm-sandbox recurrence (0.7.3 passing a
    // plain import probe) is dead — the probe now checks the VERSION.
    expect(BOOT).toContain("cloakbrowser.__version__ == '0.6.5'");
    expect(BOOT).toContain("(1, 65)");
    // TASK-61 REGRESSION PIN: playwright exposes NO module-level
    // __version__ (AttributeError — the browser_startup_failed the user
    // hit); the probe must read importlib.metadata instead.
    expect(BOOT).not.toContain("playwright.__version__");
    expect(BOOT).toContain("importlib.metadata.version('playwright')");
    // a MISSING playwright must read as probe-failure (exit 1), never a
    // traceback crash
    expect(BOOT).toContain("except Exception: sys.exit(1)");
    // LICENSE-FILE QUARANTINE: a stale Task-56-era ~/.cloakbrowser/
    // license.key is moved aside when no env key is set (0.6.5 refuses to
    // downgrade a supplied-but-rejected key — the file must not leak in).
    expect(BOOT).toContain("license.key.quarantined");
    // PY3.14 GUARD: prefer an interpreter older than 3.14 (Python 3.14
    // changed asyncio internals; Playwright sync API predates it).
    expect(BOOT).toContain("sys.version_info < (3, 14)");
  });

  it("pre-fetches ONLY the cloakbrowser binary (single engine)", () => {
    expect(BOOT).toContain("from cloakbrowser import ensure_binary; ensure_binary()");
    expect(BOOT).not.toContain("pkg.lightpanda.io");
    expect(BOOT).not.toContain("-m patchright install chromium");
    expect(BOOT).not.toContain("-m playwright install chromium");
  });

  it("runtime probe demands the pinned versions exactly", () => {
    expect(BOOT).toContain("import cloakbrowser");
    // Single engine (Task 63): patchright is not installed or probed.
    expect(BOOT).not.toContain("import patchright");
    // version assertions in BOTH the warm probe and the post-install probe
    const n = (BOOT.match(/cloakbrowser.__version__ == '0.6.5'/g) ?? []).length;
    expect(n).toBeGreaterThanOrEqual(2);
    // BOTH probe sites (warm + post-install) use the metadata API
    const m = (BOOT.match(/importlib\.metadata\.version\('playwright'\)/g) ?? []).length;
    expect(m).toBeGreaterThanOrEqual(2);
  });
});

// ── THE 'no running event loop' FIX (Task 51) + PERMANENT RETIREMENT (Task 58) ──
// The historical root cause: cloakbrowser 0.7.3 monkey-patched time.sleep
// (_pumping_sleep → owner._sync) while a humanized context was open; after
// the watchdog SIGKILLed the browser the patch pointed at a dead loop and
// every later sleep raised 'no running event loop'. Task 58 REMOVED
// cloakbrowser entirely (the patch source is gone), but the guards stay
// forever: _safe_sleep routes every poll through a self-healing wrapper,
// the pristine reference is captured at import, and a twice-poisoned
// process exits so a fresh driver takes over.
describe("browser-driver: the 'no running event loop' fix (permanent guards)", () => {
  it("restores the REAL time.sleep when a stale patch is detected", () => {
    expect(SRC).toContain("def _untrack_cloak_sleep_owners");
    // It force-restores the pristine sleep if anything remains patched.
    expect(SRC).toContain("time.sleep = _REAL_SLEEP");
    // …and logs the restoration for the forensics trail.
    expect(SRC).toContain("restored the pristine time.sleep");
  });

  it("captures the OS-level sleep reference before any cloakbrowser import", () => {
    expect(SRC).toContain("_REAL_SLEEP = time.sleep");
    // 0.6.5 has NO sleep patch (verified live — post-SIGKILL sleeps keep
    // working), but the capture ordering is kept as a PERMANENT invariant:
    // if a future cloak/playwright version patches time.sleep again, the
    // pristine reference already exists BEFORE the import can run.
    const captureAt = SRC.indexOf("_REAL_SLEEP = time.sleep");
    const cloakImportAt = SRC.indexOf("from cloakbrowser import");
    expect(captureAt).toBeGreaterThan(-1);
    expect(cloakImportAt).toBeGreaterThan(captureAt);
  });

  it("_reset_browser_state clears BOTH hazards (sleep patch + loop flag)", () => {
    const fn = section("def _reset_browser_state", "def _display_alive");
    const untrackAt = fn.indexOf("_untrack_cloak_sleep_owners()");
    const unpoisonAt = fn.indexOf("_unpoison_asyncio()");
    expect(untrackAt).toBeGreaterThan(-1);
    expect(unpoisonAt).toBeGreaterThan(-1);
    // Untrack FIRST (a patched sleep must not survive into the unpoison).
    expect(untrackAt).toBeLessThan(unpoisonAt);
  });

  it("the command loop polls through _safe_sleep (self-healing, retries once)", () => {
    expect(SRC).toContain("def _safe_sleep");
    // The definition retries through the CAPTURED real sleep after
    // restoring — never through the (possibly still-patched) name.
    const fnAt = SRC.indexOf("def _safe_sleep");
    const fn = SRC.slice(fnAt, SRC.indexOf("def boot_browser", fnAt));
    expect(fn).toContain("_untrack_cloak_sleep_owners()");
    expect(fn).toContain("_REAL_SLEEP(seconds)");
    // All short-sleep sites in the command loop route through it (two
    // idle polls + the JSONDecodeError handler), and the error handler
    // too — a poisoned sleep must never fire anywhere in the loop.
    const loop = section("log(\"driver loop started", "if __name__");
    const polls = all(loop, "_safe_sleep(0.3)");
    expect(polls.length).toBe(3);
    expect(loop).toContain("_safe_sleep(0.5)");
    expect(loop).not.toMatch(/[^_a-zA-Z]time\.sleep\(0\.[35]\)/);
  });
});

// ── (REMOVED, Task 58) the cloak-license plumbing describes — the license
// gate, the key persistence, the validate-license gate, license_key= on
// the launch, geoip coherence and the CloakBrowserLicenseError diagnosis
// all tested code that no longer exists: cloakbrowser was removed from
// the execution path (keyless ladder). The 'no running event loop' guards
// it shared a file with live on above and below.

// ── TASK 55: the residual 'no running event loop' + 'profile is already
// in use' browser_startup_failed reports (2026-11-28) ──────────────────────
// Two NEW failure classes the ladder hardening didn't cover:
//   1. DEAD-LOOP AT THE HANDLER BOUNDARY: an action ran against a cloak
//      context whose asyncio loop already died (watchdog kill / crash /
//      sandbox pause). cloak's patched dispatcher raised the RAW asyncio
//      error ('no running event loop' / 'Event loop is closed' / task
//      'attached to a different loop') — which fell into the generic
//      except → playw_err → browser_error with NO recovery: every later
//      command hit the same dead context.
//   2. PROFILE-IN-USE ACROSS RUNGS: locks were cleared ONCE at
//      boot_browser() entry, but each rung spawns/tears down its OWN
//      chrome (a failed cloak launch leaves children mid-teardown when
//      the patchright rung fires), and SIGKILL releases the
//      SingletonSocket asynchronously — the 0.4s settle raced the
//      ProcessSingleton handshake → 'Opening in existing browser session'.
describe("browser-driver: dead-loop recovery at the command boundary (Task 55)", () => {
  it("classifies the dead-loop signature distinctly (_is_dead_loop_error + browser_disconnected)", () => {
    expect(SRC).toContain("def _is_dead_loop_error");
    const fn = section("def _is_dead_loop_error", "def _env_int");
    // All four asyncio death signatures are recognized…
    expect(fn).toContain("no running event loop");
    expect(fn).toContain("event loop is closed");
    expect(fn).toContain("attached to a different loop");
    expect(fn).toContain("event loop is bound");
    // …and playw_err routes them to browser_disconnected BEFORE the
    // generic browser_error bucket.
    const playw = section("def playw_err", "def _is_dead_loop_error");
    expect(playw.indexOf("_is_dead_loop_error")).toBeLessThan(playw.indexOf('"browser_error"'));
    // (playw_err calls the checker FIRST — before the timeout/net checks —
    // so the raw asyncio error can never masquerade as a locator timeout.)
    expect(playw).toContain('"browser_disconnected"');
  });

  it("the command loop RESETS + RETRIES the handler once on the dead-loop signature", () => {
    const loop = section("log(\"driver loop started", "if __name__");
    // Detection in the generic except…
    expect(loop).toContain("except Exception as e:");
    expect(loop).toContain("_is_dead_loop_error(str(e))");
    // …full state reset (drops the dead context, restores the real sleep,
    // clears the poisoned loop flag)…
    expect(loop).toContain("_reset_browser_state()");
    // …ONE same-command retry, with its own BootFailure handling so a
    // failed reboot reports browser_startup_failed (not a crash).
    expect(loop).toContain("dead-loop-retry");
    expect(loop).toContain("BROWSER_ACTION_COMPLETE\", phase=\"dead-loop-retry-recovered");
    expect(loop).toContain("after dead-loop reset");
  });
});

describe("browser-driver: profile-in-use recovery on EVERY engine rung (Task 55)", () => {
  it("reaps orphans with VERIFICATION (kill rounds + poll, not a fixed 0.4s settle)", () => {
    expect(SRC).toContain("def _reap_orphan_chromium(verify_sec=3.0)");
    const fn = section("def _reap_orphan_chromium", "def _is_profile_in_use_error");
    // Kill rounds cover respawning crashpad handlers; the verify poll
    // waits for the OS to actually release the SingletonSocket.
    expect(fn).toContain("for _ in range(6):");
    expect(fn).toMatch(/while time\.time\(\) < deadline/);
    expect(fn).toContain("verified gone");
  });

  it("recognizes Chromium's ProcessSingleton refusal message", () => {
    expect(SRC).toContain("def _is_profile_in_use_error");
    const fn = section("def _is_profile_in_use_error", "def _launch_with_profile_retry");
    expect(fn).toContain("opening in existing browser session");
    expect(fn).toContain("profile is already in use");
    expect(fn).toContain("processsingleton");
  });

  it("EVERY launch site goes through _launch_with_profile_retry (reap+clear before, retry once on refusal)", () => {
    const fn = section("def _launch_with_profile_retry", "def _clear_stale_profile_locks");
    // Reap + lock-clear BEFORE the first attempt and again before the retry…
    expect(fn).toContain("_reap_orphan_chromium()");
    expect(fn).toContain("_clear_stale_profile_locks()");
    expect(fn).toContain("profile-in-use-retry");
    // …and the retry re-raises anything that is NOT the refusal (missing
    // libs must still fall through the ladder).
    expect(fn).toContain("return launch_fn()");
    // ALL launch sites are wrapped (the single cloak engine — lightpanda
    // and its CDP connect are gone): no direct launch_persistent_context
    // call remains outside a lambda passed to the wrapper.
    const wrapped = all(SRC, "_launch_with_profile_retry(").length;
    expect(wrapped).toBeGreaterThanOrEqual(2); // def + cloak call site
    const bare = SRC.split("\n").filter(
      (l) =>
        /launch_persistent_context\(/.test(l) &&
        !/lambda|import|def |launch_fn/.test(l),
    );
    expect(bare).toEqual([]);
  });

  it("boot_browser reaps with verification up front too (before the launch)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    const reapAt = boot.indexOf("_reap_orphan_chromium()");
    const cloakAt = boot.indexOf("from cloakbrowser import launch_persistent_context as cb_launch");
    expect(reapAt).toBeGreaterThan(-1);
    expect(cloakAt).toBeGreaterThan(reapAt);
  });
});

describe("browser-driver: Task 60 — recurrence fix + optional latest-binary key", () => {
  it("boot.sh quarantines a stale license file ONLY when no env key is set", () => {
    // the quarantine is gated on the env var being absent — the user's
    // fresh key must never be moved aside by the stale-file logic
    expect(BOOT).toContain('[ -z "$CLOAKBROWSER_LICENSE_KEY" ]');
    expect(BOOT).toContain("license.key.quarantined");
  });

  it("driver persists the user key to cloak's own 0600 key file when set", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    expect(boot).toContain('keyfile.chmod(0o600)');
    expect(boot).toContain('"license.key"');
  });

  it("an invalid key falls through to patchright (no wedge, no abort)", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    // the license failure lands in the GENERIC except → boot_error +
    // fall-through, never a raise past the rung
    expect(boot).toContain("cloakbrowser launch failed:");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 64 (2026-11-29): the 'geoip2 is required for geoip=True' incident —
// the driver launched cloakbrowser with geoip=True on a sandbox WITHOUT
// the [geoip] extra (bare pip pin), every cloak launch died at preboot,
// the poll burned the full 2-minute window on a dead driver, and the
// timeout error quoted a PREVIOUS build's installer output (a retired
// engine) because boot-install.log is append-only across boots.
// ─────────────────────────────────────────────────────────────────────────────
describe("browser-driver geoip + stale-log + dead-driver fixes (Task 64)", () => {
  it("boot.sh installs the [geoip] extra so geoip=True can never ImportError", () => {
    expect(BOOT).toContain("cloakbrowser[geoip]==0.6.5");
    expect(BOOT).not.toContain('"cloakbrowser==0.6.5"');
    // BOTH probes (warm-sandbox + post-install) demand geoip2 importable —
    // a warm-but-geoipless sandbox self-heals via reinstall.
    const probes = BOOT.match(/import geoip2\.database/g) ?? [];
    expect(probes.length).toBeGreaterThanOrEqual(2);
  });

  it("boot.sh truncates the append-only install log at boot start", () => {
    // a previous build's installer output must never leak into this
    // boot's error messages (the stale lightpanda-text incident).
    expect(BOOT).toContain(": > boot-install.log");
    const truncateAt = BOOT.indexOf(": > boot-install.log");
    const firstAppend = BOOT.indexOf(">> boot-install.log");
    expect(truncateAt).toBeGreaterThan(-1);
    expect(firstAppend).toBeGreaterThan(truncateAt);
  });

  it("the cloak rung degrades honestly when the geoip extra is missing", () => {
    const boot = section("def boot_browser", "def ensure_pages");
    // geoip on by default (fingerprint coherence)…
    expect(boot).toContain("geoip=True,");
    // …the EXACT sandbox error is recognized…
    expect(boot).toContain('"geoip2 is required" in str(e)');
    // …one retry with geoip=False, narrated (boot_log + event)…
    const retryAt = boot.indexOf("geoip-degraded-retry");
    expect(retryAt).toBeGreaterThan(-1);
    const retryBlock = boot.slice(Math.max(0, retryAt - 500), retryAt + 1400);
    expect(retryBlock).toContain("geoip=False");
    expect(retryBlock).toContain("boot_log(");
    // …the degraded boot is DISCLOSED as its own event (never a silent
    // substitution), and a failed retry still raises BootFailure.
    expect(boot).toContain('event("BROWSER_GEOIP_DEGRADED"');
    expect(boot).toContain("raise BootFailure(boot_error)");
  });

  it("the driver version is bumped so warm sandboxes redeploy the fix", () => {
    expect(BROWSER_DRIVER_VERSION).toBe("2026.11.29-geoip");
    expect(SRC).toContain(`DRIVER_VERSION = "${BROWSER_DRIVER_VERSION}"`);
  });
});
