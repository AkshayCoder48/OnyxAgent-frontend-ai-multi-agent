/**
 * OnyxBase Files client — chunked-upload tests (the 413 fix).
 *
 * User report: "uploading ANY file size file is giving 413 upload failed".
 * Root cause: every upload was ONE multipart POST; OnyxBase runs on Vercel
 * whose edge rejects bodies over ~4.5MB — before OnyxBase's own 50MB/2GB
 * per-file limit applies. The client now routes ≥4MB files through
 * `/api/files/upload/init|chunk|complete` (4MB chunks, every request safely
 * under the edge) and retries the small path via chunks on a 413.
 *
 * Transport is a mocked global fetch — no network, no real key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnyxBaseFiles, SINGLE_SHOT_MAX_BYTES, type OnyxBaseFile } from "./files-client";
import { OnyxBaseError } from "./kv-client";

// ---------------------------------------------------------------------------
// Fetch mocking.
// ---------------------------------------------------------------------------

type MockCall = { method: string; url: URL; bodyKind: "json" | "form" | "raw" | null; json?: unknown };

let calls: MockCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(handler: (call: MockCall, index: number) => Response | Promise<Response>) {
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? new URL(input) : new URL(String(input));
    let bodyKind: MockCall["bodyKind"] = null;
    let json: unknown;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") {
        bodyKind = "json";
        try {
          json = JSON.parse(init.body);
        } catch {
          bodyKind = "raw";
        }
      } else if (init.body instanceof FormData) {
        bodyKind = "form";
      } else {
        bodyKind = "raw";
      }
    }
    calls.push({ method: (init?.method ?? "GET").toUpperCase(), url, bodyKind, json });
    return handler(calls[calls.length - 1]!, calls.length - 1);
  };
  vi.stubGlobal("fetch", vi.fn(impl));
  return () => vi.unstubAllGlobals();
}

const FILE_FIXTURE: OnyxBaseFile = { id: "rec_1", fileId: "f_abc", name: "big.bin", size: 9 };

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OnyxBaseFiles.upload — 413 fix via the chunked protocol", () => {
  it("small files stay on the single-shot multipart path", async () => {
    const restore = mockFetch(() => jsonResponse({ file: FILE_FIXTURE }));
    try {
      const client = new OnyxBaseFiles("kv_live_test");
      const file = await client.upload(new Blob([new Uint8Array(1024)], { type: "text/plain" }), {
        name: "small.txt",
      });
      expect(file.id).toBe("rec_1");
      expect(calls.map((c) => c.url.pathname)).toEqual(["/v1/files"]);
      expect(calls[0]!.bodyKind).toBe("form");
    } finally {
      restore();
    }
  });

  it("files ≥ 4MB use init → chunks → complete with the live contract shapes", async () => {
    // 9MB → server echoes chunkSize 4MB → 3 chunks.
    const bytes = new Uint8Array(SINGLE_SHOT_MAX_BYTES + 5 * 1024 * 1024);
    const progress: Array<[number, number]> = [];
    const restore = mockFetch((call) => {
      const p = call.url.pathname;
      if (p === "/api/files/upload/init") {
        return jsonResponse({ uploadId: "u-123", chunkSize: SINGLE_SHOT_MAX_BYTES, chunkCount: 3, storageMode: "server", maxUploadBytes: 50 * 1024 * 1024 });
      }
      if (p === "/api/files/upload/chunk") {
        return jsonResponse({ messageId: 10 + Number(call.url.searchParams.get("index")), fileId: "chunk_f", storageMode: "server", bytes: 0 });
      }
      if (p === "/api/files/upload/complete") {
        return jsonResponse({ ok: true, file: FILE_FIXTURE });
      }
      return jsonResponse({ ok: false }, 500);
    });
    try {
      const client = new OnyxBaseFiles("kv_live_test");
      const file = await client.upload(new Blob([bytes], { type: "application/octet-stream" }), {
        name: "big.bin",
        label: "agency archive",
        onProgress: (u, t) => progress.push([u, t]),
      });
      expect(file.id).toBe("rec_1");

      const paths = calls.map((c) => c.url.pathname);
      expect(paths[0]).toBe("/api/files/upload/init");
      expect(paths.filter((p) => p === "/api/files/upload/chunk")).toHaveLength(3);
      expect(paths[paths.length - 1]).toBe("/api/files/upload/complete");

      // init body per the live OpenAPI
      const init = calls[0]!.json as Record<string, unknown>;
      expect(init).toMatchObject({ fileName: "big.bin", size: bytes.byteLength, mimeType: "application/octet-stream", label: "agency archive" });

      // chunk query params per the live OpenAPI
      for (let i = 0; i < 3; i++) {
        const c = calls[1 + i]!;
        expect(c.url.searchParams.get("uploadId")).toBe("u-123");
        expect(c.url.searchParams.get("index")).toBe(String(i));
        expect(c.url.searchParams.get("chunkCount")).toBe("3");
        expect(c.bodyKind).toBe("raw");
      }

      // complete carries the receipts
      const complete = calls[calls.length - 1]!.json as { uploadId: string; chunkCount: number; chunks: Array<{ index: number; messageId: number }> };
      expect(complete.uploadId).toBe("u-123");
      expect(complete.chunkCount).toBe(3);
      expect(complete.chunks.map((c) => c.index)).toEqual([0, 1, 2]);
      expect(complete.chunks.map((c) => c.messageId)).toEqual([10, 11, 12]);

      // progress reports every chunk and the final total is exact
      expect(progress).toHaveLength(3);
      expect(progress[progress.length - 1]).toEqual([bytes.byteLength, bytes.byteLength]);
    } finally {
      restore();
    }
  });

  it("a 413 from the small path automatically falls back to chunks", async () => {
    const small = new Blob([new Uint8Array(1024)], { type: "text/plain" });
    let asked = 0;
    const restore = mockFetch((call) => {
      const p = call.url.pathname;
      if (p === "/v1/files") {
        asked++;
        return new Response(JSON.stringify({ error: "Request body too large" }), { status: 413 });
      }
      if (p === "/api/files/upload/init") {
        return jsonResponse({ uploadId: "u-2", chunkSize: SINGLE_SHOT_MAX_BYTES, chunkCount: 1, storageMode: "server", maxUploadBytes: 0 });
      }
      if (p === "/api/files/upload/chunk") {
        return jsonResponse({ messageId: 7, fileId: "c", storageMode: "server", bytes: 0 });
      }
      if (p === "/api/files/upload/complete") {
        return jsonResponse({ ok: true, file: FILE_FIXTURE });
      }
      return jsonResponse({}, 500);
    });
    try {
      const client = new OnyxBaseFiles("kv_live_test");
      const file = await client.upload(small, { name: "s.txt" });
      expect(file.id).toBe("rec_1");
      expect(asked).toBeGreaterThanOrEqual(1); // the small path was tried first
      expect(calls.map((c) => c.url.pathname)).toContain("/api/files/upload/complete");
    } finally {
      restore();
    }
  });

  it("a failed chunk ABORTS the upload (staged Telegram documents freed) and throws the honest error", async () => {
    const bytes = new Uint8Array(SINGLE_SHOT_MAX_BYTES * 2);
    const restore = mockFetch((call) => {
      const p = call.url.pathname;
      if (p === "/api/files/upload/init") {
        return jsonResponse({ uploadId: "u-9", chunkSize: SINGLE_SHOT_MAX_BYTES, chunkCount: 2, storageMode: "server" });
      }
      if (p === "/api/files/upload/chunk") {
        return call.url.searchParams.get("index") === "0"
          ? jsonResponse({ messageId: 1, fileId: "c1", storageMode: "server", bytes: 0 })
          : new Response(JSON.stringify({ error: "telegram stream died" }), { status: 502 });
      }
      if (p === "/api/files/upload/abort") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({}, 500);
    });
    try {
      const client = new OnyxBaseFiles("kv_live_test");
      await expect(
        client.upload(new Blob([bytes], { type: "application/octet-stream" }), { name: "x.bin" }),
      ).rejects.toBeInstanceOf(OnyxBaseError);

      const abort = calls.find((c) => c.url.pathname === "/api/files/upload/abort");
      expect(abort).toBeDefined();
      const body = abort!.json as { uploadId: string; chunks: Array<{ messageId: number }> };
      expect(body.uploadId).toBe("u-9");
      expect(body.chunks).toEqual([{ messageId: 1, storageMode: "server" }]); // only the RECEIPTED chunk
      expect(calls.some((c) => c.url.pathname === "/api/files/upload/complete")).toBe(false);
    } finally {
      restore();
    }
  });

  it("reports a clear PAYLOAD_TOO_LARGE before uploading when init caps maxUploadBytes", async () => {
    const bytes = new Uint8Array(SINGLE_SHOT_MAX_BYTES * 2);
    const restore = mockFetch((call) => {
      if (call.url.pathname === "/api/files/upload/init") {
        return jsonResponse({ uploadId: "u-cap", chunkSize: SINGLE_SHOT_MAX_BYTES, chunkCount: 2, storageMode: "server", maxUploadBytes: SINGLE_SHOT_MAX_BYTES });
      }
      return jsonResponse({}, 500);
    });
    try {
      const client = new OnyxBaseFiles("kv_live_test");
      await expect(
        client.upload(new Blob([bytes], { type: "application/octet-stream" }), { name: "too-big.bin" }),
      ).rejects.toThrow(/accepts up to/i);
      // No chunk was ever staged.
      expect(calls.some((c) => c.url.pathname === "/api/files/upload/chunk")).toBe(false);
    } finally {
      restore();
    }
  });
});
