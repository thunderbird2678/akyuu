import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ThumbStats } from "../../types";

const ACTIVE_POLL_MS = 500;
const IDLE_POLL_MS = 2000;

/*
 * Extract a tail "dirname/filename.ext" slice from an absolute path so we
 * don't paint 80 characters of /Users/me/.../deep/deep/deep preamble.
 * Falls back to the whole path (or basename) if it's already short.
 */
const truncatePath = (path: string): string => {
  const parts = path.split("/");
  if (parts.length <= 2) return path;
  const last = parts[parts.length - 1];
  const parent = parts[parts.length - 2];
  return `${parent}/${last}`;
};

/*
 * Left-slot of the status bar: thumbnail prewarm progress. Polls stats and
 * adapts its interval (500ms while work is in flight, 2000ms when idle) so
 * a dormant library doesn't waste IPC round-trips every half-second.
 * Renders nothing if the library has never been prewarmed at all
 * (prewarmTotal === 0) - the default app state shouldn't show an empty
 * progress rail.
 *
 * setState in useEffect is unavoidable here - we're bridging a non-React
 * async poll loop into React state. The interval is torn down on unmount
 * and on every poll-rate change, so no leaks.
 */
const PrewarmProgress = () => {
  const [stats, setStats] = useState<ThumbStats | null>(null);
  const activeRef = useRef(true);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      const delay = activeRef.current ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      timer = setTimeout(tick, delay);
    };

    const tick = () => {
      invoke<ThumbStats>("get_thumb_stats")
        .then((s) => {
          if (cancelled) return;
          setStats(s);
          activeRef.current = s.prewarmDone < s.prewarmTotal;
          schedule();
        })
        .catch((err) => {
          console.error("get_thumb_stats failed:", err);
          if (!cancelled) schedule();
        });
    };

    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  if (!stats || stats.prewarmTotal === 0) return null;

  const done = stats.prewarmDone;
  const total = stats.prewarmTotal;
  const pct = Math.min(100, Math.round((done / total) * 100));
  const inProgress = done < total;
  const label = inProgress
    ? stats.currentPrewarmPath
      ? truncatePath(stats.currentPrewarmPath)
      : "warming thumbnails…"
    : "thumbnails ready";

  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="shrink-0">
        {done.toLocaleString()}/{total.toLocaleString()}
      </span>
      <div className="relative h-1 w-24 shrink-0 rounded bg-muted overflow-hidden">
        <div
          className="absolute inset-y-0 left-0 bg-[color:var(--wal-accent)] transition-[width] duration-300 ease-out"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="shrink-0">{pct}%</span>
      <span className="truncate min-w-0 text-muted-foreground/80">{label}</span>
    </div>
  );
};

export default PrewarmProgress;
