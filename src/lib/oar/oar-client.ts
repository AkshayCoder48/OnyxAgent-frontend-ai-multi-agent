/**
 * OAR browser client — direct HTTP/SSE calls to the user's runtime
 * (LAN device), authenticated with the vault bearer token.
 *
 * NEVER throws raw: every method returns a discriminated result so the
 * settings screen can show a clear connection diagnostic (PRD §16) —
 * unreachable host, mixed content, wrong token and server error are all
 * distinguishable.
 */
import type {
  OarConnectionSettings,
  OarEvent,
  OarHealthResponse,
  OarJobPublic,
  OarStatsResponse,
  OarSubmitResult,
} from "./oar-types";

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** The four failure shapes a browser call to OAR can produce. */
export type OarFailure =
  | { kind: "mixed-content"; url: string }
  | { kind: "unreachable"; detail: string }
  | { kind: "unauthorized" }
  | { kind: "server"; status: number; message: string };

export type OarResult<T> = { ok: true; value: T } | { ok: false; failure: OarFailure };

/** An HTTPS page cannot fetch a plain-http LAN URL (mixed content) —
 * detect it BEFORE the fetch so the diagnostic says exactly that. */
function detectMixedContent(url: string): boolean {
  if (typeof window === "undefined") return false;
  const pageHttps = window.location.protocol === "https:";
  let targetHttp = false;
  try {
    targetHttp = new URL(url).protocol === "http:";
  } catch {
    targetHttp = url.startsWith("http://");
  }
  // http://localhost (and 127.x) is the one mixed-content exception
  // browsers allow; a LAN IP is not.
  const isLoopback = /\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);
  return pageHttps && targetHttp && !isLoopback;
}

async function oarFetch<T>(
  settings: OarConnectionSettings,
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<OarResult<T>> {
  const url = `${normalizeUrl(settings.serverUrl)}${path}`;
  if (detectMixedContent(url)) {
    return { ok: false, failure: { kind: "mixed-content", url } };
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), init?.timeoutMs ?? 12_000);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        ...(init?.headers ?? {}),
        ...(settings.token ? { authorization: `Bearer ${settings.token}` } : {}),
      },
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, failure: { kind: "unauthorized" } };
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        ok: false,
        failure: { kind: "server", status: res.status, message: body.error ?? res.statusText },
      };
    }
    return { ok: true, value: (await res.json()) as T };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, failure: { kind: "unreachable", detail } };
  } finally {
    clearTimeout(timeout);
  }
}

/** Settings → Test Connection: health is public, so a 200 proves the
 * server is reachable even if the token is wrong (the stats call then
 * proves the token). */
export async function oarHealth(
  settings: OarConnectionSettings,
): Promise<OarResult<OarHealthResponse>> {
  return oarFetch<OarHealthResponse>(settings, "/oar/health", { timeoutMs: 8000 });
}

export async function oarStats(settings: OarConnectionSettings): Promise<OarResult<OarStatsResponse>> {
  return oarFetch<OarStatsResponse>(settings, "/oar/stats", { timeoutMs: 8000 });
}

export async function oarSubmitJob(
  settings: OarConnectionSettings,
  body: {
    userId: string;
    conversationId: string;
    projectId?: string | null;
    prompt: string;
    provider?: string | null;
    model?: string | null;
    execId: string;
    idempotencyKey: string;
    runConfig: Record<string, unknown>;
  },
): Promise<OarResult<OarSubmitResult>> {
  return oarFetch<OarSubmitResult>(settings, "/oar/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function oarJobStatus(
  settings: OarConnectionSettings,
  jobId: string,
): Promise<OarResult<{ job: OarJobPublic; lastSequence: number; paused: boolean }>> {
  return oarFetch(settings, `/oar/jobs/${encodeURIComponent(jobId)}`);
}

export async function oarCancelJob(
  settings: OarConnectionSettings,
  jobId: string,
): Promise<OarResult<{ ok: boolean }>> {
  return oarFetch(settings, `/oar/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export async function oarPauseJob(
  settings: OarConnectionSettings,
  jobId: string,
): Promise<OarResult<{ ok: boolean }>> {
  return oarFetch(settings, `/oar/jobs/${encodeURIComponent(jobId)}/pause`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export async function oarResumeJob(
  settings: OarConnectionSettings,
  jobId: string,
): Promise<OarResult<{ ok: boolean }>> {
  return oarFetch(settings, `/oar/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

// ── SSE ────────────────────────────────────────────────────────────────────

export interface OarSseHandle {
  close(): void;
}

/**
 * Subscribe to a job's event stream. Replays everything AFTER `afterSeq`
 * (the Last-Event-ID contract), then streams live. Auto-reconnects with
 * the last acknowledged sequence until closed — a transient LAN hiccup
 * never spawns a duplicate job (the runtime's idempotency key + the
 * resume cursor guarantee it).
 */
export function subscribeOarEvents(
  settings: OarConnectionSettings,
  jobId: string,
  afterSeq: number,
  onEvent: (ev: OarEvent) => void,
): OarSseHandle {
  let closed = false;
  let lastSeq = afterSeq;
  let retryMs = 500;
  let inFlight: AbortController | null = null;

  const pump = async (): Promise<void> => {
    while (!closed) {
      const base = normalizeUrl(settings.serverUrl);
      const url = `${base}/oar/jobs/${encodeURIComponent(jobId)}/events?after=${lastSeq}&token=${encodeURIComponent(settings.token)}`;
      if (detectMixedContent(url)) {
        // Cannot even try — surface nothing here (the sender-side
        // diagnostic handles this case before submission).
        await new Promise((r) => setTimeout(r, 5000));
        continue;
      }
      const ctrl = new AbortController();
      inFlight = ctrl;
      try {
        // streamingFetch (Android WebView fix): XHR-onprogress inside
        // WebViews — the WebView's fetch() buffers the SSE body whole and
        // OAR's stream then landed as one final burst.
        const { streamingFetch } = await import("@/lib/net/streaming-fetch");
        const res = await streamingFetch(url, {
          signal: ctrl.signal,
          headers: { accept: "text/event-stream" },
        });
        if (!res.ok || !res.body) throw new Error(`sse ${res.status}`);
        retryMs = 500; // connected — reset the backoff
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const parsed = parseFrame(frame);
            if (parsed) {
              lastSeq = parsed.sequence;
              onEvent(parsed);
            }
          }
        }
      } catch {
        if (closed) return;
      } finally {
        inFlight = null;
      }
      if (closed) return;
      await new Promise((r) => setTimeout(r, retryMs));
      retryMs = Math.min(retryMs * 2, 5000); // reconnect backoff
    }
  };
  void pump();

  return {
    close() {
      closed = true;
      inFlight?.abort();
    },
  };
}

function parseFrame(frame: string): OarEvent | null {
  let id = 0;
  let event = "";
  let dataRaw = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) id = Number(line.slice(3).trim()) || 0;
    else if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
  }
  if (!event) return null;
  try {
    const data = JSON.parse(dataRaw || "{}") as Record<string, unknown>;
    return {
      id: String(data.jobId ?? id),
      jobId: String(data.jobId ?? ""),
      sessionId: String(data.sessionId ?? ""),
      sequence: id,
      timestamp: Date.now(),
      type: event,
      data,
    };
  } catch {
    return null;
  }
}
