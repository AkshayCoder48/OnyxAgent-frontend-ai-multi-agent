"use client";

/**
 * LOCAL MEDIA TOOLKIT (PRD §2, 2026-12-17) — local-first image/video/OCR
 * processing that runs INSIDE the agent's E2B sandbox. No external media
 * APIs, no cloud uploads: FFmpeg/FFprobe for video, Tesseract for OCR,
 * Pillow for image analysis. Dependencies are baked into the sandbox
 * template AND installed on demand when a sandbox predates them.
 *
 * Tools (available to the main agent AND subagents — full parity):
 *   local_ocr        — text extraction from images/screenshots/scans:
 *                      multiple languages, batch, bounding boxes + confidences,
 *                      page numbers for batches, TXT/JSON/TSV export, rotated +
 *                      low-res preprocessing.
 *   video_to_frames  — a video → continuous PNG frame sequence: fixed
 *                      interval, every-Nth frame, explicit timestamps, fps mode,
 *                      start/end window, resolution, max-frame cap, contact
 *                      sheet + per-frame metadata JSON (original timestamps).
 *   video_tools      — info / trim / merge / compress / convert / resize /
 *                      thumbnail / extract_audio / remove_audio / add_audio /
 *                      compare (frame-difference metrics) / contact_sheet.
 *   image_tools      — info (dimensions, dominant colors, perceptual hash) /
 *                      convert (png·jpeg·webp·avif·tiff, batch) /
 *                      process (resize, crop, rotate, flip, compress, thumbnail,
 *                      strip_metadata, tile, split, merge, aspect) /
 *                      compare (perceptual similarity + pixel-diff map +
 *                      duplicate detection) / contact_sheet.
 *
 * Engineering rules (PRD §2.6):
 *   · memory-aware — FFmpeg/Pillow stream; whole videos are NEVER loaded.
 *   · every generated file lands in the workspace (registered via
 *     bumpWorkspaceVersion) so the file manager sees it; nothing the user
 *     expects to keep is auto-cleaned.
 *   · bounded execution (per-op timeouts), honest errors with real stderr.
 */

import { registerTool, type ToolContext } from "./registry";
import { chatSandboxForCtx } from "@/lib/e2b/sandbox-rotation";
import { bumpWorkspaceVersion } from "./workspace-snapshot";
import type { ToolResult } from "@/types";

// ---------------------------------------------------------------------------
// Shared helpers.
// ---------------------------------------------------------------------------

const NO_KEY_ERROR =
  "E2B Sandbox API key not configured. The key may be set but the vault is locked — try refreshing the page.";

/** Workspace-relative path only (mirrors e2b_files safePath). */
function safePath(p: unknown, fallback = "."): string {
  if (typeof p !== "string" || !p.trim()) return fallback;
  let cleaned = p.trim();
  cleaned = cleaned.replace(/^\/home\/user\/+/, "");
  cleaned = cleaned.replace(/^\/+/, "");
  if (cleaned.includes("..")) {
    throw new Error(`Path traversal not allowed: ${p}`);
  }
  return cleaned || fallback;
}

/** POSIX single-quote (safe for sh/dash/ffmpeg args). */
function q(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

interface ShResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
}

/** Run a shell command in the chat's sandbox (cwd /home/user). */
async function runSh(ctx: ToolContext, command: string, timeoutSec = 300): Promise<ShResult> {
  const sbx = await chatSandboxForCtx(ctx);
  if (!sbx) throw new Error(NO_KEY_ERROR);
  return sbx.client.exec(command, { timeout: timeoutSec });
}

/**
 * Dependency bootstrap — the template bakes these in; sandboxes created
 * from older templates get them on demand (passwordless sudo on the
 * code-interpreter image). Returns an error string when a dependency is
 * missing AND cannot be installed; null when everything is ready.
 */
async function ensureMediaDeps(
  ctx: ToolContext,
  need: Array<"ffmpeg" | "tesseract" | "python3" | "pillow">,
): Promise<string | null> {
  const checks: Record<string, string> = {
    ffmpeg: "command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null",
    tesseract: "command -v tesseract >/dev/null",
    python3: "command -v python3 >/dev/null",
    pillow: "python3 -c 'import PIL' 2>/dev/null",
  };
  const probe = need.map((n) => `(${checks[n]!}) || echo "MISSING:${n}"`).join(";");
  const res = await runSh(ctx, probe, 60);
  const absent = Array.from(new Set((res.stdout.match(/MISSING:(\w+)/g) ?? []).map((m) => m.split(":")[1]!)));
  if (absent.length === 0) return null;

  const aptPkgs: string[] = [];
  if (absent.includes("ffmpeg")) aptPkgs.push("ffmpeg");
  if (absent.includes("tesseract")) aptPkgs.push("tesseract-ocr");
  const installCmds: string[] = [];
  if (aptPkgs.length > 0) {
    installCmds.push(
      `sudo -n apt-get update -qq && sudo -n apt-get install -y -qq --no-install-recommends ${aptPkgs.join(" ")}`,
    );
  }
  if (absent.includes("pillow")) {
    installCmds.push("pip install --quiet pillow 2>/dev/null || pip3 install --quiet pillow");
  }
  if (installCmds.length === 0) return null;
  const install = await runSh(ctx, installCmds.join(" && "), 420);
  if (install.exit_code !== 0) {
    return `Missing local media dependencies (${absent.join(", ")}) and on-demand install failed: ${
      install.stderr.trim().split("\n").slice(-2).join(" | ") || "no stderr"
    }. The sandbox template (e2b-template/Dockerfile) bakes ffmpeg + tesseract-ocr + pillow in — rebuilding it fixes this permanently.`;
  }
  return null;
}

/** Fail-fast wrapper: returns {error} on non-zero exit with real stderr. */
function shError(what: string, res: ShResult): { success: false; output: null; error: string } {
  const tail = (res.stderr || res.stdout || "").trim().split("\n").slice(-3).join(" | ");
  return { success: false, output: null, error: `${what} failed (exit ${res.exit_code})${tail ? `: ${tail}` : ""}` };
}

/** Parse the LAST JSON line a python driver printed. */
function parsePyJson(stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line.startsWith("{") || line.startsWith("[")) {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        /* keep looking upward */
      }
    }
  }
  throw new Error(`the driver returned no parsable result: ${stdout.slice(0, 300)}`);
}

/** Common success path: bump the workspace file manager + return payload. */
function done(output: Record<string, unknown>, filesCreated: boolean): ToolResult {
  if (filesCreated) bumpWorkspaceVersion();
  return { success: true, output };
}

// ---------------------------------------------------------------------------
// local_ocr — local OCR (Tesseract), no external API.
// ---------------------------------------------------------------------------

registerTool(
  "local_ocr",
  `Extract text from images using LOCAL OCR (Tesseract — no external API, nothing uploaded). Works on screenshots, photos, scanned documents and multi-image batches. Returns the extracted text per image plus, when \`with_boxes\` is true, structured regions with bounding-box coordinates and confidence scores; page numbers track batches. Rotated/low-resolution inputs get automatic preprocessing (upscale + grayscale + contrast) when \`enhance\` is true (default). Exports the combined result as a workspace TXT/JSON file on request. Languages: any installed Tesseract pack ("eng", "eng+osd", …).`,
  {
    type: "object",
    properties: {
      images: {
        type: "array",
        items: { type: "string" },
        description: "Image path(s) in the workspace (png/jpg/webp/bmp/tiff).",
      },
      languages: {
        type: "string",
        description: 'Tesseract language pack(s), "+"-joined (default "eng"; e.g. "eng+osd").',
        default: "eng",
      },
      with_boxes: {
        type: "boolean",
        description: "Include per-word bounding boxes + confidence scores (default true).",
        default: true,
      },
      enhance: {
        type: "boolean",
        description: "Preprocess (upscale + grayscale + contrast) for low-res/rotated scans (default true).",
        default: true,
      },
      export_format: {
        type: "string",
        enum: ["none", "txt", "json"],
        description: "Also write the combined result as a workspace file (default none).",
        default: "none",
      },
    },
    required: ["images"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<ToolResult> => {
    const rawList = Array.isArray(args.images) ? (args.images as unknown[]) : [args.images];
    const images = (rawList.filter((p) => typeof p === "string" && (p as string).trim()) as string[]).map((p) =>
      safePath(p, ""),
    );
    if (images.length === 0) return { success: false, output: null, error: "images: at least one image path is required" };
    const langs = String(args.languages ?? "eng").replace(/[^a-zA-Z+_-]/g, "") || "eng";
    const withBoxes = (args.with_boxes as boolean) ?? true;
    const enhance = (args.enhance as boolean) ?? true;
    const exportFormat = String(args.export_format ?? "none");

    const depsErr = await ensureMediaDeps(ctx, ["tesseract", "python3", "pillow"]);
    if (depsErr) return { success: false, output: null, error: depsErr };

    // One python driver: optional preprocessing (Pillow), then tesseract
    // TSV (boxes + confidences) and plain text, batch-capable.
    const script = `
import json, os, subprocess, sys, tempfile
IMAGES, LANGS, BOXES, ENHANCE = sys.argv[1], sys.argv[2], sys.argv[3] == "1", sys.argv[4] == "1"
images = json.loads(IMAGES)
from PIL import Image, ImageOps, ImageFilter

def preprocess(p):
    try:
        im = Image.open(p)
        if max(im.size) < 1200:
            scale = max(2, 1200 // max(im.size))
            im = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
        im = ImageOps.grayscale(im)
        im = ImageOps.autocontrast(im)
        im = im.filter(ImageFilter.MedianFilter(3))
        out = tempfile.NamedTemporaryFile(suffix=".png", delete=False).name
        im.save(out)
        return out
    except Exception:
        return p

results = []
for i, p in enumerate(images):
    src, tmp = p, None
    if ENHANCE:
        src = preprocess(p)
        tmp = src if src != p else None
    try:
        plain = subprocess.run(["tesseract", src, "stdout", "-l", LANGS],
                               capture_output=True, text=True, timeout=180)
        text = plain.stdout.strip()
        words = []
        if BOXES:
            tsv = subprocess.run(["tesseract", src, "stdout", "-l", LANGS, "tsv"],
                                 capture_output=True, text=True, timeout=180)
            for line in tsv.stdout.splitlines()[1:]:
                f = line.split("\\t")
                if len(f) >= 12 and f[11].strip():
                    try:
                        words.append({"text": f[11], "left": int(f[6]), "top": int(f[7]),
                                      "width": int(f[8]), "height": int(f[9]),
                                      "confidence": float(f[10])})
                    except ValueError:
                        pass
        confs = [w["confidence"] for w in words if w["confidence"] >= 0]
        results.append({"image": p, "page": i + 1, "text": text,
                        "regions": words if BOXES else None,
                        "mean_confidence": round(sum(confs) / len(confs), 1) if confs else None,
                        "warning": plain.stderr.strip() or None})
    except Exception as e:
        results.append({"image": p, "page": i + 1, "error": str(e)})
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
ok = [r for r in results if r.get("text")]
print(json.dumps({"pages": results,
                  "total_chars": sum(len(r.get("text", "")) for r in ok),
                  "pages_ok": len(ok), "pages_failed": len(results) - len(ok)}))
`;
    const pyArgs = [JSON.stringify(images), JSON.stringify(langs), withBoxes ? "1" : "0", enhance ? "1" : "0"]
      .map((a) => q(a))
      .join(" ");

    try {
      const res = await runSh(ctx, `python3 ${pyArgs} <<'PYEOF'\n${script}\nPYEOF`, 600);
      if (res.exit_code !== 0) return shError("OCR", res);
      const parsed = parsePyJson(res.stdout);

      let exported: string | undefined;
      if (exportFormat !== "none" && (parsed.pages_ok as number) > 0) {
        const base = (images[0] ?? "ocr").replace(/\.[^.]+$/, "") || "ocr";
        const outPath = `${base}_ocr.${exportFormat}`;
        const exp = await runSh(
          ctx,
          `python3 - ${q(JSON.stringify({ images, langs, format: exportFormat, base: outPath }))} <<'PYEOF'
import json, os, subprocess, sys
cfg = json.loads(sys.argv[1])
parts = []
for p in cfg["images"]:
    r = subprocess.run(["tesseract", p, "stdout", "-l", cfg["langs"]], capture_output=True, text=True)
    parts.append({"image": p, "text": r.stdout.strip()} if cfg["format"] == "json" else r.stdout.strip())
out = json.dumps({"pages": parts}, indent=1) if cfg["format"] == "json" else "\\n\\n".join(parts)
with open(cfg["base"], "w") as f:
    f.write(out)
print(cfg["base"])
PYEOF`,
          600,
        );
        if (exp.exit_code === 0) {
          exported = safePath(exp.stdout.trim().split("\n").pop(), "");
        }
      }

      return done(
        { ...parsed, languages: langs, ...(exported ? { exported_file: exported } : {}) },
        Boolean(exported),
      );
    } catch (err) {
      return { success: false, output: null, error: `OCR failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
  false,
  "media",
);

// ---------------------------------------------------------------------------
// video_to_frames — continuous PNG frame sequence (PRD §2.3).
// ---------------------------------------------------------------------------

registerTool(
  "video_to_frames",
  `Convert a video into a continuous sequence of PNG frames. Modes (pick exactly one): \`interval_seconds\` (one frame every N seconds — e.g. 1), \`every_nth_frame\`, \`fps\` (resample), or \`timestamps\` (exact second marks). Optional \`start_seconds\`/\`end_seconds\` window, \`max_frames\` cap, \`width\` scaling, PNG \`compression\` (0-9). ALWAYS writes frame_000001.png … (chronological) into an output directory, plus metadata.json with every frame's ORIGINAL video timestamp; optionally a contact_sheet.png. Handles variable-frame-rate videos; FFmpeg streams large videos (never fully loaded into memory). The frames are ready for local_ocr / image_tools downstream work.`,
  {
    type: "object",
    properties: {
      video: { type: "string", description: "Video path in the workspace." },
      interval_seconds: { type: "number", description: "One frame every N seconds (e.g. 1)." },
      every_nth_frame: { type: "number", description: "Every Nth frame of the source." },
      fps: { type: "number", description: "Resample to N frames per second." },
      timestamps: { type: "array", items: { type: "number" }, description: "Extract frames at these exact second marks." },
      start_seconds: { type: "number", description: "Window start (default 0)." },
      end_seconds: { type: "number", description: "Window end (default: video end)." },
      max_frames: { type: "number", description: "Stop after N frames (cap)." },
      width: { type: "number", description: "Scale frames to this width (height keeps ratio)." },
      compression: { type: "number", description: "PNG compression level 0-9 (default 6)." },
      contact_sheet: { type: "boolean", description: "Also generate contact_sheet.png (default false)." },
      output_dir: { type: "string", description: "Output directory (default frames/<video>_frames)." },
    },
    required: ["video"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<ToolResult> => {
    const video = safePath(args.video, "");
    if (!video) return { success: false, output: null, error: "video: a video path is required" };
    const depsErr = await ensureMediaDeps(ctx, ["ffmpeg"]);
    if (depsErr) return { success: false, output: null, error: depsErr };

    const interval = typeof args.interval_seconds === "number" ? args.interval_seconds : undefined;
    const nth = typeof args.every_nth_frame === "number" ? args.every_nth_frame : undefined;
    const fps = typeof args.fps === "number" ? args.fps : undefined;
    const timestamps = Array.isArray(args.timestamps)
      ? (args.timestamps as unknown[]).filter((t): t is number => typeof t === "number" && t >= 0)
      : undefined;
    const modes = [interval, nth, fps, timestamps].filter((m) => m !== undefined).length;
    if (modes > 1) {
      return { success: false, output: null, error: "Pick ONE extraction mode: interval_seconds, every_nth_frame, fps, or timestamps." };
    }

    const outDir = safePath(args.output_dir ?? `frames/${video.replace(/\.[^.]+$/, "")}_frames`, "");
    const startS = typeof args.start_seconds === "number" ? Math.max(0, args.start_seconds) : 0;
    const endS = typeof args.end_seconds === "number" && args.end_seconds > startS ? args.end_seconds : undefined;
    const maxF = typeof args.max_frames === "number" && args.max_frames > 0 ? Math.floor(args.max_frames) : 0;
    const width = typeof args.width === "number" && args.width > 0 ? Math.floor(args.width) : 0;
    const compression = Math.min(9, Math.max(0, Math.floor(Number(args.compression ?? 6))));
    const wantSheet = (args.contact_sheet as boolean) ?? false;

    try {
      // 1) Probe the video (also validates the path early).
      const probe = await runSh(ctx, `ffprobe -v error -print_format json -show_format -show_streams ${q(video)}`, 60);
      if (probe.exit_code !== 0) return shError(`Probing ${video}`, probe);
      const meta = JSON.parse(probe.stdout.trim());

      // 2) Build the select filter + extract.
      let vf: string;
      if (timestamps && timestamps.length > 0) {
        vf = `select='${timestamps.map((t) => `between(t\\,${t}\\,${t + 0.05})`).join("+")}'`;
      } else if (nth && nth > 0) {
        vf = `select='not(mod(n\\,${Math.floor(nth)}))'`;
      } else if (fps && fps > 0) {
        vf = `fps=${fps}`;
      } else if (interval && interval > 0) {
        vf = `fps=1/${interval}`;
      } else {
        vf = "null"; // every frame
      }
      const scale = width ? `,scale=${width}:-2` : "";
      const windowArg = endS !== undefined ? ` -t ${endS - startS}` : "";
      const cmd =
        `mkdir -p ${q(outDir)} && rm -f ${q(outDir)}/frame_*.png ${q(outDir)}/metadata.json ${q(outDir)}/contact_sheet.png && ` +
        `ffmpeg -hide_banner -loglevel error -ss ${startS}${windowArg} -i ${q(video)} -vf ${q(vf + scale)} ` +
        `-vsync vfr -compression_level ${compression}${maxF ? ` -frames:v ${maxF}` : ""} ` +
        `${q(`${outDir}/frame_%06d.png`)}`;
      const res = await runSh(ctx, cmd, 900);
      if (res.exit_code !== 0) return shError("Extracting frames", res);

      // 3) Frame list + original timestamps (+ optional contact sheet).
      const listRes = await runSh(
        ctx,
        `python3 - <<'PYEOF'
import json, os, re, subprocess
d = ${JSON.stringify(outDir)}
fps_v = None
try:
    p = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=r_frame_rate", "-of", "csv=p=0", ${JSON.stringify(video)}],
                       capture_output=True, text=True)
    n, dn = p.stdout.strip().split("/")
    fps_v = float(n) / float(dn)
except Exception:
    pass
frames = sorted(f for f in os.listdir(d) if re.fullmatch(r"frame_\\d+\\.png", f))
meta = {"video": ${JSON.stringify(video)}, "frame_rate_fps": fps_v, "frame_count": len(frames), "frames": []}
for i, f in enumerate(frames):
    ts = (i + 1) / fps_v if fps_v else None
    meta["frames"].append({"file": d + "/" + f, "index": i + 1,
                           "original_timestamp_s": round(ts, 3) if ts else None})
with open(os.path.join(d, "metadata.json"), "w") as fh:
    json.dump(meta, fh, indent=1)
print(json.dumps({"frame_count": len(frames), "output_dir": d}))
PYEOF`,
        120,
      );
      if (listRes.exit_code !== 0) return shError("Writing frame metadata", listRes);
      const summary = parsePyJson(listRes.stdout);
      const frameCount = (summary.frame_count as number) ?? 0;
      if (frameCount === 0) {
        return {
          success: false,
          output: null,
          error: `No frames were extracted from ${video} — check the window/mode arguments against the video (duration ${meta?.format?.duration ?? "?"}s).`,
        };
      }

      if (wantSheet) {
        await runSh(
          ctx,
          `ffmpeg -hide_banner -loglevel error -pattern_type glob -i ${q(`${outDir}/frame_*.png`)} ` +
            `-vf 'scale=320:180,tile=5x5:padding=6:color=white' -frames:v 1 ${q(`${outDir}/contact_sheet.png`)}`,
          300,
        );
      }

      return done(
        {
          ...summary,
          metadata_file: `${outDir}/metadata.json`,
          ...(wantSheet ? { contact_sheet: `${outDir}/contact_sheet.png` } : {}),
          video_info: {
            duration_s: meta?.format?.duration,
            streams: (meta?.streams ?? []).map((s: Record<string, unknown>) => ({
              codec: s.codec_name,
              type: s.codec_type,
              width: s.width,
              height: s.height,
              r_frame_rate: s.r_frame_rate,
            })),
          },
          note: `Frames are ready for image analysis/OCR — pass individual frames or the ${outDir}/ directory to local_ocr / image_tools.`,
        },
        true,
      );
    } catch (err) {
      return { success: false, output: null, error: `Frame extraction failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
  false,
  "media",
);

// ---------------------------------------------------------------------------
// video_tools — the local video-processing umbrella.
// ---------------------------------------------------------------------------

registerTool(
  "video_tools",
  `Local video toolkit (FFmpeg — runs in the sandbox, no external service). Operations: "info" (duration, resolution, fps, codecs, audio tracks, bitrate), "trim" (start/end seconds), "merge" (concat several videos — stream copy first, re-encode fallback), "compress" (CRF re-encode with size report), "convert" (mp4/webm/mov/mkv/gif), "resize" (width, keeps ratio), "thumbnail" (one frame as jpg), "extract_audio" (mp3), "remove_audio", "add_audio" (mux an audio track), "compare" (PSNR/SSIM frame-difference metrics between two videos), "contact_sheet" (grid preview). Every output lands in the workspace.`,
  {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [
          "info",
          "trim",
          "merge",
          "compress",
          "convert",
          "resize",
          "thumbnail",
          "extract_audio",
          "remove_audio",
          "add_audio",
          "compare",
          "contact_sheet",
        ],
        description: "Which video operation to run.",
      },
      video: { type: "string", description: "Primary video path (all operations except merge/compare)." },
      videos: { type: "array", items: { type: "string" }, description: "Video paths for merge/compare (exactly 2 for compare)." },
      audio: { type: "string", description: "Audio track path (add_audio)." },
      start_seconds: { type: "number", description: "trim: start (default 0)." },
      end_seconds: { type: "number", description: "trim: end (optional)." },
      width: { type: "number", description: "resize: target width (keeps ratio)." },
      height: { type: "number", description: "resize: with width = exact WxH." },
      format: { type: "string", enum: ["mp4", "webm", "mov", "mkv", "gif"], description: "convert: target format." },
      quality: { type: "number", description: "compress: CRF 18-51 (default 28 — higher = smaller)." },
      output: { type: "string", description: "Output path (default derived from inputs)." },
      at_seconds: { type: "number", description: "thumbnail: timestamp of the frame (default 10% in)." },
    },
    required: ["operation"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<ToolResult> => {
    const op = String(args.operation ?? "");
    if (!op) return { success: false, output: null, error: "operation is required" };
    const depsErr = await ensureMediaDeps(ctx, ["ffmpeg"]);
    if (depsErr) return { success: false, output: null, error: depsErr };

    try {
      const video = args.video ? safePath(args.video, "") : "";
      const videos = Array.isArray(args.videos)
        ? (args.videos as unknown[]).filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => safePath(v, ""))
        : [];
      const audio = args.audio ? safePath(args.audio, "") : "";
      const fmt = String(args.format ?? "");
      const out = args.output ? safePath(args.output, "") : "";
      const baseNoExt = (p: string) => p.replace(/\.[^.]+$/, "");
      const V = 900; // generous per-op budget; compress/merge get 1800

      switch (op) {
        case "info": {
          if (!video) return { success: false, output: null, error: "video is required for 'info'" };
          const res = await runSh(ctx, `ffprobe -v error -print_format json -show_format -show_streams ${q(video)}`, 60);
          if (res.exit_code !== 0) return shError(`Probing ${video}`, res);
          const info = JSON.parse(res.stdout.trim()) as {
            format?: Record<string, unknown>;
            streams?: Array<Record<string, unknown>>;
          };
          return done(
            {
              video,
              duration_s: info.format?.duration,
              bitrate: info.format?.bit_rate,
              streams: (info.streams ?? []).map((s) => ({
                type: s.codec_type,
                codec: s.codec_name,
                width: s.width,
                height: s.height,
                fps: s.r_frame_rate,
                sample_rate: s.sample_rate,
                channels: s.channels,
              })),
            },
            false,
          );
        }
        case "trim": {
          if (!video) return { success: false, output: null, error: "video is required for 'trim'" };
          const start = Math.max(0, Number(args.start_seconds ?? 0));
          const end = args.end_seconds !== undefined ? Number(args.end_seconds) : null;
          if (end !== null && (!Number.isFinite(end) || end <= start)) {
            return { success: false, output: null, error: "trim needs end_seconds > start_seconds." };
          }
          const output = out || `${baseNoExt(video)}_trim.mp4`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -ss ${start}${end !== null ? ` -to ${end}` : ""} -i ${q(video)} -c copy ${q(output)}`,
            V,
          );
          if (res.exit_code !== 0) return shError("Trimming", res);
          return done({ video, output, start_seconds: start, ...(end !== null ? { end_seconds: end } : {}) }, true);
        }
        case "merge": {
          if (videos.length < 2) return { success: false, output: null, error: "merge needs videos: at least two video paths." };
          const output = out || `${baseNoExt(videos[0]!)}_merged.mp4`;
          const listFile = `/tmp/onyx_merge_${Date.now()}.txt`;
          const listRes = await runSh(
            ctx,
            `printf '%s\\n' ${videos.map((v) => q(`file '${v}'`)).join(" ")} > ${q(listFile)}`,
            15,
          );
          if (listRes.exit_code !== 0) return shError("Preparing the merge list", listRes);
          // Same-codec concat demuxer (fast, stream copy); re-encode fallback
          // when the streams are incompatible.
          let res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -f concat -safe 0 -i ${q(listFile)} -c copy ${q(output)}`,
            V * 2,
          );
          if (res.exit_code !== 0) {
            res = await runSh(
              ctx,
              `ffmpeg -hide_banner -loglevel error ${videos.map((v) => `-i ${q(v)}`).join(" ")} ` +
                `-filter_complex '${videos.map((_, i) => `[${i}:v]scale=1280:-2,setsar=1[v${i}]`).join(";")};` +
                `${videos.map((_, i) => `[v${i}][${i}:a]`).join("")}concat=n=${videos.length}:v=1:a=1[v][a]' ` +
                `-map '[v]' -map '[a]' -y ${q(output)}`,
              V * 2,
            );
          }
          await runSh(ctx, `rm -f ${q(listFile)}`, 15);
          if (res.exit_code !== 0) return shError("Merging videos", res);
          return done({ videos, output }, true);
        }
        case "compress": {
          if (!video) return { success: false, output: null, error: "video is required for 'compress'" };
          const crf = Math.min(51, Math.max(18, Math.floor(Number(args.quality ?? 28))));
          const output = out || `${baseNoExt(video)}_compressed.mp4`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -i ${q(video)} -c:v libx264 -crf ${crf} -preset medium -c:a aac -b:a 128k -movflags +faststart ${q(output)}`,
            V * 2,
          );
          if (res.exit_code !== 0) return shError("Compressing", res);
          const sz = await runSh(ctx, `stat -c%s ${q(video)} ${q(output)}`, 15);
          const sizes = sz.stdout.trim().split("\n").map((n) => Number(n));
          return done(
            {
              video,
              output,
              crf,
              original_bytes: sizes[0] ?? null,
              compressed_bytes: sizes[1] ?? null,
              ...(sizes[0] && sizes[1] ? { saved_percent: Math.round((1 - sizes[1]! / sizes[0]!) * 100) } : {}),
            },
            true,
          );
        }
        case "convert": {
          if (!video || !fmt) return { success: false, output: null, error: "convert needs video + format" };
          const output = out || `${baseNoExt(video)}.${fmt}`;
          const gifArgs =
            fmt === "gif" ? `-vf 'fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse'` : "";
          const res = await runSh(ctx, `ffmpeg -hide_banner -loglevel error -i ${q(video)} ${gifArgs} ${q(output)}`, V * 2);
          if (res.exit_code !== 0) return shError(`Converting to ${fmt}`, res);
          return done({ video, output, format: fmt }, true);
        }
        case "resize": {
          if (!video) return { success: false, output: null, error: "video is required for 'resize'" };
          const w = Math.floor(Number(args.width ?? 0));
          if (w <= 0) return { success: false, output: null, error: "resize needs width (height optional)." };
          const h = args.height !== undefined ? Math.floor(Number(args.height)) : -1;
          const output = out || `${baseNoExt(video)}_${w}x${h > 0 ? h : "auto"}.mp4`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -i ${q(video)} -vf 'scale=${w}:${h > 0 ? h : -2}' -c:a copy ${q(output)}`,
            V * 2,
          );
          if (res.exit_code !== 0) return shError("Resizing", res);
          return done({ video, output, width: w, ...(h > 0 ? { height: h } : {}) }, true);
        }
        case "thumbnail": {
          if (!video) return { success: false, output: null, error: "video is required for 'thumbnail'" };
          const at = args.at_seconds !== undefined ? Math.max(0, Number(args.at_seconds)) : null;
          const output = out || `${baseNoExt(video)}_thumb.jpg`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error ${at !== null ? `-ss ${at} ` : ""}-i ${q(video)} -frames:v 1 -q:v 2 ${q(output)}`,
            V,
          );
          if (res.exit_code !== 0) return shError("Generating the thumbnail", res);
          return done({ video, output, ...(at !== null ? { at_seconds: at } : {}) }, true);
        }
        case "extract_audio": {
          if (!video) return { success: false, output: null, error: "video is required for 'extract_audio'" };
          const output = out || `${baseNoExt(video)}.mp3`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -i ${q(video)} -vn -c:a libmp3lame -q:a 2 ${q(output)}`,
            V,
          );
          if (res.exit_code !== 0) return shError("Extracting audio", res);
          return done({ video, output, format: "mp3" }, true);
        }
        case "remove_audio": {
          if (!video) return { success: false, output: null, error: "video is required for 'remove_audio'" };
          const output = out || `${baseNoExt(video)}_silent.mp4`;
          const res = await runSh(ctx, `ffmpeg -hide_banner -loglevel error -i ${q(video)} -an -c:v copy ${q(output)}`, V);
          if (res.exit_code !== 0) return shError("Removing audio", res);
          return done({ video, output }, true);
        }
        case "add_audio": {
          if (!video || !audio) return { success: false, output: null, error: "add_audio needs video + audio" };
          const output = out || `${baseNoExt(video)}_with_audio.mp4`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -i ${q(video)} -i ${q(audio)} -c:v copy -c:a aac -map 0:v:0 -map 1:a:0 -shortest ${q(output)}`,
            V,
          );
          if (res.exit_code !== 0) return shError("Adding audio", res);
          return done({ video, audio, output }, true);
        }
        case "compare": {
          if (videos.length !== 2) return { success: false, output: null, error: "compare needs exactly two videos." };
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -i ${q(videos[0]!)} -i ${q(videos[1]!)} -filter_complex '[0:v][1:v]psnr' -f null - 2>&1 | tail -1; ` +
              `ffmpeg -hide_banner -i ${q(videos[0]!)} -i ${q(videos[1]!)} -filter_complex '[0:v][1:v]ssim' -f null - 2>&1 | tail -1`,
            V,
          );
          const psnr = /average:([\d.]+)/.exec(res.stdout)?.[1];
          const ssim = /All:([\d.]+)/.exec(res.stdout)?.[1];
          return done(
            {
              videos,
              psnr_average_db: psnr ? Number(psnr) : null,
              ssim_all: ssim ? Number(ssim) : null,
              note: "PSNR >35 dB and SSIM >0.95 → visually near-identical; lower = more difference.",
            },
            false,
          );
        }
        case "contact_sheet": {
          if (!video) return { success: false, output: null, error: "video is required for 'contact_sheet'" };
          const output = out || `${baseNoExt(video)}_sheet.png`;
          const res = await runSh(
            ctx,
            `ffmpeg -hide_banner -loglevel error -i ${q(video)} -vf 'fps=1/60,scale=320:-2,tile=5x5:padding=6:color=white' -frames:v 1 ${q(output)}`,
            V,
          );
          if (res.exit_code !== 0) return shError("Building the contact sheet", res);
          return done({ video, output }, true);
        }
        default:
          return { success: false, output: null, error: `Unknown operation: ${op}` };
      }
    } catch (err) {
      return { success: false, output: null, error: `video_tools failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
  false,
  "media",
);

// ---------------------------------------------------------------------------
// image_tools — the local image-processing umbrella.
// ---------------------------------------------------------------------------

registerTool(
  "image_tools",
  `Local image toolkit (Pillow — runs in the sandbox, no AI APIs, no uploads). Operations: "info" (dimensions, aspect ratio, format, dominant colors, perceptual dHash; single image or batch), "convert" (png/jpeg/webp/avif/tiff; single, list, or a whole directory; quality control), "process" with \`op\`: resize, crop, rotate, flip, compress, thumbnail, strip_metadata, tile, split, merge, aspect (pad-free center-crop to W:H); "compare" (perceptual-hash similarity, pixel-difference map written as a workspace image, duplicate detection); "contact_sheet" (grid from a directory). Every output lands in the workspace.`,
  {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: ["info", "convert", "process", "compare", "contact_sheet"],
        description: "Which image operation to run.",
      },
      image: { type: "string", description: "Primary image path." },
      images: { type: "array", items: { type: "string" }, description: "Image paths (batch convert, merge; exactly 2 for compare)." },
      directory: { type: "string", description: "Directory of images (contact_sheet, batch convert)." },
      op: {
        type: "string",
        enum: ["resize", "crop", "rotate", "flip", "compress", "thumbnail", "strip_metadata", "tile", "split", "merge", "aspect"],
        description: "process: the specific transformation.",
      },
      format: { type: "string", enum: ["png", "jpeg", "webp", "avif", "tiff"], description: "convert: target format." },
      quality: { type: "number", description: "convert/compress: quality 1-100 (default 85)." },
      width: { type: "number", description: "resize/thumbnail/crop/tile: target width." },
      height: { type: "number", description: "resize/crop/tile: target height." },
      left: { type: "number", description: "crop: left offset." },
      top: { type: "number", description: "crop: top offset." },
      right: { type: "number", description: "crop: right offset." },
      bottom: { type: "number", description: "crop: bottom offset." },
      degrees: { type: "number", description: "rotate: degrees clockwise (arbitrary angles pad with background)." },
      direction: { type: "string", enum: ["horizontal", "vertical"], description: "flip direction." },
      columns: { type: "number", description: "tile/split/contact_sheet: columns (default 5 / 2 for split)." },
      rows: { type: "number", description: "tile/split: rows (default 2 for split)." },
      aspect: { type: "string", description: "aspect: target W:H like 16:9 or 1:1." },
      output: { type: "string", description: "Output path (default derived)." },
    },
    required: ["operation"],
    additionalProperties: false,
  },
  async (args, ctx): Promise<ToolResult> => {
    const op = String(args.operation ?? "");
    if (!op) return { success: false, output: null, error: "operation is required" };
    const depsErr = await ensureMediaDeps(ctx, ["python3", "pillow"]);
    if (depsErr) return { success: false, output: null, error: depsErr };

    try {
      const image = args.image ? safePath(args.image, "") : "";
      const images = Array.isArray(args.images)
        ? (args.images as unknown[]).filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => safePath(v, ""))
        : [];
      const directory = args.directory ? safePath(args.directory, "") : "";
      const format = String(args.format ?? "");
      const quality = Math.min(100, Math.max(1, Math.floor(Number(args.quality ?? 85))));
      const output = args.output ? safePath(args.output, "") : "";
      const sub = String(args.op ?? "");
      const baseNoExt = (p: string) => p.replace(/\.[^.]+$/, "");

      const pyRun = (code: string, timeoutSec = 300) => runSh(ctx, `python3 - <<'PYEOF'\n${code}\nPYEOF`, timeoutSec);
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

      switch (op) {
        case "info": {
          if (!image && images.length === 0) return { success: false, output: null, error: "info needs image (or images for batch)." };
          const targets = image ? [image] : images;
          const res = await pyRun(`
import json
from PIL import Image
out = []
for p in ${JSON.stringify(targets)}:
    try:
        im = Image.open(p); im.load()
        small = im.convert("RGB").resize((64, 64))
        colors = sorted(small.getcolors(64 * 64) or [], reverse=True)[:5]
        dom = [{"rgb": list(c[1]), "share_pct": round(100 * c[0] / 4096, 1)} for c in colors]
        g = im.convert("L").resize((9, 8))
        px = list(g.getdata())
        bits = "".join("1" if px[r * 9 + c] > px[r * 9 + c + 1] else "0" for r in range(8) for c in range(8))
        out.append({"path": p, "format": im.format, "mode": im.mode,
                    "width": im.width, "height": im.height,
                    "aspect_ratio": round(im.width / im.height, 3),
                    "dominant_colors": dom, "perceptual_hash_dhash": format(int(bits, 2), "016x")})
    except Exception as e:
        out.append({"path": p, "error": str(e)})
print(json.dumps({"images": out}))
`);
          if (res.exit_code !== 0) return shError("Inspecting the image", res);
          return done(parsePyJson(res.stdout), false);
        }
        case "convert": {
          if (!format) return { success: false, output: null, error: "convert needs format." };
          if (!image && images.length === 0 && !directory) return { success: false, output: null, error: "convert needs image, images, or directory." };
          const cfg = { single: image, list: images, dir: directory, fmt: format, quality };
          const res = await pyRun(`
import json, os, glob
from PIL import Image
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
if cfg["single"]:
    targets = [cfg["single"]]
elif cfg["list"]:
    targets = cfg["list"]
else:
    targets = sorted(g for g in glob.glob(os.path.join(cfg["dir"], "*"))
                     if g.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff", ".tif")))
outs = []
for p in targets:
    try:
        im = Image.open(p); im.load()
        if im.mode in ("RGBA", "P", "LA") and cfg["fmt"] in ("jpeg", "jpg"):
            bg = Image.new("RGB", im.size, (255, 255, 255))
            rgba = im.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[-1])
            im = bg
        outp = os.path.splitext(p)[0] + "." + cfg["fmt"]
        if cfg["fmt"] in ("jpeg", "webp", "avif"):
            im.save(outp, cfg["fmt"].upper() if cfg["fmt"] != "jpeg" else "JPEG", quality=cfg["quality"])
        else:
            im.save(outp, cfg["fmt"].upper())
        outs.append({"input": p, "output": outp, "bytes": os.path.getsize(outp)})
    except Exception as e:
        outs.append({"input": p, "error": str(e)})
print(json.dumps({"converted": outs}))
`);
          if (res.exit_code !== 0) return shError("Converting", res);
          return done(parsePyJson(res.stdout), true);
        }
        case "process": {
          if (!image) return { success: false, output: null, error: "process needs image." };
          if (!sub) return { success: false, output: null, error: "process needs op (resize/crop/rotate/flip/compress/thumbnail/strip_metadata/tile/split/merge/aspect)." };
          const cfg = {
            p: image, op: sub, output: output || null,
            width: num(args.width), height: num(args.height),
            left: num(args.left), top: num(args.top), right: num(args.right), bottom: num(args.bottom),
            degrees: num(args.degrees), direction: String(args.direction ?? "horizontal"),
            columns: num(args.columns) ?? (sub === "split" ? 2 : 3), rows: num(args.rows) ?? (sub === "split" ? 2 : 3),
            aspect: args.aspect ? String(args.aspect) : null,
            quality, merge_with: images,
          };
          const res = await pyRun(`
import json, os
from PIL import Image
cfg = json.loads(${JSON.stringify(JSON.stringify(cfg))})
p, op, outp = cfg["p"], cfg["op"], cfg["output"]
im = Image.open(p); im.load()

def hx(c):
    return tuple(int(c.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4))

if op == "resize":
    im = im.resize((int(cfg["width"] or im.width), int(cfg["height"] or im.height)), Image.LANCZOS)
elif op == "crop":
    im = im.crop((int(cfg["left"] or 0), int(cfg["top"] or 0),
                  int(cfg["right"] or im.width), int(cfg["bottom"] or im.height)))
elif op == "rotate":
    im = im.convert("RGB").rotate(-int(cfg["degrees"] or 90), expand=True, fillcolor=hx("#FFFFFF"))
elif op == "flip":
    im = im.transpose(Image.FLIP_TOP_BOTTOM if cfg["direction"] == "vertical" else Image.FLIP_LEFT_RIGHT)
elif op == "compress":
    outp = outp or (os.path.splitext(p)[0] + "_compressed.jpg")
elif op == "thumbnail":
    im.thumbnail((int(cfg["width"] or 256), int(cfg["height"] or 256)), Image.LANCZOS)
elif op == "strip_metadata":
    data = list(im.getdata())
    clean = Image.new(im.mode, im.size)
    clean.putdata(data)
    im = clean
elif op == "tile":
    cols, rows = int(cfg["columns"]), int(cfg["rows"])
    canvas = Image.new(im.mode, (im.width * cols, im.height * rows))
    for r in range(rows):
        for c in range(cols):
            canvas.paste(im, (c * im.width, r * im.height))
    im = canvas
elif op == "split":
    cols, rows = int(cfg["columns"]), int(cfg["rows"])
    cw, ch = im.width // cols, im.height // rows
    outs = []
    for r in range(rows):
        for c in range(cols):
            tile = im.crop((c * cw, r * ch, (c + 1) * cw, (r + 1) * ch))
            tp = os.path.splitext(p)[0] + "_r{}c{}.png".format(r, c)
            tile.save(tp)
            outs.append(tp)
    print(json.dumps({"outputs": outs, "tiles": rows * cols}))
    raise SystemExit(0)
elif op == "merge":
    imgs = [Image.open(x).convert("RGBA") for x in cfg["merge_with"]]
    imgs.insert(0, im.convert("RGBA"))
    w = max(i.width for i in imgs)
    h = sum(i.height for i in imgs)
    canvas = Image.new("RGBA", (w, h))
    y = 0
    for i in imgs:
        canvas.paste(i, (0, y))
        y += i.height
    im = canvas
elif op == "aspect":
    aw, ah = [float(x) for x in (cfg["aspect"] or "1:1").split(":")]
    target, cur = aw / ah, im.width / im.height
    if cur > target:
        nw = int(im.height * target)
        x = (im.width - nw) // 2
        im = im.crop((x, 0, x + nw, im.height))
    else:
        nh = int(im.width / target)
        y = (im.height - nh) // 2
        im = im.crop((0, y, im.width, y + nh))

outp = outp or (os.path.splitext(p)[0] + ("_compressed.jpg" if op == "compress" else "_" + op + ".png"))
if outp.lower().endswith((".jpg", ".jpeg")):
    rgb = Image.new("RGB", im.size, (255, 255, 255))
    rgba = im.convert("RGBA")
    rgb.paste(rgba, mask=rgba.split()[-1])
    rgb.save(outp, "JPEG", quality=int(cfg["quality"]), optimize=True)
else:
    im.save(outp)
print(json.dumps({"output": outp, "bytes": os.path.getsize(outp)}))
`);
          if (res.exit_code !== 0) return shError(`Processing (${sub})`, res);
          return done(parsePyJson(res.stdout), true);
        }
        case "compare": {
          if (images.length !== 2) return { success: false, output: null, error: "compare needs exactly two images in images." };
          const diffOut = output || `${baseNoExt(images[0]!)}_diff.png`;
          const res = await pyRun(`
import json
from PIL import Image, ImageChops
a, b = ${JSON.stringify(images[0]!)}, ${JSON.stringify(images[1]!)}
ia, ib = Image.open(a).convert("RGB"), Image.open(b).convert("RGB")
if ia.size != ib.size:
    ib = ib.resize(ia.size)

def dhash(im):
    g = im.convert("L").resize((9, 8))
    px = list(g.getdata())
    bits = "".join("1" if px[r * 9 + c] > px[r * 9 + c + 1] else "0" for r in range(8) for c in range(8))
    return int(bits, 2)

ha, hb = dhash(ia), dhash(ib)
hamming = bin(ha ^ hb).count("1")
similarity = round(100 * (64 - hamming) / 64, 1)
diff = ImageChops.difference(ia, ib)
bbox = diff.getbbox()
hist = diff.convert("L").histogram()
changed = sum(hist[8:])
total = ia.width * ia.height
diff.save(${JSON.stringify(diffOut)})
print(json.dumps({
    "images": [a, b],
    "perceptual_similarity_pct": similarity,
    "hamming_distance_dhash": hamming,
    "pixel_changed_pct": round(100 * changed / total, 2),
    "difference_bbox": list(bbox) if bbox else None,
    "duplicate": similarity >= 95 and changed / total < 0.02,
    "diff_image": ${JSON.stringify(diffOut)},
}))
`);
          if (res.exit_code !== 0) return shError("Comparing images", res);
          return done(parsePyJson(res.stdout), true);
        }
        case "contact_sheet": {
          const dir = directory || (image ? image.replace(/\/[^/]+$/, "") : "");
          if (!dir) return { success: false, output: null, error: "contact_sheet needs directory (or an image to derive it from)." };
          const cols = Math.max(1, Math.floor(Number(args.columns ?? 5)));
          const out2 = output || `${dir}/contact_sheet.png`;
          const res = await pyRun(`
import json, os, glob
from PIL import Image
d, cols, outp = ${JSON.stringify(dir)}, ${cols}, ${JSON.stringify(out2)}
files = sorted(f for f in glob.glob(os.path.join(d, "*"))
               if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".bmp")))
if not files:
    print(json.dumps({"error": "no images in " + d}))
    raise SystemExit(0)
thumb_w = 320
thumbs = []
for f in files[:cols * 12]:
    try:
        im = Image.open(f).convert("RGB")
        im.thumbnail((thumb_w, 10000))
        thumbs.append(im)
    except Exception:
        pass
rows = (len(thumbs) + cols - 1) // cols
th = max(t.height for t in thumbs)
sheet = Image.new("RGB", (cols * (thumb_w + 8), rows * (th + 8)), (255, 255, 255))
for i, t in enumerate(thumbs):
    sheet.paste(t, (8 + (i % cols) * (thumb_w + 8), 8 + (i // cols) * (th + 8)))
sheet.save(outp)
print(json.dumps({"output": outp, "images": len(thumbs), "columns": cols, "rows": rows}))
`);
          if (res.exit_code !== 0) return shError("Building the contact sheet", res);
          const parsed = parsePyJson(res.stdout);
          if (typeof parsed.error === "string") return { success: false, output: null, error: parsed.error };
          return done(parsed, true);
        }
        default:
          return { success: false, output: null, error: `Unknown operation: ${op}` };
      }
    } catch (err) {
      return { success: false, output: null, error: `image_tools failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
  false,
  "media",
);
