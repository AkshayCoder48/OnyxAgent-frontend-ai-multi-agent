/**
 * BROWSER INTELLIGENCE (PRD §7) — aggregation + redaction layer over the
 * CloakBrowser driver's console/network ring buffers and page evaluation.
 *
 * Pure functions here (testable); the tool shell (browser_intelligence.ts)
 * drives the live driver through sendBrowserCommand. Credentials, cookies
 * and auth headers are REDACTED from every report and HAR export (§7.4).
 */

export interface ConsoleEntry {
  type: string;
  text: string;
  ts: number;
}

export interface NetworkEntry {
  status: number;
  url: string;
  ts: number;
  error?: string;
}

export interface BrowserStateSnapshot {
  url?: string;
  title?: string;
  tabs?: number;
  [k: string]: unknown;
}

const SENSITIVE_URL = /([?&](token|key|api[_-]?key|access[_-]?token|client[_-]?secret|password|auth)=)[^&]*/gi;
const SENSITIVE_TEXT = /\b(gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

export function redact(text: string): string {
  return text
    .replace(SENSITIVE_URL, "$1[REDACTED]")
    .replace(SENSITIVE_TEXT, "[REDACTED]");
}

export interface BrowserDebugReport {
  generatedAt: string;
  state: BrowserStateSnapshot | null;
  console: {
    total: number;
    pageErrors: number;
    errors: Array<{ type: string; text: string; ts: number }>;
  };
  network: {
    total: number;
    failed: number;
    blocked: number;
    worst: Array<{ status: number; url: string; error?: string; ts: number }>;
  };
  navigationFailures: Array<{ status: number; url: string; ts: number }>;
  /** Aggregated verdict inputs — counts only, honest. */
  findings: string[];
  evidence: string;
}

export function buildDebugReport(input: {
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntry[];
  state: BrowserStateSnapshot | null;
}): BrowserDebugReport {
  const consoleEntries = input.consoleEntries.map((e) => ({ ...e, text: redact(e.text) }));
  const networkEntries = input.networkEntries.map((e) => ({ ...e, url: redact(e.url) }));
  const pageErrors = consoleEntries.filter((e) => e.type === "pageerror");
  const consoleErrors = consoleEntries.filter((e) => e.type !== "pageerror" && /error/i.test(e.type));
  const failed = networkEntries.filter((e) => e.status >= 400);
  const blocked = networkEntries.filter((e) => e.status === 0);
  const findings: string[] = [];
  if (pageErrors.length > 0) findings.push(`${pageErrors.length} uncaught page error(s).`);
  if (consoleErrors.length > 0) findings.push(`${consoleErrors.length} console error(s).`);
  if (failed.length > 0) findings.push(`${failed.length} HTTP response(s) with status ≥ 400.`);
  if (blocked.length > 0) findings.push(`${blocked.length} blocked/failed request(s) (status 0).`);
  if (findings.length === 0) findings.push("No console errors or failed network requests recorded.");
  return {
    generatedAt: new Date().toISOString(),
    state: input.state,
    console: {
      total: consoleEntries.length,
      pageErrors: pageErrors.length,
      errors: [...pageErrors, ...consoleErrors].slice(0, 20),
    },
    network: {
      total: networkEntries.length,
      failed: failed.length,
      blocked: blocked.length,
      worst: [...networkEntries]
        .sort((a, b) => b.status - a.status)
        .slice(0, 20),
    },
    navigationFailures: failed.filter((e) => e.status >= 400),
    findings,
    evidence: `driver ring buffers: console=${consoleEntries.length}, network=${networkEntries.length} at ${input.state?.url ?? "unknown page"}`,
  };
}

// ---------------------------------------------------------------------------
// Performance (§7.6) — a JS snippet evaluated in the page. Real measurements
// only: navigation timing, resource entries, layout-shift (CLS), long tasks.
// ---------------------------------------------------------------------------

export const PERFORMANCE_SNIPPET = `(() => {
  const nav = performance.getEntriesByType("navigation")[0];
  const resources = performance.getEntriesByType("resource")
    .map((r) => ({ url: r.name.slice(0, 200), ms: Math.round(r.duration), kb: Math.round((r.transferSize || 0) / 1024) }))
    .sort((a, b) => b.kb - a.kb)
    .slice(0, 15);
  let cls = 0;
  try {
    for (const e of performance.getEntriesByType("layout-shift")) {
      if (!e.hadRecentInput) cls += e.value;
    }
  } catch {}
  return {
    navigation: nav ? {
      domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
      loadMs: Math.round(nav.loadEventEnd),
      ttfbMs: Math.round(nav.responseStart),
      transferKb: Math.round(nav.transferSize / 1024),
    } : null,
    cls: Math.round(cls * 1000) / 1000,
    resources,
    longTasks: (window.__onyxLongTasks || 0),
    method: "PerformanceNavigationTiming + PerformanceObserver(layout-shift/longtask), collected in-page",
  };
})()`;

export interface PerformanceReport {
  navigation: { domContentLoadedMs: number; loadMs: number; ttfbMs: number; transferKb: number } | null;
  cls: number;
  resources: Array<{ url: string; ms: number; kb: number }>;
  longTasks: number;
  method: string;
  findings: string[];
}

export function parsePerformanceReport(value: unknown): PerformanceReport {
  const v = (value ?? {}) as Partial<PerformanceReport>;
  const report: PerformanceReport = {
    navigation: v.navigation ?? null,
    cls: typeof v.cls === "number" ? v.cls : 0,
    resources: Array.isArray(v.resources) ? v.resources.slice(0, 15) : [],
    longTasks: typeof v.longTasks === "number" ? v.longTasks : 0,
    method: typeof v.method === "string" ? v.method : "in-page performance APIs",
    findings: [],
  };
  if (report.navigation && report.navigation.loadMs > 3000) report.findings.push(`Slow full page load: ${report.navigation.loadMs}ms.`);
  if (report.cls > 0.1) report.findings.push(`Cumulative Layout Shift ${report.cls} exceeds the 0.1 "good" threshold.`);
  const heavy = report.resources.filter((r) => r.kb > 500);
  for (const r of heavy.slice(0, 5)) report.findings.push(`Large asset: ${r.url} (${r.kb}KB).`);
  if (report.findings.length === 0) report.findings.push("No performance red flags from the in-page measurements.");
  return report;
}

// ---------------------------------------------------------------------------
// HAR export (§7.4) — from the driver's FAILED-request ring buffer (the
// driver records ≥400 responses and blocked requests; the HAR covers those
// — stated in the export, never claimed to be a full capture).
// ---------------------------------------------------------------------------

export function buildHAR(input: { networkEntries: NetworkEntry[]; url: string }): object {
  const entries = input.networkEntries.map((e) => ({
    startedDateTime: new Date(e.ts * 1000).toISOString(),
    time: -1,
    request: { method: "GET", url: redact(e.url), headers: [] },
    response: {
      status: e.status,
      statusText: e.error ?? (e.status >= 400 ? "HTTP error" : ""),
      headers: [],
    },
    _note: e.status === 0 ? "request failed/blocked — no response body" : undefined,
  }));
  return {
    log: {
      version: "1.2",
      creator: { name: "Onyx Browser Intelligence", version: "1" },
      comment: "Partial HAR: entries are the driver's recorded FAILED (>=400) and BLOCKED requests only; headers redacted.",
      pages: [{ startedDateTime: new Date().toISOString(), id: "page", title: input.url }],
      entries,
    },
  };
}

// ---------------------------------------------------------------------------
// Session tracking + recovery (§7.1, §7.7) — never claim state was
// preserved after a restart; recovery RE-OPENS and VERIFIES.
// ---------------------------------------------------------------------------

export interface TrackedSession {
  id: string;
  label: string;
  url: string;
  viewport?: string;
  status: "live" | "crashed" | "recovered" | "closed";
  lastSeenAt: string;
  history: string[];
}

export function newSession(label: string, url: string): TrackedSession {
  return {
    id: `bsess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    label,
    url,
    status: "live",
    lastSeenAt: new Date().toISOString(),
    history: [url],
  };
}

/** Recovery plan — the steps are executed (and verified) by the tool; the
 * plan exists so recovery is NEVER a silent restart. */
export function recoveryPlan(session: TrackedSession): string[] {
  return [
    `restart the browser driver (session "${session.label}")`,
    `re-open ${session.url}`,
    session.viewport ? `restore viewport ${session.viewport}` : "restore default viewport",
    "verify the page state (get_state) and only then continue",
    "report honestly that the previous session crashed and was recovered",
  ];
}
