"use client";

/**
 * `audio` — a native audio player card (GenUI media PRD §3).
 *
 * Renders the browser's full native player (play/pause, seek bar, duration,
 * volume — every control the PRD lists) inside the unified media chrome with
 * a title, filename, size chip and Open/Download actions. Broken, expired
 * or scheme-unsafe URLs degrade to the shared MediaErrorCard — never a
 * silent dead player in the chat.
 *
 * Props (all aliases accepted, validated upstream):
 *   - src | url | href | source (URL, required) — mp3/wav/ogg/m4a/aac/flac…
 *   - title | name | label — display name (defaults to the file name)
 *   - mime | mimeType — content-type hint (display only)
 *   - size | bytes — display size chip
 *   - autoplay / loop — passed to the element (autoplay requires muted per
 *     browser policy — we pass it through honestly and let the browser
 *     decide; the user can always press play)
 */

import * as React from "react";
import { GenUIComponentProps, bool, str } from "./helpers";
import {
  MediaErrorCard,
  MediaTitleBar,
  mediaMeta,
  useMediaSrc,
} from "./media-shared";

export function AudioBlock({ props, streaming }: GenUIComponentProps) {
  const { src } = useMediaSrc(props);
  const title = str(props.title || props.label);
  const autoplay = bool(props.autoplay);
  const loop = bool(props.loop);
  const [failed, setFailed] = React.useState(false);

  const name = title || (src ? mediaMeta(props, src).name : "Audio");
  const size = src ? mediaMeta(props, src).size : "";

  if (streaming && !src) {
    return (
      <div className="bg-muted/50 h-16 w-full animate-pulse rounded-xl" />
    );
  }

  if (!src) {
    return (
      <MediaErrorCard
        kind="audio"
        name={name}
        src={null}
        reason="No playable audio URL was provided in this block."
      />
    );
  }

  if (failed) {
    return (
      <MediaErrorCard
        kind="audio"
        name={name}
        src={src}
        reason="This audio could not be loaded — the URL may be broken or expired, or the format is not supported by your browser. Try Open/Download to fetch it directly."
      />
    );
  }

  return (
    <div className="bg-background my-2 rounded-xl border p-3">
      <MediaTitleBar kind="audio" name={name} size={size || undefined} src={src} />
      <audio
        controls
        preload="metadata"
        autoPlay={autoplay}
        loop={loop}
        src={src}
        onError={() => setFailed(true)}
        className="mt-2.5 w-full"
      >
        Your browser does not support audio playback.
      </audio>
    </div>
  );
}

export default AudioBlock;
