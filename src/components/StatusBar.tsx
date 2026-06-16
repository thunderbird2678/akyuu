import { ChevronDown, ChevronUp } from "lucide-react";
import useAppStore from "../store/useAppStore";
import { cn } from "@/lib/utils";
import PrewarmProgress from "./StatusBar/PrewarmProgress";
import ExifInfo from "./StatusBar/ExifInfo";

/*
 * Bottom status bar. Two slots - left is "what's the app doing"
 * (thumbnail prewarm progress), right is "what's the user looking at"
 * (EXIF for detail view or hover). Both slots own their own subscriptions
 * so StatusBar itself rerenders only when visibility toggles; the busy
 * subs live inside the slot components.
 *
 * Collapsed state renders just a narrow chevron tab anchored bottom-right
 * so the bar is still discoverable without taking up vertical real estate.
 * We don't render the full bar behind the chevron because that would
 * continue polling get_thumb_stats for nothing.
 */
interface Props {
  /*
   * Path of the image currently displayed in DetailView, or null when
   * the grid is active. Passed down from App - the derivation lives
   * there alongside filteredImages, so the status bar doesn't need to
   * know about the filter/group pipeline.
   */
  detailPath: string | null;
}

const StatusBar = ({ detailPath }: Props) => {
  const visible = useAppStore((s) => s.statusBarVisible);
  const toggle = useAppStore((s) => s.toggleStatusBar);

  if (!visible) {
    return (
      <button
        onClick={toggle}
        aria-label="Show status bar"
        className={cn(
          "fixed bottom-1 right-1 z-40",
          "flex items-center justify-center",
          "h-5 w-5 rounded",
          "bg-muted/80 hover:bg-muted text-muted-foreground hover:text-foreground",
          "border border-border",
        )}
      >
        <ChevronUp className="h-3 w-3" />
      </button>
    );
  }

  return (
    <div
      className={cn(
        "shrink-0 select-none",
        "h-6 flex items-center gap-2 px-2",
        "border-t border-border bg-background/95 backdrop-blur-sm",
        "text-[11px] text-muted-foreground tabular-nums",
      )}
    >
      <div className="min-w-0 flex-1 overflow-hidden">
        <PrewarmProgress />
      </div>
      <div className="shrink-0 flex items-center">
        <ExifInfo detailPath={detailPath} />
      </div>
      <button
        onClick={toggle}
        aria-label="Hide status bar"
        className="shrink-0 ml-1 p-0.5 rounded hover:bg-muted hover:text-foreground"
      >
        <ChevronDown className="h-3 w-3" />
      </button>
    </div>
  );
};

export default StatusBar;
