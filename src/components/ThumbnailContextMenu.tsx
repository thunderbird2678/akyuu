import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import useAppStore, { selectBulkTargets } from "../store/useAppStore";
import type { ImageInfo } from "../types";

interface Props {
  image: ImageInfo;
  /*
   * openIndex is the index into the currently-rendered filteredImages that
   * corresponds to `image`. Passed through from the grid (or filmstrip)
   * because the context menu itself doesn't know where in the list the
   * item is. null means "Open" is disabled - that's what we use in places
   * where there's no natural index (e.g. if the menu is ever used for a
   * detached thumbnail, though today we only wire it into grids).
   */
  openIndex: number | null;
  /*
   * Viewer mode (detail image + filmstrip): the menu acts on `image` alone and
   * never consults grid selection, which is stale while the viewer is open.
   * Right-clicking a filmstrip thumb also moves the viewer to it so
   * viewer-scoped actions like the tag palette hit the same photo.
   */
  viewer?: boolean;
  children: ReactNode;
}

const isMac = /Mac/i.test(navigator.platform);
const REVEAL_LABEL = isMac
  ? "Reveal in Finder"
  : /Win/i.test(navigator.platform)
    ? "Show in File Explorer"
    : "Show in File Manager";

/*
 * Selection-aware right-click. Finder convention: right-click on a photo
 * that's already in the selection → menu acts on the whole selection;
 * right-click on a photo outside the selection → replace selection with
 * just that one and operate on it. This is driven off selectedPaths in
 * the store, so the menu's callbacks always look up the current target
 * set lazily on click rather than capturing at open-time (prevents a
 * stale-selection bug if the user shift-clicks something else while the
 * menu is open - though Radix typically closes the menu on outside
 * clicks anyway).
 */
const ThumbnailContextMenu = ({
  image,
  openIndex,
  viewer = false,
  children,
}: Props) => {
  const setSelection = useAppStore((s) => s.setSelection);
  const bulkUpdateRating = useAppStore((s) => s.bulkUpdateRating);
  const openPalette = useAppStore((s) => s.openPalette);
  const requestDelete = useAppStore((s) => s.requestDelete);
  const requestPurge = useAppStore((s) => s.requestPurge);
  const restorePaths = useAppStore((s) => s.restorePaths);
  const setSelectedIndex = useAppStore((s) => s.setSelectedIndex);
  const openExportBorders = useAppStore((s) => s.openExportBorders);

  const resolveTargets = (): string[] => {
    if (viewer) {
      if (openIndex !== null) setSelectedIndex(openIndex);
      return [image.path];
    }
    const state = useAppStore.getState();
    if (state.selectedPaths.has(image.path)) {
      return selectBulkTargets(state);
    }
    setSelection([image.path], image.path);
    return [image.path];
  };

  const count = useAppStore((s) =>
    !viewer && s.selectedPaths.has(image.path) ? s.selectedPaths.size : 1,
  );
  const multi = count > 1;

  const handleOpen = () => {
    if (openIndex === null) return;
    setSelection([image.path], image.path);
    setSelectedIndex(openIndex);
  };

  const handleRate = (rating: number | undefined) => {
    const targets = resolveTargets();
    bulkUpdateRating(rating, targets);
  };

  const handleTag = () => {
    const targets = resolveTargets();
    if (targets.length === 0) return;
    openPalette("tag");
  };

  const handleReveal = () => {
    invoke("reveal_in_finder", { path: image.path }).catch((err) =>
      console.error("reveal_in_finder failed:", err),
    );
  };

  const handleExportBorders = () => {
    const targets = resolveTargets();
    if (targets.length === 0) return;
    openExportBorders(targets);
  };

  const handleDelete = () => {
    const targets = resolveTargets();
    if (targets.length === 0) return;
    requestDelete(targets);
  };

  /*
   * Deleted-view actions. From the viewer, close it first: the photo is
   * about to leave the list the viewer is indexing into.
   */
  const handleRestore = () => {
    const targets = resolveTargets();
    if (targets.length === 0) return;
    if (viewer) setSelectedIndex(null);
    restorePaths(targets);
  };

  const handlePurge = () => {
    const targets = resolveTargets();
    if (targets.length === 0) return;
    if (viewer) setSelectedIndex(null);
    requestPurge(targets);
  };

  const label = multi ? `${count} photos` : "photo";

  if (image.deleted) {
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent>
          {!viewer && (
            <ContextMenuItem
              disabled={multi || openIndex === null}
              onSelect={handleOpen}
            >
              Open
            </ContextMenuItem>
          )}
          <ContextMenuItem onSelect={handleRestore}>
            Restore {label}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={handlePurge}
            className="text-destructive-foreground focus:bg-destructive focus:text-destructive-foreground"
          >
            Delete {label} permanently…
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {!viewer && (
          <ContextMenuItem
            disabled={multi || openIndex === null}
            onSelect={handleOpen}
          >
            Open
          </ContextMenuItem>
        )}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            Rate {multi ? `(${count})` : ""}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuItem onSelect={() => handleRate(undefined)}>
              Clear rating
            </ContextMenuItem>
            <ContextMenuSeparator />
            {[1, 2, 3, 4, 5].map((n) => (
              <ContextMenuItem key={n} onSelect={() => handleRate(n)}>
                {"★".repeat(n)}
                <span className="text-muted-foreground/50 tracking-tight">
                  {"★".repeat(5 - n)}
                </span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuItem onSelect={handleTag}>
          Add Tag… {multi ? `(${count})` : ""}
        </ContextMenuItem>
        <ContextMenuItem onSelect={handleExportBorders}>
          Export with borders… {multi ? `(${count})` : ""}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={multi} onSelect={handleReveal}>
          {REVEAL_LABEL}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={handleDelete}
          className="text-destructive-foreground focus:bg-destructive focus:text-destructive-foreground"
        >
          Delete {label}…
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
};

export default ThumbnailContextMenu;
