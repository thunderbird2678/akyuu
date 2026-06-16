import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface Props {
  imagePath: string;
  resolutionPct: number;
  jpegQuality: number;
  borderPx: number;
  color: string;
}

const PREVIEW_DEBOUNCE_MS = 250;

const BorderPreview = ({
  imagePath,
  resolutionPct,
  jpegQuality,
  borderPx,
  color,
}: Props) => {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const blobUrlRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    let cancelled = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const revokeCurrent = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    const loadPreview = async () => {
      setLoading(true);
      try {
        const bytes = await invoke<number[]>("get_export_preview", {
          path: imagePath,
          resolutionPct,
          jpegQuality,
          borderPx,
          color,
        });
        if (cancelled || requestId !== requestIdRef.current) return;

        revokeCurrent();
        const blob = new Blob([new Uint8Array(bytes)], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        blobUrlRef.current = url;
        setPreviewUrl(url);
      } catch (err) {
        if (!cancelled && requestId === requestIdRef.current) {
          console.error("get_export_preview failed:", err);
          revokeCurrent();
          setPreviewUrl(null);
        }
      } finally {
        if (!cancelled && requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    };

    debounceTimer = setTimeout(() => {
      loadPreview().catch((err) => console.error("preview load failed:", err));
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      revokeCurrent();
    };
  }, [imagePath, resolutionPct, jpegQuality, borderPx, color]);

  return (
    <div className="relative flex items-center justify-center w-full min-h-[240px]">
      {previewUrl ? (
        <img
          src={previewUrl}
          alt="Export preview"
          className="max-w-full max-h-[280px] rounded-md border border-border bg-muted object-contain"
        />
      ) : (
        <div className="h-[200px] w-full max-w-[280px] rounded-md border border-border bg-muted" />
      )}
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center rounded-md bg-background/40">
          <div className="h-1 w-24 rounded-full bg-muted overflow-hidden relative">
            <div className="absolute inset-y-0 w-1/3 bg-accent/80 animate-[preview-sweep_1.2s_ease-in-out_infinite]" />
          </div>
        </div>
      )}
      <style>{`
        @keyframes preview-sweep {
          0% { left: -33%; }
          100% { left: 100%; }
        }
      `}</style>
    </div>
  );
};

export default BorderPreview;
