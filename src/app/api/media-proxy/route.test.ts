/**
 * /api/media-proxy tests — the "invisible image/video search thumbnails"
 * fix (user report 2026-12-20: "Some images of image and video search
 * aren't visible idk I think cors issue", e.g.
 * http://ancensored.com/files/images/vthumbs/….full.jpg).
 *
 * The relay exists because third-party image URLs die in the browser three
 * ways, all reproduced/pinned here at the routing level:
 *   1. MIXED CONTENT / CSP — http:// thumbnails blocked on https pages
 *      (the app CSP allows img-src https: only) → the proxy serves the
 *      image same-origin, so it always loads.
 *   2. HOTLINK PROTECTION — hosts that 403 Referer-carrying requests get
 *      a NO-Referer, browser-UA server fetch.
 *   3. PROTOCOL FLIP — http-only CDNs (the reported host has no TLS at
 *      all) fall back to the mirrored scheme.
 *
 * Safety contract (it must not become an open proxy):
 *   - SSRF: localhost / RFC1918 / link-local / metadata hosts → 403.
 *   - Non-image content-type → 415 (or a placeholder PNG for dead hosts).
 *   - Missing/invalid url → 400; non-http(s) scheme → 400.
 *   - Responses are image-typed + nosniff + hard sandboxed (default-src 'none').
 *
 * `fetch` is stubbed with a URL-routing fake — no network is touched.
 * DNS lookups are stubbed public (1.2.3.4) except the SSRF cases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---- Module under test + helpers ------------------------------------------
import { GET, HEAD } from "./route";
import { proxiedImageUrl } from "@/lib/media-proxy";

// node:dns stub — everything public unless the test says otherwise.
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) =>
    [{ address: host.includes("private") ? "192.168.1.5" : "1.2.3.4", family: 4 }],
  ),
}));

const realFetch = globalThis.fetch;
const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

function imageResponse(bytes: number[], type = "image/jpeg") {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": type },
  });
}

const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];

function makeReq(url: string) {
  return new Request(`http://localhost:3000/api/media-proxy?url=${encodeURIComponent(url)}`) as never;
}

beforeEach(() => {
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  fetchMock.mockReset();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("GET /api/media-proxy — the visible-thumbnail contract", () => {
  it("relays an http:// image same-origin with no Referer header", async () => {
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        "http://ancensored.com/files/images/vthumbs/c/edcf42815a7dec0508ae86b5ba57d861_full.jpg",
      );
      // NO Referer and a browser-like UA — the hotlink-protection fix.
      const headers = init?.headers as Record<string, string>;
      expect(headers["referer"]).toBeUndefined();
      expect(headers["user-agent"]).toContain("Mozilla/5.0");
      return imageResponse(JPEG);
    });
    const res = await GET(makeReq(
      "http://ancensored.com/files/images/vthumbs/c/edcf42815a7dec0508ae86b5ba57d861_full.jpg",
    ));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // The relayed image must be sandboxed so a hostile host can't ride it.
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("cache-control")).toContain("max-age");
  });

  it("HOTLINK LADDER: a 403 with no Referer retries with a same-site Referer (rule34.xxx case)", async () => {
    const seen: Array<{ url: string; referer?: string }> = [];
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: String(input), referer: headers["referer"] });
      // Referer-less request → 403 (host REQUIRES its own Referer);
      // same-site Referer → real image.
      if (!headers["referer"]) return jsonResponse({ blocked: true }, 403);
      return imageResponse(JPEG);
    });
    const res = await GET(makeReq("https://rule34.xxx/images/thumb.jpg"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(seen).toHaveLength(2);
    expect(seen[0].referer).toBeUndefined();
    expect(seen[1].referer).toBe("https://rule34.xxx/");
  });

  it("HOTLINK LADDER: a 200-OK HTML anti-bot page is retried with the same-site Referer and then succeeds", async () => {
    const seen: Array<{ referer?: string }> = [];
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ referer: headers["referer"] });
      if (!headers["referer"])
        return new Response("<html>enable js</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      return imageResponse(JPEG);
    });
    const res = await GET(makeReq("https://img.example.net/pic.jpg"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(seen).toHaveLength(2);
  });

  it("HOTLINK LADDER: an explicit ?ref= page URL is sent as the third rung's Referer", async () => {
    const seen: Array<{ referer?: string }> = [];
    fetchMock.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ referer: headers["referer"] });
      if (headers["referer"] !== "https://gallery.example.org/page") return jsonResponse({}, 403);
      return imageResponse(JPEG);
    });
    const req = new Request(
      "http://localhost:3000/api/media-proxy?url=" +
        encodeURIComponent("https://cdn.example.org/pic.jpg") +
        "&ref=" + encodeURIComponent("https://gallery.example.org/page"),
    );
    const res = await GET(req as never);
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.referer)).toEqual([
      undefined,
      "https://cdn.example.org/",
      "https://gallery.example.org/page",
    ]);
  });

  it("falls back to the mirrored protocol when the first attempt fails at the network layer", async () => {
    const seen: string[] = [];
    fetchMock.mockImplementation(async (input: string | URL) => {
      seen.push(String(input));
      if (String(input).startsWith("http:")) throw new TypeError("fetch failed");
      return imageResponse(JPEG, "image/webp");
    });
    const res = await GET(makeReq("http://cdn.example.com/thumb.jpg"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(seen[0]).toBe("http://cdn.example.com/thumb.jpg");
    expect(seen[1]).toBe("https://cdn.example.com/thumb.jpg");
  });

  it("does NOT retry https when the host answers a definite 404", async () => {
    const seen: string[] = [];
    fetchMock.mockImplementation(async (input: string | URL) => {
      seen.push(String(input));
      return jsonResponse({ gone: true }, 404, { "content-type": "image/jpeg" });
    });
    const res = await GET(makeReq("https://dead.example.com/x.jpg"));
    // Dead upstream → placeholder PNG (a real image stream) so carousels
    // degrade to a muted tile instead of a torn-image icon.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-media-proxy")).toBe("upstream-missing");
    expect(seen).toHaveLength(1);
  });

  it("refuses non-image content (415) — never an open proxy for HTML", async () => {
    // A FRESH Response per call (real fetch never shares a body stream).
    fetchMock.mockImplementation(async () =>
      new Response("<script>alert(1)</script>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const res = await GET(makeReq("https://evil.example.com/page.html"));
    expect(res.status).toBe(415);
  });

  it("accepts a missing content-type when the magic bytes are a real image", async () => {
    fetchMock.mockResolvedValue(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
        status: 200,
        headers: {},
      }),
    );
    const res = await GET(makeReq("https://no-ct.example.com/pic.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("rejects missing url (400), non-http schemes (400), and oversized URLs (414)", async () => {
    const missing = await GET(new Request("http://localhost:3000/api/media-proxy") as never);
    expect(missing.status).toBe(400);
    const ftp = await GET(makeReq("ftp://example.com/a.jpg"));
    expect(ftp.status).toBe(400);
    const huge = await GET(makeReq("https://example.com/" + "a".repeat(2100)));
    expect(huge.status).toBe(414);
  });

  it("SSRF: private hosts are refused — localhost, RFC1918, link-local, metadata", async () => {
    for (const host of [
      "http://localhost/x.jpg",
      "http://127.0.0.1/x.jpg",
      "http://192.168.1.1/x.jpg",
      "http://10.0.0.5/x.jpg",
      "http://172.16.0.9/x.jpg",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/x.jpg",
      "https://metadata.google.internal/x",
      "https://private.example.com/x.jpg", // DNS stubbed to 192.168.1.5
    ]) {
      const res = await GET(makeReq(host));
      expect(res.status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("HEAD mirrors GET (cheap cache warmers)", async () => {
    fetchMock.mockResolvedValue(imageResponse(JPEG));
    const res = await HEAD(makeReq("https://pics.example.com/t.webp"));
    expect(res.status).toBe(200);
  });
});

describe("proxiedImageUrl — the client-side routing rule", () => {
  it("rewrites every http(s) image to the same-origin relay", () => {
    expect(proxiedImageUrl("http://ancensored.com/files/images/vthumbs/x_full.jpg")).toBe(
      "/api/media-proxy?url=" + encodeURIComponent("http://ancensored.com/files/images/vthumbs/x_full.jpg"),
    );
    expect(proxiedImageUrl("https://tse3.mm.bing.net/th/id/OIP.Zw6b")).toBe(
      "/api/media-proxy?url=" + encodeURIComponent("https://tse3.mm.bing.net/th/id/OIP.Zw6b"),
    );
  });

  it("passes through data:, blob:, and same-origin sources untouched", () => {
    expect(proxiedImageUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(proxiedImageUrl("blob:https://x/1")).toBe("blob:https://x/1");
    expect(proxiedImageUrl("/api/other/asset.png")).toBe("/api/other/asset.png");
  });

  it("returns null for empty/missing sources (callers render the placeholder)", () => {
    expect(proxiedImageUrl(undefined)).toBeNull();
    expect(proxiedImageUrl(null)).toBeNull();
    expect(proxiedImageUrl("")).toBeNull();
    expect(proxiedImageUrl("   ")).toBeNull();
  });
});
