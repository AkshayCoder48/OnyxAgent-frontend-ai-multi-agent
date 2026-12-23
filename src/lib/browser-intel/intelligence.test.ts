import { describe, expect, it } from "vitest";
import {
  redact,
  buildDebugReport,
  buildHAR,
  parsePerformanceReport,
  newSession,
  recoveryPlan,
  type ConsoleEntry,
  type NetworkEntry,
} from "./intelligence";

const consoleEntries: ConsoleEntry[] = [
  { type: "pageerror", text: "Uncaught TypeError: x is not a function", ts: 1 },
  { type: "error", text: "failed with token=sk-abc123defg456hij789klm", ts: 2 },
  { type: "warning", text: "deprecated", ts: 3 },
];

const networkEntries: NetworkEntry[] = [
  { status: 404, url: "https://x.test/api/missing", ts: 1 },
  { status: 500, url: "https://x.test/api/crash?api_key=SECRETVALUE", ts: 2 },
  { status: 0, url: "https://blocked.test/pixel", error: "net::ERR_BLOCKED", ts: 3 },
];

describe("browser intelligence (PRD §7)", () => {
  it("redacts tokens, keys and URL credentials", () => {
    const out = redact("token=sk-abc123defg456hij789klm and ghp_AAAAABBBBBCCCCCDDDDDEEEEEFFFFFGGGGGHH url?a=1");
    expect(out).not.toContain("sk-abc123defg456hij789klm");
    expect(out).toContain("[REDACTED]");
    const urlOut = redact("https://x.test/api?api_key=SECRETVALUE&b=2");
    expect(urlOut).toContain("api_key=[REDACTED]");
    expect(urlOut).not.toContain("SECRETVALUE");
  });

  it("builds the consolidated debug report with honest counts", () => {
    const report = buildDebugReport({ consoleEntries, networkEntries, state: { url: "https://x.test", tabs: 1 } });
    expect(report.console.total).toBe(3);
    expect(report.console.pageErrors).toBe(1);
    expect(report.network.total).toBe(3);
    expect(report.network.failed).toBe(2);
    expect(report.network.blocked).toBe(1);
    expect(report.findings.some((f) => f.includes("page error"))).toBe(true);
    // secrets redacted inside the report
    expect(JSON.stringify(report)).not.toContain("SECRETVALUE");
    expect(JSON.stringify(report)).not.toContain("sk-abc123defg456hij789klm");
  });

  it("parses performance measurements and flags only measured problems", () => {
    const good = parsePerformanceReport({ navigation: { domContentLoadedMs: 800, loadMs: 1500, ttfbMs: 120, transferKb: 90 }, cls: 0.02, resources: [], longTasks: 0 });
    expect(good.findings[0]).toContain("No performance red flags");
    const slow = parsePerformanceReport({ navigation: { domContentLoadedMs: 3000, loadMs: 5200, ttfbMs: 900, transferKb: 4096 }, cls: 0.25, resources: [{ url: "big.js", ms: 900, kb: 2048 }], longTasks: 3 });
    expect(slow.findings.some((f) => f.includes("Slow full page load"))).toBe(true);
    expect(slow.findings.some((f) => f.includes("Layout Shift"))).toBe(true);
    expect(slow.findings.some((f) => f.includes("Large asset"))).toBe(true);
  });

  it("builds a partial HAR (failed requests only) with a stated limitation", () => {
    const har = buildHAR({ networkEntries, url: "https://x.test" }) as { log: { comment: string; entries: Array<{ response: { status: number } }> } };
    expect(har.log.entries).toHaveLength(3);
    expect(har.log.comment).toContain("Partial HAR");
    expect(JSON.stringify(har)).not.toContain("SECRETVALUE");
  });

  it("recovery plans never claim state preservation", () => {
    const session = newSession("main", "https://x.test/app");
    const plan = recoveryPlan(session);
    expect(plan[0]).toContain("restart");
    expect(plan.some((s) => s.includes("verify"))).toBe(true);
    expect(plan[plan.length - 1]).toContain("honestly");
    expect(session.status).toBe("live");
    expect(session.history).toEqual(["https://x.test/app"]);
  });
});
