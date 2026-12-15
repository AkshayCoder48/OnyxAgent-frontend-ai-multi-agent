"use client";

import { useState } from "react";
import {
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Loader2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";

/** Bounded in-memory cache of broken image preview URLs so re-renders fall back immediately. */
const brokenImagePreviewUrls = new Set<string>();
function rememberBrokenPreviewUrl(url: string) {
  if (brokenImagePreviewUrls.size > 200) {
    const first = brokenImagePreviewUrls.values().next().value;
    if (first) brokenImagePreviewUrls.delete(first);
  }
  brokenImagePreviewUrls.add(url);
}

/**
 * Shared file card component — used in both the chat input (attached files)
 * and the sent message bubble (file attachments on user messages).
 *
 * Non-image files render a rich visual thumbnail (category icon, folded paper
 * corner accent, subtle gradient frame, and micro extension ribbon) rather
 * than a plain text-only square.
 */

interface FileCardProps {
  filename: string;
  size?: number;
  mimeType?: string;
  /** When provided, clicking opens the file preview. */
  onClick?: () => void;
  /** When provided, shows the remove (X) button. */
  onRemove?: () => void;
  /** When provided, clicking opens in new tab (legacy fallback). */
  href?: string;
  /** Compact variant for smaller spaces. */
  compact?: boolean;
  /** Upload progress (0-100). When > 0 and < 100, shows a progress bar. */
  uploadProgress?: number;
  className?: string;
}

type FileCategory =
  | "spreadsheet"
  | "code"
  | "image"
  | "document"
  | "archive"
  | "audio"
  | "video"
  | "default";

interface ThumbnailTheme {
  category: FileCategory;
  frameClass: string;
  iconClass: string;
  ribbonClass: string;
  foldClass: string;
}

function getExt(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i >= 0 ? filename.slice(i + 1).toLowerCase() : "";
}

function resolveCategory(ext: string, mimeType?: string): FileCategory {
  const e = ext.toLowerCase();
  const m = (mimeType ?? "").toLowerCase();
  if (["csv", "xls", "xlsx", "tsv", "ods"].includes(e) || m.includes("spreadsheet") || m.includes("csv")) {
    return "spreadsheet";
  }
  if (
    ["py", "js", "ts", "tsx", "jsx", "json", "yaml", "yml", "toml", "sh", "sql", "html", "css", "scss", "rs", "go", "java", "cpp", "c", "rb", "php", "xml"].includes(e) ||
    m.includes("javascript") ||
    m.includes("typescript") ||
    m.includes("json")
  ) {
    return "code";
  }
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico", "avif", "heic"].includes(e) || m.startsWith("image/")) {
    return "image";
  }
  if (["pdf", "doc", "docx", "rtf", "odt", "ppt", "pptx"].includes(e) || m.includes("pdf") || m.includes("word")) {
    return "document";
  }
  if (["zip", "tar", "gz", "rar", "7z", "bz2", "xz"].includes(e) || m.includes("zip") || m.includes("archive")) {
    return "archive";
  }
  if (["mp3", "wav", "ogg", "flac", "aac", "m4a"].includes(e) || m.startsWith("audio/")) {
    return "audio";
  }
  if (["mp4", "avi", "mov", "mkv", "flv", "webm"].includes(e) || m.startsWith("video/")) {
    return "video";
  }
  return "default";
}

function themeFor(ext: string, mimeType?: string): ThumbnailTheme {
  const category = resolveCategory(ext, mimeType);
  switch (category) {
    case "spreadsheet":
      return {
        category,
        frameClass: "border-emerald-500/30 bg-gradient-to-br from-emerald-500/15 to-emerald-600/5",
        iconClass: "text-emerald-600 dark:text-emerald-400",
        ribbonClass: "bg-emerald-600 text-white",
        foldClass: "border-emerald-500/30 bg-emerald-500/20",
      };
    case "code":
      return {
        category,
        frameClass: "border-blue-500/30 bg-gradient-to-br from-blue-500/15 to-indigo-600/5",
        iconClass: "text-blue-600 dark:text-blue-400",
        ribbonClass: "bg-blue-600 text-white",
        foldClass: "border-blue-500/30 bg-blue-500/20",
      };
    case "image":
      return {
        category,
        frameClass: "border-primary/35 bg-gradient-to-br from-primary/18 to-primary/5",
        iconClass: "text-primary",
        ribbonClass: "bg-primary text-primary-foreground",
        foldClass: "border-primary/35 bg-primary/20",
      };
    case "document":
      return {
        category,
        frameClass: "border-rose-500/30 bg-gradient-to-br from-rose-500/15 to-rose-600/5",
        iconClass: "text-rose-600 dark:text-rose-400",
        ribbonClass: "bg-rose-600 text-white",
        foldClass: "border-rose-500/30 bg-rose-500/20",
      };
    case "archive":
      return {
        category,
        frameClass: "border-amber-500/30 bg-gradient-to-br from-amber-500/15 to-amber-600/5",
        iconClass: "text-amber-600 dark:text-amber-400",
        ribbonClass: "bg-amber-600 text-white",
        foldClass: "border-amber-500/30 bg-amber-500/20",
      };
    case "audio":
      return {
        category,
        frameClass: "border-violet-500/30 bg-gradient-to-br from-violet-500/15 to-violet-600/5",
        iconClass: "text-violet-600 dark:text-violet-400",
        ribbonClass: "bg-violet-600 text-white",
        foldClass: "border-violet-500/30 bg-violet-500/20",
      };
    case "video":
      return {
        category,
        frameClass: "border-teal-500/30 bg-gradient-to-br from-teal-500/15 to-teal-600/5",
        iconClass: "text-teal-600 dark:text-teal-400",
        ribbonClass: "bg-teal-600 text-white",
        foldClass: "border-teal-500/30 bg-teal-500/20",
      };
    default:
      return {
        category,
        frameClass: "border-border bg-gradient-to-br from-muted/80 to-muted/30",
        iconClass: "text-muted-foreground",
        ribbonClass: "bg-muted-foreground/80 text-background",
        foldClass: "border-border bg-muted",
      };
  }
}

function CategoryGlyph({ category, className }: { category: FileCategory; className?: string }) {
  switch (category) {
    case "spreadsheet":
      return <FileSpreadsheet className={className} aria-hidden />;
    case "code":
      return <FileCode2 className={className} aria-hidden />;
    case "image":
      return <FileImage className={className} aria-hidden />;
    case "document":
      return <FileText className={className} aria-hidden />;
    case "archive":
      return <FileArchive className={className} aria-hidden />;
    case "audio":
      return <FileAudio className={className} aria-hidden />;
    case "video":
      return <FileVideo className={className} aria-hidden />;
    default:
      return <File className={className} aria-hidden />;
  }
}

function formatSize(bytes: number | undefined): string | null {
  if (bytes == null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function FileCard({
  filename,
  size,
  mimeType,
  onClick,
  onRemove,
  href,
  compact = false,
  uploadProgress,
  className,
}: FileCardProps) {
  const ext = getExt(filename);
  const sizeStr = formatSize(size);
  const theme = themeFor(ext, mimeType);
  const badgeLabel = ext ? ext.slice(0, 4).toUpperCase() : "FILE";

  const isUploading = uploadProgress !== undefined && uploadProgress >= 0 && uploadProgress < 100;
  const progressPct = isUploading ? Math.round(uploadProgress ?? 0) : 100;

  const displayName =
    filename.length > 28
      ? filename.slice(0, 25) + "…"
      : filename;

  const subtitleParts: string[] = [];
  if (ext) subtitleParts.push(ext.toUpperCase());
  if (isUploading) {
    subtitleParts.push(`Uploading… ${progressPct}%`);
  } else if (sizeStr) {
    subtitleParts.push(sizeStr);
  }
  const subtitle = subtitleParts.join(" · ");

  const inner = (
    <>
      {/* Rich visual document/media thumbnail with folded corner + category icon + micro ribbon */}
      <div
        data-testid="file-thumbnail"
        data-category={theme.category}
        className={cn(
          "relative flex shrink-0 flex-col items-center justify-between overflow-hidden rounded-lg border shadow-2xs transition-transform duration-200 group-hover:scale-[1.03]",
          compact ? "h-9 w-8 pt-1" : "h-10 w-9 pt-1.5",
          theme.frameClass,
          isUploading && "opacity-60",
        )}
      >
        <span
          className={cn(
            "pointer-events-none absolute top-0 right-0 h-2 w-2 rounded-bl-xs border-b border-l",
            theme.foldClass,
          )}
          aria-hidden
        />
        {isUploading ? (
          <Loader2 className={cn("my-auto h-4 w-4 animate-spin", theme.iconClass)} />
        ) : ext === "pdf" || (mimeType ?? "").toLowerCase().includes("pdf") ? (
          <div className="flex flex-col items-center justify-center gap-0.5 my-auto" data-testid="pdf-preview-motif">
            <FileText className={cn(compact ? "h-3 w-3" : "h-3.5 w-3.5", theme.iconClass)} aria-hidden />
            <div className="flex flex-col gap-[1.5px] w-4 opacity-55" aria-hidden>
              <span className="block h-[1.5px] w-full rounded-full bg-current text-rose-600 dark:text-rose-400" />
              <span className="block h-[1.5px] w-3/4 rounded-full bg-current text-rose-600 dark:text-rose-400" />
            </div>
          </div>
        ) : (
          <CategoryGlyph
            category={theme.category}
            className={cn(compact ? "h-3.5 w-3.5" : "h-4 w-4", theme.iconClass)}
          />
        )}
        <span
          className={cn(
            "w-full truncate text-center font-mono leading-[12px] font-bold tracking-tight uppercase",
            compact ? "text-[7px]" : "text-[7.5px]",
            theme.ribbonClass,
          )}
        >
          {badgeLabel}
        </span>
      </div>
      {/* Filename + subtitle */}
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <span
          className={cn(
            "truncate font-medium text-foreground leading-tight",
            compact ? "text-[11px]" : "text-xs",
          )}
        >
          {displayName}
        </span>
        {subtitle && (
          <span className="text-[10px] text-muted-foreground leading-tight">
            {subtitle}
          </span>
        )}
        {isUploading && (
          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-200 ease-out"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        )}
      </div>
      {onRemove && !isUploading && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="hover:bg-muted ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors"
          aria-label={`Remove ${filename}`}
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </>
  );

  const baseClass = cn(
    "group relative flex items-center gap-2.5 rounded-xl border border-border bg-card transition-colors",
    compact ? "max-w-[205px] px-2 py-1.5" : "max-w-[248px] px-2.5 py-2",
    (onClick || href) && "cursor-pointer hover:border-foreground/30",
    className,
  );

  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={baseClass} title={filename}>
        {inner}
      </button>
    );
  }

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={baseClass}
        title={filename}
      >
        {inner}
      </a>
    );
  }

  return (
    <div className={baseClass} title={filename}>
      {inner}
    </div>
  );
}

/**
 * FileCardImage — variant for image files that shows a thumbnail preview
 * instead of the document thumbnail. Used when the file is an image and a
 * preview URL is available.
 */
export function FileCardImage({
  filename,
  previewUrl,
  size,
  onClick,
  onRemove,
  compact = false,
}: {
  filename: string;
  previewUrl: string;
  size?: number;
  onClick?: () => void;
  onRemove?: () => void;
  compact?: boolean;
}) {
  const ext = getExt(filename);
  const badgeLabel = ext ? ext.slice(0, 4).toUpperCase() : "IMG";
  const imageTheme = themeFor(ext || "png", "image/png");
  const [imgFailed, setImgFailed] = useState(
    () => !previewUrl || brokenImagePreviewUrls.has(previewUrl),
  );
  const sizeStr = formatSize(size);
  const displayName =
    filename.length > 28 ? filename.slice(0, 25) + "…" : filename;

  const inner = (
    <>
      {imgFailed ? (
        <div
          data-testid="file-image-fallback"
          data-category="image"
          className={cn(
            "relative flex shrink-0 flex-col items-center justify-between overflow-hidden rounded-lg border shadow-2xs",
            compact ? "h-9 w-8 pt-1" : "h-10 w-9 pt-1.5",
            imageTheme.frameClass,
          )}
        >
          <FileImage
            className={cn(compact ? "h-3.5 w-3.5" : "h-4 w-4", imageTheme.iconClass)}
            aria-hidden
          />
          <span
            className={cn(
              "w-full truncate text-center font-mono leading-[12px] font-bold tracking-tight uppercase",
              compact ? "text-[7px]" : "text-[7.5px]",
              imageTheme.ribbonClass,
            )}
          >
            {badgeLabel}
          </span>
        </div>
      ) : (
        <div
          className={cn(
            "border-border/70 bg-muted/40 shrink-0 overflow-hidden rounded-lg border shadow-2xs",
            compact ? "h-9 w-9" : "h-10 w-10",
          )}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={previewUrl}
            alt={filename}
            loading="lazy"
            decoding="async"
            onError={() => {
              if (previewUrl) rememberBrokenPreviewUrl(previewUrl);
              setImgFailed(true);
            }}
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
          />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col justify-center">
        <span
          className={cn(
            "truncate font-medium text-foreground leading-tight",
            compact ? "text-[11px]" : "text-xs",
          )}
        >
          {displayName}
        </span>
        {sizeStr && (
          <span className="text-[10px] text-muted-foreground leading-tight">
            {sizeStr}
          </span>
        )}
      </div>
      {onRemove && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="hover:bg-muted ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors"
          aria-label={`Remove ${filename}`}
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </>
  );

  const baseClass = cn(
    "group relative flex items-center gap-2.5 rounded-xl border border-border bg-card transition-colors",
    compact ? "max-w-[205px] px-2 py-1.5" : "max-w-[248px] px-2.5 py-2",
    onClick && "cursor-pointer hover:border-foreground/30",
  );

  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={baseClass} title={filename}>
        {inner}
      </button>
    );
  }

  return (
    <div className={baseClass} title={filename}>
      {inner}
    </div>
  );
}
