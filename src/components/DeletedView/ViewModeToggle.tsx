import { useMemo } from "react";
import useAppStore, { placePath } from "../../store/useAppStore";
import { isUnderAnyFolder } from "../../utils/folderTree";
import { collapseGroups } from "../../utils/grouping";
import { cn } from "@/lib/utils";

/*
 * Photos / Deleted switch at the right end of the header. Hidden while
 * nothing is deleted anywhere (the store drops back to Photos when the last
 * deleted photo is restored or erased). The count follows the selected
 * folders: deleted photos count under the folder they came from.
 */
const ViewModeToggle = () => {
  const viewMode = useAppStore((s) => s.viewMode);
  const setViewMode = useAppStore((s) => s.setViewMode);
  const deletedImages = useAppStore((s) => s.deletedImages);
  const activeFolderPaths = useAppStore((s) => s.activeFolderPaths);

  const deletedCount = useMemo(() => {
    const faces = collapseGroups(deletedImages).images;
    if (activeFolderPaths.size === 0) return faces.length;
    return faces.filter((img) =>
      isUnderAnyFolder(placePath(img), activeFolderPaths),
    ).length;
  }, [deletedImages, activeFolderPaths]);

  if (deletedImages.length === 0) return null;

  const segment = (mode: "photos" | "deleted", label: string) => (
    <button
      type="button"
      onClick={() => void setViewMode(mode)}
      aria-pressed={viewMode === mode}
      className={cn(
        "h-6 rounded px-2 text-xs transition-colors cursor-default",
        viewMode === mode
          ? "bg-secondary text-secondary-foreground"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );

  return (
    <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
      {segment("photos", "Photos")}
      {segment(
        "deleted",
        deletedCount > 0 ? `Deleted (${deletedCount})` : "Deleted",
      )}
    </div>
  );
};

export default ViewModeToggle;
