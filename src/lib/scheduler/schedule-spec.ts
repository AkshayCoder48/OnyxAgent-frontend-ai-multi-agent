// ============================================================================
// SCHEDULE SPEC — the shared schedule language + the browser-side due-time
// engine (Task 41 — Unified Execution PRD §5).
//
// THE SAME schedule spec drives three places that must never disagree:
//   1. The TS engine here (UI preview "Next run: …", schedule validation).
//   2. The sandbox scheduler daemon (src/lib/e2b/sched-daemon.ts — the
//      actual firing engine, timezone-aware via zoneinfo).
//   3. The client mirror (Dexie scheduled_tasks rows).
//
// CROSS-VERIFICATION: verify-schedule-spec.test.ts runs BOTH engines
// (this one + the extracted Python daemon) over a DST-heavy matrix and
// asserts identical results — the two implementations cannot drift
// silently.
//
// Supported schedule types (the PRD's required set):
//   once     { at: ISO-8601 instant }
//   interval { intervalSec: >= 60 }
//   daily    { time: "HH:MM" }
//   weekly   { time: "HH:MM", weekdays: [1..7] }   (ISO: 1=Mon … 7=Sun)
//   monthly  { time: "HH:MM", dayOfMonth: 1..31 } (31 skips short months)
//   cron     { expression: "m h dom mon dow" }     (subset: * , - /)
// All in the task's IANA timezone (DST transitions handled explicitly:
// non-existent wall times shift forward an hour; ambiguous ones take the
// earlier instant — the same rules the daemon applies).
// ============================================================================

export type ScheduleSpec =
  | { type: "once"; at: string }
  | { type: "interval"; intervalSec: number }
  | { type: "daily"; time: string }
  | { type: "weekly"; time: string; weekdays: number[] }
  | { type: "monthly"; time: string; dayOfMonth: number }
  | { type: "cron"; expression: string };

export interface ScheduleValidation {
  ok: boolean;
  problem?: "missing_at" | "missing_time" | "missing_weekdays" | "bad_day_of_month"
    | "missing_expression" | "bad_expression" | "interval_too_short"
    | "unknown_schedule_type" | "bad_time";
}

/** Validate a schedule spec (mirrors the daemon's problem codes). */
export function validateSchedule(spec: unknown): ScheduleValidation {
  const s = (spec ?? {}) as Partial<ScheduleSpec> & Record<string, unknown>;
  switch (s?.type) {
    case "once":
      return s?.at ? { ok: true } : { ok: false, problem: "missing_at" };
    case "interval":
      return Number(s?.intervalSec) >= 60 ? { ok: true } : { ok: false, problem: "interval_too_short" };
    case "daily":
      return parseHHMM(s?.time) ? { ok: true } : { ok: false, problem: "missing_time" };
    case "weekly": {
      const days = Array.isArray(s?.weekdays) ? (s.weekdays as unknown[]).filter((d) => Number.isInteger(d) && Number(d) >= 1 && Number(d) <= 7) : [];
      if (!parseHHMM(s?.time)) return { ok: false, problem: "missing_time" };
      return days.length ? { ok: true } : { ok: false, problem: "missing_weekdays" };
    }
    case "monthly":
      if (!parseHHMM(s?.time)) return { ok: false, problem: "missing_time" };
      return Number.isInteger(s?.dayOfMonth) && Number(s?.dayOfMonth) >= 1 && Number(s?.dayOfMonth) <= 31
        ? { ok: true }
        : { ok: false, problem: "bad_day_of_month" };
    case "cron": {
      const fields = String(s?.expression ?? "").trim().split(/\s+/);
      if (fields.length !== 5 || !s?.expression) return { ok: false, problem: "missing_expression" };
      const all = [expandCronField(fields[0] ?? "", 0, 59), expandCronField(fields[1] ?? "", 0, 23),
        expandCronField(fields[2] ?? "", 1, 31), expandCronField(fields[3] ?? "", 1, 12),
        expandCronField(fields[4] ?? "", 0, 7)];
      return all.every(Boolean) ? { ok: true } : { ok: false, problem: "missing_expression" };
    }
    default:
      return { ok: false, problem: "unknown_schedule_type" };
  }
}

function parseHHMM(value: unknown): { h: number; m: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ""));
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return { h, m };
}

/** Cron field → the set of ints it matches (*, lists, ranges, steps). */
function expandCronField(field: string, lo: number, hi: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of String(field).split(",")) {
    let step = 1;
    let body = part;
    if (part.includes("/")) {
      const [b, s] = part.split("/", 2);
      body = b ?? "";
      step = Number(s);
      if (!Number.isInteger(step) || step < 1) return null;
    }
    let a: number;
    let b2: number;
    if (body === "*") {
      a = lo;
      b2 = hi;
    } else if (body.includes("-")) {
      const [x, y] = body.split("-", 2);
      a = Number(x);
      b2 = Number(y);
      if (!Number.isInteger(a) || !Number.isInteger(b2)) return null;
    } else {
      a = b2 = Number(body);
      if (!Number.isInteger(a)) return null;
    }
    if (a < lo || b2 > hi || a > b2) return null;
    for (let v = a; v <= b2; v += step) out.add(v);
  }
  return out;
}

// ── Timezone math via Intl (no date libraries — zero new dependencies) ────

/** The wall-clock parts of an instant in a timezone. */
function wallParts(ms: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number } {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts: Record<string, number> = {};
  for (const p of dtf.formatToParts(new Date(ms))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  // `?? 0` guards a missing part (impossible for these numeric fields, but
  // the type must not claim optional); `hour % 24` folds the hourCycle
  // "24:00" edge into 0.
  const h = (parts.hour ?? 0) % 24;
  return { y: parts.year ?? 0, mo: parts.month ?? 0, d: parts.day ?? 0, h, mi: parts.minute ?? 0 };
}

/** UTC ms of a wall-clock time in a timezone, or null when that wall time
 *  does not exist (DST spring-forward). Iterates the offset to a fixed
 *  point — the classic zoneinfo-without-libraries dance. */
function wallToInstant(wall: { y: number; mo: number; d: number; h: number; mi: number }, timeZone: string): number | null {
  const asUTC = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi);
  let guess = asUTC;
  for (let i = 0; i < 3; i++) {
    const parts = wallParts(guess, timeZone);
    const partsAsUTC = Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi);
    const offset = partsAsUTC - guess; // tz offset at `guess`
    const candidate = asUTC - offset;
    if (candidate === guess) break;
    guess = candidate;
  }
  // Round-trip validation: non-existent wall times (2:30 during spring
  // forward) resolve to a DIFFERENT wall clock — rejected (the daemon's
  // local_wall rule).
  const back = wallParts(guess, timeZone);
  if (back.y !== wall.y || back.mo !== wall.mo || back.d !== wall.d || back.h !== wall.h || back.mi !== wall.mi) {
    return null;
  }
  return guess;
}

/**
 * The next occurrence (epoch ms) strictly after `afterMs`, in the task's
 * timezone; null when the schedule can never fire again (a past one-shot) or
 * the timezone/schedule is invalid.
 */
export function computeNextRun(
  schedule: unknown,
  timezone: string,
  afterMs: number,
  lastDueAtMs?: number,
): number | null {
  const s = (schedule ?? {}) as Record<string, unknown>;
  let tz = String(timezone || "UTC");
  if (/^(UTC|GMT|Etc\/UTC|Z)$/i.test(tz)) tz = "UTC";
  try {
    wallParts(afterMs, tz); // probe: invalid zone throws RangeError
  } catch {
    return null;
  }
  switch (s.type) {
    case "once": {
      const due = Date.parse(String(s.at ?? ""));
      if (!Number.isFinite(due)) return null;
      return due > afterMs ? due : null;
    }
    case "interval": {
      const secs = Number(s.intervalSec ?? 0);
      if (secs < 60) return null;
      const base = Number(lastDueAtMs ?? 0) > 0 ? Number(lastDueAtMs) : afterMs - secs * 1000;
      let next = base;
      while (next <= afterMs) next += secs * 1000;
      return next;
    }
    case "cron":
      return cronNextMs(String(s.expression ?? ""), tz, afterMs);
    case "daily":
    case "weekly":
    case "monthly": {
      const hhmm = parseHHMM(s.time);
      if (!hhmm) return null;
      let wanted: Set<number> | null = null;
      let dom = 0;
      if (s.type === "weekly") {
        wanted = new Set(
          (Array.isArray(s.weekdays) ? (s.weekdays as unknown[]) : [])
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7),
        );
        if (!wanted.size) return null;
      }
      if (s.type === "monthly") {
        dom = Number(s.dayOfMonth);
        if (!Number.isInteger(dom) || dom < 1 || dom > 31) return null;
      }
      // Walk local days forward (bounded, like the daemon).
      const startParts = wallParts(afterMs, tz);
      for (let offset = 0; offset < 400; offset++) {
        const day = addLocalDays(startParts, offset, tz);
        if (s.type === "weekly" && !wanted!.has(isoDow(day))) continue;
        if (s.type === "monthly" && day.d !== dom) continue;
        let candidate = wallToInstant({ ...day, h: hhmm.h, mi: hhmm.m }, tz);
        if (candidate === null) {
          // DST spring-forward — try +1h, +2h (the daemon's rule).
          for (const shift of [1, 2]) {
            candidate = wallToInstant(
              { y: day.y, mo: day.mo, d: day.d, h: (hhmm.h + shift) % 24, mi: hhmm.m },
              tz,
            );
            if (candidate !== null) break;
          }
        }
        if (candidate === null) continue;
        if (candidate > afterMs) return candidate;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Local-date parts `offset` local days after a wall date (calendar-day
 *  arithmetic — DST never distorts the day count). */
function addLocalDays(
  parts: { y: number; mo: number; d: number },
  offset: number,
  tz: string,
): { y: number; mo: number; d: number } {
  if (offset === 0) return parts;
  const base = Date.UTC(parts.y, parts.mo - 1, parts.d) + offset * 86_400_000;
  const back = wallParts(base, tz);
  return { y: back.y, mo: back.mo, d: back.d };
}

function isoDow(p: { y: number; mo: number; d: number }): number {
  return new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay() || 7; // 1=Mon…7=Sun
}

function cronNextMs(expression: string, tz: string, afterMs: number): number | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = expandCronField(fields[0] ?? "", 0, 59);
  const hours = expandCronField(fields[1] ?? "", 0, 23);
  const days = expandCronField(fields[2] ?? "", 1, 31);
  const months = expandCronField(fields[3] ?? "", 1, 12);
  const dows = expandCronField(fields[4] ?? "", 0, 7);
  if (!minutes || !hours || !days || !months || !dows) return null;
  const dowSet = new Set([...dows].map((d) => d % 7)); // 0=Sunday
  // Day-walk + (hour × minute)-set iteration — the same result as the
  // daemon's minute walk, but with ONE Intl call per candidate DAY instead
  // of per minute (a sparse cron three months out is 87 day probes here vs
  // 125k minute probes).
  const start = wallParts(afterMs, tz);
  const sortedHours = [...hours].sort((a, b) => a - b);
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  for (let offset = 0; offset < 400; offset++) {
    const day = addLocalDays(start, offset, tz);
    // day/month/dow checks on wall parts (cron dow: 0=Sunday).
    const cronDow = (new Date(Date.UTC(day.y, day.mo - 1, day.d)).getUTCDay() + 7) % 7;
    if (!days.has(day.d) || !months.has(day.mo) || !dowSet.has(cronDow)) continue;
    for (const h of sortedHours) {
      for (const mi of sortedMinutes) {
        const candidate = wallToInstant({ ...day, h, mi }, tz);
        if (candidate === null) continue; // DST gap — skipped, like the walk
        if (candidate > afterMs) return candidate;
      }
    }
  }
  return null;
}

/** Human description ("Every day · 09:00", "Weekly Mon/Wed/Fri · 09:00"…). */
export function describeSchedule(schedule: unknown, timezone?: string): string {
  const s = (schedule ?? {}) as Record<string, unknown>;
  const tz = timezone ? ` · ${timezone.replace(/_/g, " ")}` : "";
  switch (s.type) {
    case "once": {
      const due = Date.parse(String(s.at ?? ""));
      if (!Number.isFinite(due)) return "Once (invalid time)";
      return `Once · ${new Date(due).toLocaleString()}${tz}`;
    }
    case "interval": {
      const secs = Number(s.intervalSec ?? 0);
      if (secs % 86_400 === 0 && secs >= 86_400) return `Every ${secs / 86_400} day(s)`;
      if (secs % 3_600 === 0) return `Every ${secs / 3_600} hour(s)`;
      return `Every ${Math.round(secs / 60)} min`;
    }
    case "daily":
      return `Every day · ${s.time}${tz}`;
    case "weekly": {
      const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
      const days = (Array.isArray(s.weekdays) ? (s.weekdays as unknown[]) : [])
        .map((d) => names[Number(d) - 1])
        .filter(Boolean)
        .join("/");
      return `Weekly ${days} · ${s.time}${tz}`;
    }
    case "monthly":
      return `Monthly on day ${s.dayOfMonth} · ${s.time}${tz}`;
    case "cron":
      return `Cron · ${s.expression}${tz}`;
    default:
      return "Custom schedule";
  }
}
