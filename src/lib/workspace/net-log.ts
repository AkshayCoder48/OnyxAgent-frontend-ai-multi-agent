export interface NetLogEntry {
  t: number;
  kind: string;
  ms: number;
  status: number;
  bytes: number;
}

export interface NetLogStats {
  totalCalls: number;
  avgMs: number;
  last10: NetLogEntry[];
}

const _entries: NetLogEntry[] = [];

export function noteNet(kind: string, ms: number, status: number, bytes: number): void {
  _entries.push({ t: Date.now(), kind, ms, status, bytes });
  if (_entries.length > 100) _entries.shift();
}

export function netLogStats(): NetLogStats {
  const totalCalls = _entries.length;
  const avgMs = totalCalls
    ? Math.round(_entries.reduce((acc, e) => acc + e.ms, 0) / totalCalls)
    : 0;
  return { totalCalls, avgMs, last10: _entries.slice(-10) };
}

if (typeof globalThis !== "undefined") {
  (globalThis as Record<string, unknown>).__onyxNetStats = netLogStats;
}
