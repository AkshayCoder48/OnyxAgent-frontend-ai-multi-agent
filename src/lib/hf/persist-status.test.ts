// @vitest-environment node
/** Persist-status board tests (2026-12-22 "AI not pushing workspace" fix):
 * lane-scoped outcome records, subscriber notification, autoSaveFailed()
 * semantics, and the failure-toast throttle. */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  setPersistStatus,
  getPersistStatus,
  autoSaveFailed,
  subscribePersistStatus,
  shouldToastFailure,
  resetPersistStatusForTests,
  type PersistStatus,
} from "./persist-status";

const ok = (lane: PersistStatus["lane"], status = "success"): PersistStatus => ({
  at: 1_000,
  lane,
  ok: true,
  status,
});
const fail = (lane: PersistStatus["lane"], status = "error", detail?: string): PersistStatus => ({
  at: 1_000,
  lane,
  ok: false,
  status,
  detail,
});

describe("persist-status board", () => {
  beforeEach(() => {
    resetPersistStatusForTests();
    vi.useRealTimers();
  });

  it("records and returns per-lane outcomes independently", () => {
    setPersistStatus(ok("auto", "success"));
    setPersistStatus(fail("ai_tool", "not_configured"));
    setPersistStatus(ok("manual", "already_up_to_date"));
    expect(getPersistStatus("auto")?.status).toBe("success");
    expect(getPersistStatus("ai_tool")?.status).toBe("not_configured");
    expect(getPersistStatus("ai_tool")?.ok).toBe(false);
    expect(getPersistStatus("manual")?.ok).toBe(true);
    expect(getPersistStatus("restore")).toBeNull();
  });

  it("survives a fresh module read from localStorage (persisted board)", () => {
    // The board is parsed from localStorage at module load; simulate a
    // second page load by writing then reading through the same storage.
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    setPersistStatus({ at: 5, lane: "auto", ok: true, status: "success", snapshotId: "snap-9" });
    const raw = store.get("onyx:hf:last-persist-status");
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { auto: PersistStatus };
    expect(parsed.auto.snapshotId).toBe("snap-9");
    vi.unstubAllGlobals();
  });

  it("notifies subscribers on every recorded outcome", () => {
    const seen: Array<PersistStatus | null> = [];
    const unsub = subscribePersistStatus((s) => seen.push(s));
    setPersistStatus(ok("auto"));
    setPersistStatus(fail("auto", "error", "boom"));
    unsub();
    setPersistStatus(ok("auto")); // after unsubscribe — not seen
    expect(seen).toHaveLength(2);
    expect(seen[1]?.detail).toBe("boom");
  });

  it("a throwing subscriber never breaks the recorder", () => {
    subscribePersistStatus(() => {
      throw new Error("broken listener");
    });
    expect(() => setPersistStatus(ok("auto"))).not.toThrow();
    expect(getPersistStatus("auto")?.ok).toBe(true);
  });

  it("autoSaveFailed: only a recorded FAILURE flips it — no record / ok / skipped are safe", () => {
    expect(autoSaveFailed()).toBe(false); // lane never ran → unknown, not failed
    setPersistStatus(ok("auto"));
    expect(autoSaveFailed()).toBe(false);
    setPersistStatus(ok("auto", "skipped:not_dirty"));
    expect(autoSaveFailed()).toBe(false);
    setPersistStatus(fail("auto", "not_configured"));
    expect(autoSaveFailed()).toBe(true);
    setPersistStatus(ok("auto")); // recovered
    expect(autoSaveFailed()).toBe(false);
  });

  it("toast throttle: same failure toasts once, a different failure toasts again, success resets", () => {
    const f1 = fail("auto", "not_configured", "no token");
    expect(shouldToastFailure(f1)).toBe(true);
    expect(shouldToastFailure(f1)).toBe(false); // throttled (same key)
    expect(shouldToastFailure(fail("auto", "error", "boom"))).toBe(true); // different key
    expect(shouldToastFailure(ok("auto"))).toBe(false); // success never toasts
    expect(shouldToastFailure(f1)).toBe(true); // success cleared the throttle
  });

  it("toast throttle expires: the same failure toasts again after the window", () => {
    const now = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const f = fail("auto", "error", "hub down");
    expect(shouldToastFailure(f)).toBe(true);
    expect(shouldToastFailure(f)).toBe(false);
    vi.setSystemTime(now + 10 * 60 * 1000 + 1); // past the 10-minute window
    expect(shouldToastFailure(f)).toBe(true);
  });
});
