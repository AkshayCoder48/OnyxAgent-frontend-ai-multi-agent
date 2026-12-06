"use client";

/**
 * `video` — a native video player card (GenUI media PRD §3).
 *
 * Native controls (play/pause, seek, volume, fullscreen — everything the
 * PRD lists), responsive 16:9 by default or explicit width/height, optional
 * poster image, a loading shimmer until the first frame is decoded, and the
 * shared MediaErrorCard fallback for broken/expired/unsupported URLs.
 *
 * Props:
 *   - src | url | href | source (URL, required) — mp4/webm/ogg video…
 *   - poster | posterUrl | thumbnail | thumb — poster image URL
 *   - title | name | label — display name
 *   - mime | mimeType, size | bytes — display hints
 *   - width / height (number) — aspect box (player stays responsive)
 *   - autoplay / loop / muted
 */

import * as React from "react";
import { cn } from "@/lib/utils";
import { GenUIComponentProps, bool, num, str } from "./helpers";
import { normalizeMediaUrl } from "@/lib/genui/media";
import {
  MediaErrorCard,
  MediaTitleBar,
  mediaMeta,
  useMediaSrc,
} from "./media-shared";

export function VideoBlock({ props, streaming }: GenUIComponentProps) {
  const { src } = useMediaSrc(props);
  const title = str(props.title || props.label);
  const poster = normalizeMediaUrl(
    props.poster ?? props.posterUrl ?? props.thumbnail ?? props.thumb,
  );
  const autoplay = bool(props.autoplay);
  const loop = bool(props.loop);
  const muted = bool(props.muted);
  const width = num(props.width, 0);
  const height = num(props.height, 0);
  const [failed, setFailed] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);

  const name = title || (src ? mediaMeta(props, src).name : "Video");
  const size = src ? mediaMeta(props, src).size : "";

  if (streaming && !src) {
    return (
      <div className="bg-muted/50 aspect-video w-full animate-pulse rounded-xl" />
    );
  }

  if (!src) {
    return (
      <MediaErrorCard
        kind="video"
        name={name}
        src={null}
        reason="No playable video URL was provided in this block."
      />
    );
  }

  if (failed) {
    return (
      <MediaErrorCard
        kind="video"
        name={name}
        src={src}
        reason="This video could not be loaded — the URL may be broken or expired, the codec may be unsupported, or the server requires authentication. Try Open/Download to fetch it directly."
      />
    );
  }

  const aspect =
    width > 0 && height > 0 ? `${width} / ${height}` : "16 / 9";

  return (
    <div className="bg-background my-2 rounded-xl border p-3">
      <MediaTitleBar
        kind="video"
        name={name}
        size={size || undefined}
        src={src}
      />
      <div
        className="relative mt-2.5 w-full overflow-hidden rounded-lg"
        style={{ aspectRatio: aspect }}
      >
        {!loaded && (
          <div className="shimmer absolute inset-0 rounded-lg" aria-hidden />
        )}
        <video
          controls
          playsInline
          preload="metadata"
          poster={poster ?? undefined}
          autoPlay={autoplay}
          loop={loop}
          muted={muted}
          src={src}
          onLoadedData={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={cn(
            "absolute inset-0 h-full w-full bg-black object-contain transition-opacity duration-300",
            loaded ? "opacity-100" : "opacity-0",
          )}
        >
          Your browser does not support video playback.
        </video>
      </div>
    </div>
  );
}

export default VideoBlock;
