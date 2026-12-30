/**
 * GenUI media utilities — units (media PRD §3/§9).
 *
 * The URL gate is the security boundary for every media renderer: a
 * javascript:/vbscript:/data:text URL must NEVER reach a DOM attribute.
 */

import { describe, expect, it } from "vitest";
import {
  detectMediaKind,
  formatBytes,
  normalizeMediaUrl,
  prettyFileName,
} from "./media";

describe("normalizeMediaUrl", () => {
  it("allows http, https, relative, blob and data:image URLs", () => {
    expect(normalizeMediaUrl("https://example.com/a.mp3")).toBe("https://example.com/a.mp3");
    expect(normalizeMediaUrl("http://example.com/a.mp3")).toBe("http://example.com/a.mp3");
    expect(normalizeMediaUrl("/files/local.wav")).toBe("/files/local.wav");
    expect(normalizeMediaUrl("blob:https://x/abc")).toBe("blob:https://x/abc");
    expect(normalizeMediaUrl("data:image/png;base64,AAA")).toBe(
      "data:image/png;base64,AAA",
    );
  });

  it("blocks dangerous schemes and junk", () => {
    expect(normalizeMediaUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeMediaUrl("vbscript:x")).toBeNull();
    expect(normalizeMediaUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeMediaUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(normalizeMediaUrl("")).toBeNull();
    expect(normalizeMediaUrl(null)).toBeNull();
    expect(normalizeMediaUrl("not a url ::")).toBeNull();
  });

  it("trims whitespace", () => {
    expect(normalizeMediaUrl("  https://example.com/a.mp3  ")).toBe(
      "https://example.com/a.mp3",
    );
  });
});

describe("detectMediaKind", () => {
  it("detects audio extensions (query strings stripped)", () => {
    expect(detectMediaKind("https://x.test/song.mp3?token=1")).toBe("audio");
    expect(detectMediaKind("https://x.test/song.wav")).toBe("audio");
    expect(detectMediaKind("https://x.test/song.ogg#frag")).toBe("audio");
    expect(detectMediaKind("https://x.test/a.m4a")).toBe("audio");
    expect(detectMediaKind("https://x.test/a.flac")).toBe("audio");
  });

  it("detects video / pdf / text / json / csv / markdown", () => {
    expect(detectMediaKind("https://x.test/v.mp4")).toBe("video");
    expect(detectMediaKind("https://x.test/v.webm")).toBe("video");
    expect(detectMediaKind("https://x.test/doc.pdf")).toBe("pdf");
    expect(detectMediaKind("https://x.test/readme.txt")).toBe("text");
    expect(detectMediaKind("https://x.test/data.json")).toBe("json");
    expect(detectMediaKind("https://x.test/rows.csv")).toBe("csv");
    expect(detectMediaKind("https://x.test/guide.md")).toBe("markdown");
  });

  it("prefers an explicit MIME hint over the extension", () => {
    expect(detectMediaKind("https://x.test/get?f=1", "audio/mpeg")).toBe("audio");
    expect(detectMediaKind("https://x.test/blob", "video/mp4")).toBe("video");
    expect(detectMediaKind("https://x.test/x.bin", "application/pdf")).toBe("pdf");
  });

  it("returns unknown for no extension / junk", () => {
    expect(detectMediaKind("https://x.test/noext")).toBe("unknown");
    expect(detectMediaKind("")).toBe("unknown");
  });
});

describe("prettyFileName", () => {
  it("extracts the last path segment with query stripped + decoding", () => {
    expect(prettyFileName("https://x.test/a/b/song%20name.mp3?token=1")).toBe(
      "song name.mp3",
    );
    expect(prettyFileName("https://x.test/report.pdf#page=2")).toBe("report.pdf");
  });
});

describe("formatBytes", () => {
  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(1048576)).toBe("1.0 MB");
    expect(formatBytes("5242880")).toBe("5.0 MB");
    expect(formatBytes(undefined)).toBe("");
    expect(formatBytes("junk")).toBe("");
  });
});
