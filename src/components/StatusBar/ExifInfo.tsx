import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import useAppStore from "../../store/useAppStore";
import type { ExifSummary } from "../../types";

const DEBOUNCE_MS = 150;

/*
 * In-module Map cache. Size-bounded by the library's unique-files count
 * which is already finite, so we don't bother with an LRU - a few thousand
 * entries of ~4 short strings each is negligible memory. Lives outside the
 * component so it persists across mounts (e.g. the user hides and re-shows
 * the status bar; cache survives), and outside React state so reads don't
 * trigger rerenders.
 */
const exifCache = new Map<string, ExifSummary>();

interface Props {
  /*
   * If the detail viewer is open, App passes the viewed image's path here.
   * Takes priority over hoveredPath so the bar stays locked on what the
   * user is actively inspecting rather than flickering to whatever the
   * cursor grazes on a thumb strip.
   */
  detailPath: string | null;
}

/*
 * Right-slot of the status bar. Resolves an "active path" (detail view
 * wins over grid-hover) and fetches its four key EXIF fields on demand.
 * Debounce prevents a rapid cursor sweep from firing one get_exif per
 * millisecond - we only care about paths the user lands on for ≥150ms.
 *
 * setState in useEffect here is bridging two async signals (debounce
 * timer + IPC) into React state, same tolerable exception as the prewarm
 * poller. Timer is ref-held so it's independent of React render cycles.
 */
const ExifInfo = ({ detailPath }: Props) => {
  const hoveredPath = useAppStore((s) => s.hoveredPath);
  const activePath = detailPath ?? hoveredPath;

  const [summary, setSummary] = useState<ExifSummary | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (!activePath) {
      setSummary(null);
      return;
    }

    const cached = exifCache.get(activePath);
    if (cached) {
      setSummary(cached);
      return;
    }

    /*
     * Debounced fetch. The local cancel flag guards against a late-arriving
     * response from a previous path stomping the current one - classic
     * race when the user scrubs through multiple thumbnails faster than
     * IPC round-trips settle.
     */
    let cancelled = false;
    timerRef.current = setTimeout(() => {
      invoke<ExifSummary>("get_exif", { path: activePath })
        .then((result) => {
          exifCache.set(activePath, result);
          if (!cancelled) setSummary(result);
        })
        .catch((err) => {
          console.error("get_exif failed for", activePath, err);
          if (!cancelled) setSummary(null);
        });
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [activePath]);

  if (!activePath || !summary) return null;

  const parts: string[] = [];
  if (summary.shutterSpeed) parts.push(summary.shutterSpeed);
  if (summary.aperture) parts.push(summary.aperture);
  if (summary.focalLength) parts.push(summary.focalLength);
  if (summary.iso !== undefined) parts.push(`ISO ${summary.iso}`);

  if (parts.length === 0) return null;

  return (
    <span className="flex items-center gap-1.5 text-muted-foreground">
      {parts.map((p, i) => (
        <span key={i} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-muted-foreground/40">·</span>}
          <span>{p}</span>
        </span>
      ))}
    </span>
  );
};

export default ExifInfo;
