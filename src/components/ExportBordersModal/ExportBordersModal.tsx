import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import useAppStore from "../../store/useAppStore";
import BorderPreview from "./BorderPreview";
import ExportControlRow from "./ExportControlRow";

interface ExportBordersResult {
  exported: number;
  failed: { path: string; error: string }[];
}

interface ExportDimensions {
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
}

interface ExportProgress {
  current: number;
  total: number;
  path: string;
}

const DIMENSIONS_DEBOUNCE_MS = 150;

const truncatePath = (path: string): string => {
  const parts = path.split("/");
  if (parts.length <= 2) return path;
  const last = parts[parts.length - 1];
  const parent = parts[parts.length - 2];
  return `${parent}/${last}`;
};

const ExportBordersModal = () => {
  const exportBordersTargets = useAppStore((s) => s.exportBordersTargets);
  const closeExportBorders = useAppStore((s) => s.closeExportBorders);
  const { resolutionPct, jpegQuality, borderPx, color } = useAppStore(
    (s) => s.exportSettings,
  );
  const setExportSettings = useAppStore((s) => s.setExportSettings);

  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<ExportDimensions | null>(null);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(
    null,
  );

  const previewPath = exportBordersTargets?.[0] ?? null;
  const count = exportBordersTargets?.length ?? 0;

  const handleClose = useCallback(() => {
    if (exporting) return;
    closeExportBorders();
  }, [exporting, closeExportBorders]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleClose]);

  useEffect(() => {
    return () => {
      invoke("clear_export_preview_cache").catch((err) =>
        console.error("clear_export_preview_cache failed:", err),
      );
    };
  }, []);

  useEffect(() => {
    if (!previewPath) {
      setDimensions(null);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      invoke<ExportDimensions>("get_export_dimensions", {
        path: previewPath,
        resolutionPct,
        borderPx,
      })
        .then((dims) => {
          if (!cancelled) setDimensions(dims);
        })
        .catch((err) => {
          console.error("get_export_dimensions failed:", err);
          if (!cancelled) setDimensions(null);
        });
    }, DIMENSIONS_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [previewPath, resolutionPct, borderPx]);

  const handleExport = async () => {
    if (!exportBordersTargets || exportBordersTargets.length === 0) return;

    const dest = await open({ directory: true, multiple: false });
    if (!dest) return;

    setExporting(true);
    setStatus(null);
    setExportProgress({
      current: 0,
      total: exportBordersTargets.length,
      path: "",
    });

    const unlisteners: UnlistenFn[] = [];
    try {
      unlisteners.push(
        await listen<ExportProgress>("export-progress", (event) => {
          setExportProgress(event.payload);
        }),
      );

      const result = await invoke<ExportBordersResult>("export_with_borders", {
        paths: exportBordersTargets,
        destDir: dest,
        resolutionPct,
        jpegQuality,
        borderPx,
        color,
      });

      if (result.failed.length === 0) {
        setStatus(
          `Exported ${result.exported} photo${result.exported === 1 ? "" : "s"}.`,
        );
        setTimeout(() => closeExportBorders(), 1200);
      } else {
        setStatus(
          `Exported ${result.exported}, failed ${result.failed.length}. Check console for details.`,
        );
        console.error("export_with_borders failures:", result.failed);
      }
    } catch (err) {
      console.error("export_with_borders failed:", err);
      setStatus("Export failed. See console for details.");
    } finally {
      unlisteners.forEach((fn) => fn());
      setExporting(false);
      setExportProgress(null);
    }
  };

  if (!exportBordersTargets || !previewPath) return null;

  const previewName = previewPath.split("/").pop() ?? previewPath;
  const progressPct =
    exportProgress && exportProgress.total > 0
      ? Math.min(
          100,
          Math.round((exportProgress.current / exportProgress.total) * 100),
        )
      : 0;

  const dimensionsLabel = dimensions
    ? `${dimensions.sourceWidth}×${dimensions.sourceHeight} → ${dimensions.outputWidth}×${dimensions.outputHeight}`
    : null;

  return (
    <div
      className="fixed inset-0 bg-background/60 backdrop-blur-sm z-50 flex items-center justify-center"
      onClick={handleClose}
    >
      <div
        className="w-[480px] flex flex-col rounded-xl bg-popover text-popover-foreground border border-border shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 pt-4 pb-2 border-b border-border">
          <h2 className="text-sm font-medium">Export</h2>
          <p className="text-xs text-muted-foreground mt-1">
            {count} photo{count === 1 ? "" : "s"} · JPEG output
          </p>
        </div>

        <div className="px-4 py-4 flex flex-col gap-4">
          <BorderPreview
            imagePath={previewPath}
            resolutionPct={resolutionPct}
            jpegQuality={jpegQuality}
            borderPx={borderPx}
            color={color}
          />

          <div className="flex flex-col gap-0.5 text-center">
            <p className="text-[11px] text-muted-foreground truncate">
              Preview: {previewName}
              {count > 1 ? ` (+${count - 1} more)` : ""}
            </p>
            <p className="text-[10px] text-muted-foreground/80">
              Preview is downscaled for speed — export uses full resolution
            </p>
            {dimensionsLabel && (
              <p className="text-[11px] text-muted-foreground tabular-nums">
                {dimensionsLabel}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-3">
            <ExportControlRow
              label="Resolution"
              valueLabel={`${resolutionPct}%`}
              min={25}
              max={100}
              step={1}
              value={resolutionPct}
              onValueChange={(value) =>
                setExportSettings({ resolutionPct: value })
              }
              disabled={exporting}
            />
            <ExportControlRow
              label="Quality"
              valueLabel={`${jpegQuality}`}
              min={1}
              max={100}
              step={1}
              value={jpegQuality}
              onValueChange={(value) =>
                setExportSettings({ jpegQuality: value })
              }
              disabled={exporting}
            />
            <ExportControlRow
              label="Border"
              valueLabel={`${borderPx}px`}
              min={30}
              max={150}
              step={10}
              value={borderPx}
              onValueChange={(value) => setExportSettings({ borderPx: value })}
              disabled={exporting}
            />

            <div className="flex items-center gap-3">
              <label className="text-xs text-muted-foreground shrink-0 w-20">
                Colour
              </label>
              <input
                type="color"
                value={color}
                onChange={(e) => setExportSettings({ color: e.target.value })}
                disabled={exporting}
                className="h-8 w-12 rounded border border-border cursor-pointer bg-transparent disabled:opacity-50"
              />
              <span className="text-xs text-muted-foreground tabular-nums uppercase">
                {color}
              </span>
            </div>
          </div>

          {exporting && exportProgress && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                <span>
                  {exportProgress.current}/{exportProgress.total}
                </span>
                <span>{progressPct}%</span>
              </div>
              <div className="relative h-1 w-full rounded bg-muted overflow-hidden">
                <div
                  className="absolute inset-y-0 left-0 bg-[color:var(--wal-accent)] transition-[width] duration-300 ease-out"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              {exportProgress.path && (
                <p
                  className="text-[11px] text-muted-foreground truncate"
                  title={exportProgress.path}
                >
                  {truncatePath(exportProgress.path)}
                </p>
              )}
            </div>
          )}

          {status && !exporting && (
            <p className="text-xs text-muted-foreground text-center">
              {status}
            </p>
          )}
        </div>

        <div className="px-4 py-3 border-t border-border flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleClose}
            disabled={exporting}
          >
            Cancel
          </Button>
          <Button size="sm" onClick={handleExport} disabled={exporting}>
            {exporting ? "Exporting…" : "Export…"}
          </Button>
        </div>
      </div>
    </div>
  );
};

export default ExportBordersModal;
