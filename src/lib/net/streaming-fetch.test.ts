/**
 * streamingFetch tests — the Android-WebView streaming fix.
 *
 * The behavior that matters for production: inside a WebView the request
 * runs over XHR-onprogress and the returned Response's body delivers the
 * bytes INCREMENTALLY (each onprogress tail becomes a reader chunk), the
 * headers resolve as soon as readyState 2, network failures reject with a
 * TypeError (fetch parity), and outside a WebView the call is a plain
 * fetch passthrough.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAndroidWebView,
  resetWebViewDetection,
  streamingFetch,
} from "@/lib/net/streaming-fetch";

/** A manually-drivable XHR double. */
class FakeXHR {
  static instances: FakeXHR[] = [];
  readyState = 0;
  status = 0;
  statusText = "";
  responseText = "";
  responseType = "";
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  sentBody: string | undefined;
  headers: Record<string, string> = {};
  private headerLines: string[] = [];

  constructor() {
    FakeXHR.instances.push(this);
  }
  open(_method: string, _url: string, _async = true): void {
    this.readyState = 1;
  }
  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  getAllResponseHeaders(): string {
    return this.headerLines.join("\r\n");
  }
  abort(): void {
    this.onabort?.();
  }
  send(body?: string): void {
    this.sentBody = body;
  }

  // ── test drivers ─────────────────────────────────────────────────────
  arriveHeaders(status: number, headers: Record<string, string> = {}) {
    this.status = status;
    this.statusText = "OK";
    this.headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
    this.readyState = 2;
    this.onreadystatechange?.();
  }
  arriveChunk(text: string) {
    this.responseText += text;
    this.onprogress?.();
  }
  finish() {
    this.readyState = 4;
    this.onloadend?.();
  }
  failNetwork() {
    this.status = 0;
    this.onerror?.();
    this.readyState = 4;
    this.onloadend?.();
  }
}

function stubUa(ua: string) {
  vi.stubGlobal("navigator", { userAgent: ua });
  resetWebViewDetection();
}

const WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-A536B Build/UP1A.231005.007; wv) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.82 Mobile Safari/537.36";
const CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-A536B) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetWebViewDetection();
  FakeXHR.instances = [];
});

describe("isAndroidWebView", () => {
  it("recognizes the Android WebView UA (; wv) marker)", () => {
    stubUa(WEBVIEW_UA);
    expect(isAndroidWebView()).toBe(true);
  });

  it("recognizes the shell's OnyxAgentShell marker", () => {
    stubUa(`${CHROME_UA} OnyxAgentShell/1`);
    expect(isAndroidWebView()).toBe(true);
  });

  it("does NOT flag a plain Chrome browser (same device)", () => {
    stubUa(CHROME_UA);
    expect(isAndroidWebView()).toBe(false);
  });

  it("does not flag desktop browsers", () => {
    stubUa("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36");
    expect(isAndroidWebView()).toBe(false);
  });
});

describe("streamingFetch", () => {
  it("passes through to the native fetch outside a WebView", async () => {
    stubUa(CHROME_UA);
    const sentinel = new Response("plain", { status: 200 });
    const fetchSpy = vi.fn().mockResolvedValue(sentinel);
    vi.stubGlobal("fetch", fetchSpy);

    const res = await streamingFetch("https://example.test/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res).toBe(sentinel);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://example.test/api",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("runs over XHR in a WebView and streams each progress tail as its own chunk", async () => {
    stubUa(WEBVIEW_UA);
    vi.stubGlobal("XMLHttpRequest", FakeXHR as unknown as typeof XMLHttpRequest);

    const pending = streamingFetch("/api/sandbox?stream=1", {
      method: "POST",
      headers: { "content-type": "application/json", "x-target-url": "https://upstream" },
      body: JSON.stringify({ a: 1 }),
    });
    const xhr = FakeXHR.instances[0];
    expect(xhr).toBeDefined();
    expect(xhr.sentBody).toBe(JSON.stringify({ a: 1 }));

    xhr.arriveHeaders(200, { "content-type": "text/event-stream" });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");

    const reader = res.body!.getReader();
    // First SSE event arrives in one progress tail…
    xhr.arriveChunk('id: 1\nevent: agent\ndata: {"i":1}\n\n');
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value!)).toContain('"i":1');

    // …the second in another — the core of the fix: bytes are delivered
    // INCREMENTALLY, not hoarded until the response completes.
    xhr.arriveChunk('id: 2\nevent: agent\ndata: {"i":2}\n\n');
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value!)).toContain('"i":2');

    xhr.finish();
    const end = await reader.read();
    expect(end.done).toBe(true);
  });

  it("rejects with a TypeError on a network failure (fetch parity)", async () => {
    stubUa(WEBVIEW_UA);
    vi.stubGlobal("XMLHttpRequest", FakeXHR as unknown as typeof XMLHttpRequest);

    const pending = streamingFetch("/api/sandbox?stream=1", {});
    const xhr = FakeXHR.instances[0];
    xhr.failNetwork();
    await expect(pending).rejects.toThrow(TypeError);
  });

  it("honors an already-aborted signal with an AbortError", async () => {
    stubUa(WEBVIEW_UA);
    vi.stubGlobal("XMLHttpRequest", FakeXHR as unknown as typeof XMLHttpRequest);

    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      streamingFetch("/api/sandbox?stream=1", { signal: ctrl.signal }),
    ).rejects.toThrow(/aborted/i);
    // Nothing was ever sent.
    expect(FakeXHR.instances[0].sentBody).toBeUndefined();
  });

  it("forwards method and request headers onto the XHR", async () => {
    stubUa(WEBVIEW_UA);
    vi.stubGlobal("XMLHttpRequest", FakeXHR as unknown as typeof XMLHttpRequest);

    const pending = streamingFetch("/api/chat-proxy?url=x", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer k",
        Accept: "text/event-stream",
      },
      body: "{}",
    });
    const xhr = FakeXHR.instances[0];
    xhr.arriveHeaders(200);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(xhr.headers["content-type"]).toBe("application/json");
    expect(xhr.headers["authorization"]).toBe("Bearer k");
    expect(xhr.headers["accept"]).toBe("text/event-stream");
    xhr.finish();
  });

  it("can be forced onto the XHR lane (the stall-watchdog path)", async () => {
    stubUa(CHROME_UA); // NOT a WebView — force decides
    vi.stubGlobal("XMLHttpRequest", FakeXHR as unknown as typeof XMLHttpRequest);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const pending = streamingFetch("/api/sandbox?stream=1", {}, { forceXhr: true });
    const xhr = FakeXHR.instances[0];
    xhr.arriveHeaders(200);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    xhr.finish();
  });
});
