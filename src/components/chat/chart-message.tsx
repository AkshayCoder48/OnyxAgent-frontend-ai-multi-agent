"use client";

import dynamic from "next/dynamic";
import type { ChartSeries, ChartSpec, ChartStyle, ChartType } from "@/types";

const VALID_CHART_TYPES = new Set<ChartType>(["line", "bar", "pie", "area", "scatter"]);

function parseMaybeJson(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function normalizeData(raw: unknown): Array<Record<string, unknown>> {
  const parsed = parseMaybeJson(raw);
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? ((parsed as { rows?: unknown; data?: unknown }).rows ??
        (parsed as { data?: unknown }).data)
      : null;
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (row): row is Record<string, unknown> =>
      Boolean(row) && typeof row === "object" && !Array.isArray(row),
  );
}

function normalizeSeries(
  raw: unknown,
  data: Array<Record<string, unknown>>,
  xKey: string,
): ChartSeries[] {
  const parsed = parseMaybeJson(raw);
  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : typeof parsed === "string" && parsed.trim()
        ? [{ key: parsed.trim() }]
        : [];

  const normalized: ChartSeries[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const k = item.trim();
      if (k) normalized.push({ key: k });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const rawKey = obj.key ?? obj.dataKey ?? obj.field ?? obj.name;
      if (typeof rawKey === "string" && rawKey.trim()) {
        normalized.push({
          key: rawKey.trim(),
          label: typeof obj.label === "string" ? obj.label : undefined,
          color: typeof obj.color === "string" ? obj.color : undefined,
        });
      }
    }
  }

  // Fallback: infer numeric series keys from the first data row if model omitted/corrupted series
  if (normalized.length === 0 && data.length > 0) {
    const first = data[0]!;
    for (const [k, v] of Object.entries(first)) {
      if (k !== xKey && typeof v === "number" && Number.isFinite(v)) {
        normalized.push({ key: k });
      }
    }
  }

  return normalized;
}

function normalizeStyle(raw: unknown): ChartStyle {
  const parsed = parseMaybeJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const rawPalette = parseMaybeJson(obj.palette);
  const palette = Array.isArray(rawPalette)
    ? rawPalette.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : undefined;
  return {
    palette,
    grid: typeof obj.grid === "boolean" ? obj.grid : undefined,
    legend: typeof obj.legend === "boolean" ? obj.legend : undefined,
    x_label: typeof obj.x_label === "string" ? obj.x_label : undefined,
    y_label: typeof obj.y_label === "string" ? obj.y_label : undefined,
    stacked: typeof obj.stacked === "boolean" ? obj.stacked : undefined,
  };
}

/** Normalize any raw chart payload into a strict, crash-proof ChartSpec. */
export function normalizeChartSpec(raw: unknown): ChartSpec | null {
  const parsed = parseMaybeJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const data = normalizeData(obj.data);
  const firstRowKeys = data[0] ? Object.keys(data[0]) : [];
  const x_key =
    typeof obj.x_key === "string" && obj.x_key.trim()
      ? obj.x_key.trim()
      : firstRowKeys.find((k) => typeof data[0]?.[k] === "string") ??
        firstRowKeys[0] ??
        "x";
  const series = normalizeSeries(obj.series, data, x_key);
  const rawType = typeof obj.chart_type === "string" ? obj.chart_type.toLowerCase().trim() : "";
  const chart_type: ChartType = VALID_CHART_TYPES.has(rawType as ChartType)
    ? (rawType as ChartType)
    : "line";

  return {
    kind: "chart",
    chart_type,
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title : "Chart",
    data,
    x_key,
    series,
    style: normalizeStyle(obj.style),
  };
}

/** Parse a `create_chart` tool result into a normalized ChartSpec, or null if it isn't one. */
export function parseChartResult(result: unknown): ChartSpec | null {
  let payload: unknown = result;
  if (typeof result === "string") {
    try {
      payload = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as { kind?: unknown; output?: { kind?: unknown } };
  // Case 1: full ToolResult wrapper { success, output: { kind: "chart", ... } }
  if (obj.output && typeof obj.output === "object" && obj.output.kind === "chart") {
    return normalizeChartSpec(obj.output);
  }
  // Case 2: bare spec { kind: "chart", ... }
  if (obj.kind === "chart") {
    return normalizeChartSpec(payload);
  }
  return null;
}

export const ChartMessage = dynamic(
  () => import("./chart-message.impl").then((m) => m.ChartMessage),
  {
    ssr: false,
    loading: () => (
      <div className="bg-card overflow-hidden rounded-xl border p-3 sm:p-4">
        <div className="bg-foreground/10 mb-3 h-4 w-32 animate-pulse rounded" />
        <div className="bg-foreground/5 h-[300px] w-full animate-pulse rounded-md" />
      </div>
    ),
  },
);
