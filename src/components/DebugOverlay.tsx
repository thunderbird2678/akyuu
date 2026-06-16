import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import useAppStore from "../store/useAppStore";
import type { ThumbStats } from "../types";

const POLL_MS = 1000;

/*
 * Dev overlay polls the Rust stats snapshot on an interval. setState inside
 * useEffect is tolerated here for the same reason a ResizeObserver handler
 * needs it: we're bridging an external signal (Tauri IPC) into React state.
 * The polling effect only runs while the overlay is visible, so it costs
 * nothing when hidden.
 */
const DebugOverlay = () => {
  const visible = useAppStore((s) => s.debugOverlayVisible);
  const [stats, setStats] = useState<ThumbStats | null>(null);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;

    const poll = () => {
      invoke<ThumbStats>("get_thumb_stats")
        .then((s) => {
          if (!cancelled) setStats(s);
        })
        .catch((err) => console.error("get_thumb_stats failed:", err));
    };

    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [visible]);

  if (!visible || !stats) return null;

  const coldDecodes = stats.previewHits + stats.fallbackDecodes;
  const previewRate =
    coldDecodes > 0
      ? ((stats.previewHits / coldDecodes) * 100).toFixed(0)
      : "—";
  const totalRequests = stats.cacheHits + stats.decodeCount;
  const cacheRate =
    totalRequests > 0
      ? ((stats.cacheHits / totalRequests) * 100).toFixed(0)
      : "—";
  const prewarmPct =
    stats.prewarmTotal > 0
      ? ((stats.prewarmDone / stats.prewarmTotal) * 100).toFixed(0)
      : "—";

  return (
    <div className="pointer-events-none fixed top-2 right-2 z-50 rounded-md bg-black/85 p-3 font-mono text-[10px] leading-snug text-white/90 shadow-lg backdrop-blur-sm tabular-nums">
      <div className="mb-1 flex items-center justify-between gap-4 text-white/60">
        <span>thumb stats</span>
        <span>up {stats.uptimeSecs}s</span>
      </div>
      <Row label="cache" value={`${stats.cacheHits} (${cacheRate}%)`} />
      <Row
        label="decodes"
        value={`${stats.decodeCount} preview=${stats.previewHits} fb=${stats.fallbackDecodes} raw=${stats.rawDecodes} png=${stats.pngDecodes}`}
      />
      <Row label="preview" value={`${previewRate}%`} />
      <Row
        label="latency"
        value={`avg ${stats.avgDecodeMs.toFixed(1)} / p50 ${stats.p50DecodeMs} / p95 ${stats.p95DecodeMs} / max ${stats.maxDecodeMs} ms`}
      />
      <Row
        label="prewarm"
        value={`${stats.prewarmDone}/${stats.prewarmTotal} (${prewarmPct}%)`}
      />
      {(stats.errors > 0 || stats.cancelled > 0) && (
        <Row
          label="err/cancel"
          value={`${stats.errors} / ${stats.cancelled}`}
        />
      )}
    </div>
  );
};

interface RowProps {
  label: string;
  value: string;
}

const Row = ({ label, value }: RowProps) => (
  <div className="flex items-center gap-2">
    <span className="w-20 text-white/50">{label}</span>
    <span>{value}</span>
  </div>
);

export default DebugOverlay;
