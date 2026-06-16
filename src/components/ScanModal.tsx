import { Loader2 } from "lucide-react";
import useAppStore from "../store/useAppStore";

const formatCount = (n: number) => n.toLocaleString("en-US");

const truncatePath = (path: string, max = 56) => {
  if (path.length <= max) return path;
  return "…" + path.slice(path.length - max + 1);
};

/*
 * Full-screen, non-dismissable overlay shown while scan_library walks the tree.
 * Non-dismissable by design - swapping directories mid-scan would leave an
 * orphan spawn_blocking task chewing through IO and emitting events that
 * contradict the new scan. Simpler to just lock the UI until it finishes.
 */
const ScanModal = () => {
  const scan = useAppStore((s) => s.scan);

  if (!scan.active) return null;

  return (
    <div className="fixed inset-0 z-[100] bg-background/80 backdrop-blur-md flex items-center justify-center">
      <div className="w-[440px] rounded-xl border border-border bg-card text-card-foreground shadow-2xl p-6 flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <Loader2 className="h-5 w-5 animate-spin text-accent" />
          <div className="flex flex-col">
            <span className="text-sm font-semibold text-foreground">
              Scanning library
            </span>
            {scan.path && (
              <span
                className="text-xs text-muted-foreground truncate"
                title={scan.path}
              >
                {truncatePath(scan.path)}
              </span>
            )}
          </div>
        </div>

        <div className="h-1 w-full rounded-full bg-muted overflow-hidden relative">
          <div className="absolute inset-y-0 w-1/3 bg-accent/80 animate-[scan-sweep_1.4s_ease-in-out_infinite]" />
        </div>

        <div className="grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-md border border-border bg-background/50 px-3 py-2 flex flex-col">
            <span className="text-xs uppercase tracking-wide text-muted-foreground">
              Folders
            </span>
            <span className="text-base font-mono text-foreground">
              {formatCount(scan.folders)}
            </span>
          </div>
          <div className="rounded-md border border-border bg-background/50 px-3 py-2 flex flex-col">
            <span className="text-xs uppercase tracking-wide text-muted-foreground">
              Images found
            </span>
            <span className="text-base font-mono text-foreground">
              {formatCount(scan.images)}
            </span>
          </div>
        </div>
      </div>

      <style>{`
        @keyframes scan-sweep {
          0% { left: -33%; }
          100% { left: 100%; }
        }
      `}</style>
    </div>
  );
};

export default ScanModal;
