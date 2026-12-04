/**
 * Schedule engine CROSS-VERIFICATION (Task 41 — Unified Execution PRD §5).
 *
 * Two implementations of the due-time clock exist by design: this TS engine
 * (the UI preview: "Next run: …") and the sandbox scheduler daemon's Python
 * (the actual firing engine — src/lib/e2b/sched-daemon.ts). They MUST agree
 * or the UI would promise a different time than the scheduler fires.
 *
 * This suite extracts the REAL Python daemon, runs its next_due_ms over a
 * DST-heavy matrix, and asserts the TS engine returns the identical instant —
 * including both DST transitions of America/New_York, a half-hour zone
 * (Asia/Kolkata), a southern-hemisphere DST zone (Australia/Sydney), and
 * monthly-31 short-month skipping.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { computeNextRun, validateSchedule, describeSchedule } from "./schedule-spec";

// cwd-relative static pins (this suite may run under jsdom in some configs).
const SCHED_TS = readFileSync(resolve(process.cwd(), "src/lib/e2b/sched-daemon.ts"), "utf8");

/** Extract the embedded daemon + run one next_due_ms call in-process. */
function runPython(
  task: Record<string, unknown>,
  afterMs = 0,
): { due: number | null; problem: string | null } {
  const m = /SCHED_DAEMON_PY = String\.raw`([\s\S]*?)`;\s*\n/.exec(SCHED_TS);
  if (!m) throw new Error("SCHED_DAEMON_PY not found in sched-daemon.ts");
  const tmpDir = resolve(process.cwd(), "node_modules/.tmp-sched");
  mkdirSync(tmpDir, { recursive: true });
  const pyPath = resolve(tmpDir, "sched_daemon_extract.py");
  writeFileSync(pyPath, m[1]!);
  const prog = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("sd", ${JSON.stringify(pyPath)})
sd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sd)
result = sd.next_due_ms(json.loads(sys.argv[1]), int(sys.argv[2]))
print(json.dumps({"due": result[0], "problem": result[1]}))
`;
  const out = execFileSync(
    "python3",
    ["-c", prog, JSON.stringify(task), String(Math.trunc(afterMs))],
    { encoding: "utf8", timeout: 120_000 },
  );
  return JSON.parse(out.trim().split("\n").pop()!);
}

const DAILY_IST = { type: "daily", time: "09:00" };
function after(y: number, mo: number, d: number, h = 0, mi = 0): number {
  return Date.UTC(y, mo - 1, d, h, mi);
}

// The matrix: [name, schedule, timezone, afterMs]
const CASES: Array<[string, Record<string, unknown>, string, number]> = [
  ["daily IST after morning", DAILY_IST, "Asia/Kolkata", after(2026, 12, 4, 10, 30)],
  ["daily IST right before the run", DAILY_IST, "Asia/Kolkata", after(2026, 12, 4, 3, 29)],
  ["daily NY before spring-forward", { type: "daily", time: "02:30" }, "America/New_York", after(2026, 3, 7, 12)],
  ["daily NY fall-back ambiguous 01:30", { type: "daily", time: "01:30" }, "America/New_York", after(2026, 10, 31, 12)],
  ["daily Sydney spring-forward Sep", { type: "daily", time: "02:30" }, "Australia/Sydney", after(2026, 10, 3, 12)],
  ["weekly Mon/Wed/Fri after Friday", { type: "weekly", time: "09:00", weekdays: [1, 3, 5] }, "Asia/Kolkata", after(2026, 12, 4, 4)],
  ["weekly across DST boundary", { type: "weekly", time: "09:00", weekdays: [1] }, "America/New_York", after(2026, 3, 6, 12)],
  ["monthly 31st skips short months", { type: "monthly", time: "10:00", dayOfMonth: 31 }, "UTC", after(2026, 2, 1)],
  ["monthly 1st normal", { type: "monthly", time: "00:15", dayOfMonth: 1 }, "Asia/Kolkata", after(2026, 12, 4)],
  ["cron weekdays 09:30 NY", { type: "cron", expression: "30 9 * * 1-5" }, "America/New_York", after(2026, 12, 4, 10)],
  ["cron every 15 min steps", { type: "cron", expression: "*/15 * * * *" }, "Europe/Berlin", after(2026, 12, 4, 10, 7)],
  ["cron month list", { type: "cron", expression: "0 9 1 3,6,9,12 *" }, "Asia/Kolkata", after(2026, 12, 4)],
  ["once future", { type: "once", at: "2026-12-10T09:00:00Z" }, "UTC", after(2026, 12, 4)],
  ["once past → never again", { type: "once", at: "2026-11-01T09:00:00Z" }, "UTC", after(2026, 12, 4)],
];

describe("schedule engine cross-verification (TS ↔ Python daemon)", () => {
  for (const [name, schedule, tz, afterMs] of CASES) {
    it(`${name}: both engines agree`, () => {
      const py = runPython(
        {
          id: "t", name: "T", instructions: "x",
          schedule, timezone: tz, enabled: true,
          created_at: 0, misfire_policy: "run_missed",
        },
        afterMs,
      );
      const pyDue = py.due ?? null;
      const tsDue = computeNextRun(schedule, tz, afterMs);
      // Both must agree, including agreeing on "never fires" (null).
      expect(tsDue, `TS=${tsDue} vs PY=${pyDue}`).toBe(pyDue);
      if (pyDue !== null) {
        expect(tsDue).toBeGreaterThan(afterMs);
      }
    });
  }

  it("interval steps identically from last_due_at", () => {
    const schedule = { type: "interval", intervalSec: 900 };
    const lastDue = after(2026, 12, 4, 10, 0);
    const afterMs = after(2026, 12, 4, 10, 10);
    const py = runPython(
      {
        id: "t", name: "T", instructions: "x",
        schedule, timezone: "UTC", enabled: true,
        created_at: 0, misfire_policy: "run_missed", last_due_at: lastDue,
      },
      afterMs,
    );
    expect(computeNextRun(schedule, "UTC", afterMs, lastDue)).toBe(py.due);
    expect(computeNextRun(schedule, "UTC", afterMs, lastDue)).toBe(after(2026, 12, 4, 10, 15));
  });

  it("bad timezone: both engines refuse (loud, never silent UTC fallback)", () => {
    const py = runPython({
      id: "t", name: "T", instructions: "x",
      schedule: DAILY_IST, timezone: "Not/AZone", enabled: true,
      created_at: 0, misfire_policy: "run_missed",
    }, after(2026, 12, 4));
    expect(py.problem).toBe("timezone_unavailable");
    expect(computeNextRun(DAILY_IST, "Not/AZone", after(2026, 12, 4))).toBeNull();
  });
});

describe("schedule spec validation + description", () => {
  it("validates each type with the daemon's problem vocabulary", () => {
    expect(validateSchedule({ type: "once" })).toEqual({ ok: false, problem: "missing_at" });
    expect(validateSchedule({ type: "daily", time: "25:00" }).problem).toBe("missing_time");
    expect(validateSchedule({ type: "weekly", time: "09:00", weekdays: [] }).problem).toBe("missing_weekdays");
    expect(validateSchedule({ type: "monthly", time: "09:00", dayOfMonth: 32 }).problem).toBe("bad_day_of_month");
    expect(validateSchedule({ type: "cron", expression: "61 * * * *" }).problem).toBe("missing_expression");
    expect(validateSchedule({ type: "interval", intervalSec: 30 }).problem).toBe("interval_too_short");
    expect(validateSchedule({ type: "weird" }).problem).toBe("unknown_schedule_type");
    expect(validateSchedule({ type: "daily", time: "09:00" })).toEqual({ ok: true });
    expect(validateSchedule({ type: "weekly", time: "09:00", weekdays: [1, 5] })).toEqual({ ok: true });
  });

  it("describes schedules for the UI", () => {
    expect(describeSchedule({ type: "daily", time: "09:00" }, "Asia/Kolkata")).toContain("Every day · 09:00");
    expect(describeSchedule({ type: "weekly", time: "09:00", weekdays: [1, 3, 5] })).toContain("Mon/Wed/Fri");
    expect(describeSchedule({ type: "interval", intervalSec: 3600 })).toContain("Every 1 hour");
    expect(describeSchedule({ type: "cron", expression: "30 9 * * *" })).toContain("Cron");
  });
});
