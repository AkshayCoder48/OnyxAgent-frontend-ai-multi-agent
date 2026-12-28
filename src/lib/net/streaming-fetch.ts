/**
 * STREAMING-SAFE FETCH (Android WebView fix, 2026-12-28)
 *
 * THE BUG: Android WebView (the APK shell and every WebView host) BUFFERS
 * fetch() response bodies — `response.body.getReader()` delivers nothing
 * while the response is in flight and then hands over the entire body at
 * once. Every SSE stream in this app therefore "returned the completed
 * thing at once" on Android: the chat bubble sat as a working placeholder
 * for the whole run and then landed the finished answer in one burst
 * (the status-poll watchdog was the only thing that ever landed).
 *
 * THE FIX: XHR does NOT have this limitation — `onprogress` fires during
 * download and `responseText` exposes the PARTIAL body incrementally in
 * every WebView engine ever shipped. In WebView environments this helper
 * runs the request over XHR and feeds the bytes into a REAL ReadableStream
 * wrapped in a REAL Response, so every existing `.body.getReader()`
 * consumer (SSE decoders, error handling, status checks) works UNCHANGED.
 *
 * Transport choice:
 *   · isAndroidWebView() → XHR up front (UA "; wv)" marker + the shell's
 *     own OnyxAgentShell token);
 *   · otherwise native fetch (full browser — Chrome/Firefox/Safari stream
 *     fetch bodies fine);
 *   · callers that can safely retry the request (idempotent GET replays,
 *     e.g. the exec event bridge's ?after= cursor) may additionally pass
 *     { forceXhr: true } after observing a stalled fetch — covering
 *     marker-less WebViews (see openExecEventStream's watchdog).
 */

/** Cached UA verdict — the UA string never changes within a page. */
let webviewCache: boolean | null = null;

/**
 * Best-effort Android-WebView detection. The classic "; wv)" token is in
 * every Android System WebView UA; "OnyxAgentShell" is the marker OUR APK
 * shell appends (MainActivity) so the app's own host is always detected,
 * even if a future Chromium drops the wv token from reduced UAs.
 */
export function isAndroidWebView(): boolean {
  if (typeof navigator === "undefined") return false;
  if (webviewCache !== null) return webviewCache;
  const ua = navigator.userAgent || "";
  webviewCache =
    ua.includes("; wv)") ||
    ua.includes("OnyxAgentShell") ||
    (/Android/.test(ua) && /WebView\//.test(ua));
  return webviewCache;
}

/** Tests only: clear the cached UA verdict (after stubbing the UA). */
export function resetWebViewDetection(): void {
  webviewCache = null;
}

export interface StreamingFetchOptions {
  /** Skip fetch() entirely and run the request over XHR-onprogress. */
  forceXhr?: boolean;
}

/**
 * fetch()-compatible streaming request. Returns a REAL Response in both
 * modes — in XHR mode the body is a ReadableStream filled progressively
 * from XHR onprogress events, so downstream getReader() consumers see
 * each chunk the moment the network delivers it.
 */
export async function streamingFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  opts?: StreamingFetchOptions,
): Promise<Response> {
  const useXhr = opts?.forceXhr === true || isAndroidWebView();
  if (!useXhr) {
    return globalThis.fetch(input, init);
  }

  // Normalize the arguments (callers may pass a URL string or a Request).
  let url: string;
  let method = init?.method ?? "GET";
  let headers = new Headers(init?.headers ?? {});
  let body: string | undefined;
  if (typeof Request !== "undefined" && input instanceof Request) {
    url = input.url;
    method = input.method;
    input.headers.forEach((v, k) => headers.set(k, v));
    if (init?.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
    body = input.body ? await cloneRequestText(input) : undefined;
  } else {
    url = String(input);
  }
  if (typeof init?.body === "string") body = init.body;
  else if (init?.body == null) body = undefined;
  else body = String(init.body); // Blob/ArrayBuffer callers don't exist in this app

  return xhrStreamingFetch(url, { method, headers, body, signal: init?.signal });
}

/** Request bodies in this app are always JSON strings; read once. */
async function cloneRequestText(req: Request): Promise<string | undefined> {
  try {
    return await req.text();
  } catch {
    return undefined;
  }
}

interface XhrRequestPlan {
  method: string;
  headers: Headers;
  body: string | undefined;
  signal?: AbortSignal | null;
}

/**
 * The XHR-onprogress transport. Semantics matched to the fetch lanes the
 * app relies on:
 *  · resolves as soon as response HEADERS are available (readyState 2) —
 *    the caller gets the Response immediately and reads the body as it
 *    grows;
 *  · network failure rejects with a TypeError (fetch parity);
 *  · a status outside 200..599 never reaches the Response constructor
 *    (file:// / status 0 → reject);
 *  · abort() on the caller's signal tears down the XHR and closes the
 *    body stream as done (fetch-parity read termination).
 */
function xhrStreamingFetch(url: string, plan: XhrRequestPlan): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(plan.method, url, true);
    // "text" keeps responseText readable DURING download (onprogress) —
    // the classic incremental-delivery lane that works in every WebView.
    xhr.responseType = "text";
    for (const [k, v] of plan.headers.entries()) {
      if (isForbiddenXhrHeader(k)) continue;
      try {
        xhr.setRequestHeader(k, v);
      } catch {
        /* a provider's exotic header value — skip, never fail the stream */
      }
    }

    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let delivered = 0;
    let headersSettled = false;
    let streamDone = false;

    const closeStream = () => {
      if (streamDone || !controller) return;
      streamDone = true;
      try {
        controller.close();
      } catch {
        /* already closed by cancel() */
      }
    };
    const failStream = (err: unknown) => {
      if (streamDone || !controller) return;
      streamDone = true;
      try {
        controller.error(err);
      } catch {
        /* reader already released */
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        // The reader gave up (consumer cancelled) — kill the transfer.
        try {
          xhr.abort();
        } catch {
          /* already gone */
        }
      },
    });

    const deliver = () => {
      // responseText only ever contains fully-decoded characters (the
      // engine holds partial multi-byte sequences back), so slicing by
      // character length never splits a code point.
      const text = xhr.responseText ?? "";
      if (text.length > delivered && controller && !streamDone) {
        controller.enqueue(encoder.encode(text.slice(delivered)));
        delivered = text.length;
      }
    };

    const resolveHeaders = () => {
      if (headersSettled) return;
      if (xhr.status === 0) return; // no HTTP answer (yet) — wait for onloadend/onerror
      headersSettled = true;
      const headers = new Headers();
      const raw = xhr.getAllResponseHeaders() ?? "";
      for (const line of raw.split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
      }
      // Response() rejects status 0 and 1xx — readyState 2 with a real
      // status means a full 200..5xx answer is streaming in.
      resolve(new Response(stream, { status: xhr.status, statusText: xhr.statusText || "OK", headers }));
    };

    xhr.onreadystatechange = () => {
      if (xhr.readyState === 2 /* HEADERS_RECEIVED */) resolveHeaders();
    };
    xhr.onprogress = () => {
      resolveHeaders();
      deliver();
    };
    xhr.onloadend = () => {
      deliver(); // flush the final tail
      if (!headersSettled) {
        // Never got an HTTP answer — network-level failure (fetch parity:
        // reject with TypeError, never resolve a status-0 Response).
        reject(new TypeError("Network request failed (XHR)"));
        return;
      }
      closeStream();
    };
    xhr.onerror = () => {
      if (!headersSettled) {
        reject(new TypeError("Network request failed (XHR)"));
      } else {
        failStream(new TypeError("Network request failed (XHR)"));
      }
    };
    xhr.onabort = () => {
      closeStream(); // a deliberate abort ends the read cleanly
    };

    const signal = plan.signal ?? null;
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          try {
            xhr.abort();
          } catch {
            /* already done */
          }
        },
        { once: true },
      );
    }

    try {
      xhr.send(plan.body);
    } catch (err) {
      reject(err instanceof Error ? err : new TypeError("XHR send failed"));
    }
  });
}

/** Headers the XHR spec forbids setting — setting them throws. */
const FORBIDDEN_XHR_HEADERS = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "permissions-policy",
  "proxy-*",
  "referer",
  "sec-*",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "via",
]);

function isForbiddenXhrHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (FORBIDDEN_XHR_HEADERS.has(n)) return true;
  if (n.startsWith("proxy-") || n.startsWith("sec-")) return true;
  return false;
}
