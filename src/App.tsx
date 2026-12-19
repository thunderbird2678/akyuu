import {
  useMemo,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { ImageInfo, OtherFile } from "./types";
import useAppStore, {
  placePath,
  rootOverlaps,
  selectDialogOpen,
} from "./store/useAppStore";
import { applyFilters, isFilterActive } from "./utils/filters";
import { isUnderAnyFolder } from "./utils/folderTree";
import { collapseGroups } from "./utils/grouping";
import { usePalette } from "./hooks/usePalette";
import { useScanEvents } from "./hooks/useScanEvents";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import PhotoGrid from "./components/PhotoGrid";
import OtherFilesList from "./components/OtherFilesList";
import DetailView from "./components/DetailView";
import FilterBar from "./components/FilterBar";
import Sidebar from "./components/Sidebar";
import ScanModal from "./components/ScanModal";
import TagPalette from "./components/CommandPalette/TagPalette";
import FilterPalette from "./components/CommandPalette/FilterPalette";
import DebugOverlay from "./components/DebugOverlay";
import ExportBordersModal from "./components/ExportBordersModal/ExportBordersModal";
import StatusBar from "./components/StatusBar";
import ThumbNotices from "./components/ThumbNotices";
import ViewModeToggle from "./components/DeletedView/ViewModeToggle";
import DeletedActions from "./components/DeletedView/DeletedActions";
import DeleteDialogs from "./components/DeletedView/DeleteDialogs";

interface LoadLibraryResult {
  root: string;
  cached: boolean;
  folders: string[];
  images: ImageInfo[];
}

interface AppProps {
  initialRoots: string[];
}

const App = ({ initialRoots }: AppProps) => {
  usePalette();
  useScanEvents();

  /*
   * Per-slice selectors instead of a useAppStore() destructure. The
   * destructure form subscribes to the whole store, so App rerenders on
   * every unrelated state change - selection set mutations, tag catalog
   * merges, zoom ticks, scan progress events - and since App is the
   * parent of PhotoGrid + DetailView, those rerenders cascade even when
   * nothing App actually reads has changed. Narrowing subscriptions to
   * the exact slices App consumes lets the grid and viewer stay put
   * during unrelated state churn.
   */
  const roots = useAppStore((s) => s.roots);
  const activeFolderPaths = useAppStore((s) => s.activeFolderPaths);
  const liveImages = useAppStore((s) => s.images);
  const deletedImages = useAppStore((s) => s.deletedImages);
  const viewMode = useAppStore((s) => s.viewMode);
  const refreshDeleted = useAppStore((s) => s.refreshDeleted);
  /*
   * The Deleted view reuses the whole grid/viewer pipeline with the deleted
   * photos as its source; folder filtering goes by their original folder.
   */
  const images = viewMode === "deleted" ? deletedImages : liveImages;
  const selectedIndex = useAppStore((s) => s.selectedIndex);
  const filter = useAppStore((s) => s.filter);
  const filterBarVisible = useAppStore((s) => s.filterBarVisible);
  const activePalette = useAppStore((s) => s.activePalette);
  const exportBordersTargets = useAppStore((s) => s.exportBordersTargets);
  const scan = useAppStore((s) => s.scan);
  const mergeRootResult = useAppStore((s) => s.mergeRootResult);
  const setSelectedIndex = useAppStore((s) => s.setSelectedIndex);
  const toggleFilterBar = useAppStore((s) => s.toggleFilterBar);
  const openPalette = useAppStore((s) => s.openPalette);
  const closePalette = useAppStore((s) => s.closePalette);
  const toggleDebugOverlay = useAppStore((s) => s.toggleDebugOverlay);

  /*
   * Collapse THEN filter. Filters run against the group's face (JPEG when
   * paired), not every on-disk file, so a "rating ≥ 3" filter shows one
   * tile per 3-star pair instead of surfacing the RAW separately with no
   * rating of its own. memberMap is kept around for components that need
   * to know "is this tile representing a group of 2+ files?" (currently
   * just the Thumbnail badge).
   */
  const { displayImages, memberMap } = useMemo(() => {
    const { images: collapsed, memberMap } = collapseGroups(images);
    return { displayImages: collapsed, memberMap };
  }, [images]);

  const filteredImages = useMemo(() => {
    const filtered = applyFilters(displayImages, filter);
    /*
     * activeFolderPaths empty means "show everything in the union"; otherwise
     * narrow to images under any selected folder.
     */
    return activeFolderPaths.size > 0
      ? filtered.filter((img) =>
          isUnderAnyFolder(placePath(img), activeFolderPaths),
        )
      : filtered;
  }, [displayImages, filter, activeFolderPaths]);

  /*
   * Non-photo files (stray videos etc.) under whatever the grid is showing:
   * the selected folders, or every library root when none is selected. Not
   * shown in the Deleted view. Refetched when the folder scope changes or a
   * scan changes the photo count; a rating or tag edit leaves it alone.
   */
  const otherFileBases = useMemo(
    () =>
      viewMode === "deleted"
        ? []
        : activeFolderPaths.size > 0
          ? [...activeFolderPaths]
          : roots,
    [viewMode, activeFolderPaths, roots],
  );
  const liveImageCount = liveImages.length;
  const [otherFiles, setOtherFiles] = useState<OtherFile[]>([]);
  useEffect(() => {
    if (otherFileBases.length === 0) {
      setOtherFiles([]);
      return;
    }
    let cancelled = false;
    invoke<OtherFile[]>("list_other_files", { folders: otherFileBases })
      .then((files) => {
        if (!cancelled) setOtherFiles(files);
      })
      .catch((err) => console.error("list_other_files failed:", err));
    return () => {
      cancelled = true;
    };
  }, [otherFileBases, liveImageCount]);

  /*
   * selectedIndex alone is not a safe gate for DetailView: filter changes can
   * shrink filteredImages below the stored index, leaving DetailView to crash
   * on images[selectedIndex].path etc. Derive "is a valid image actually at
   * this index?" once and use that everywhere the grid/detail split is made.
   * When it's false we fall back to grid view; the stale selectedIndex in the
   * store gets overwritten the next time the user clicks a thumbnail.
   */
  const selectedImage =
    selectedIndex !== null ? (filteredImages[selectedIndex] ?? null) : null;
  const hasSelection = selectedImage !== null;

  /*
   * selectedIndex is positional, so when the list itself changes under an
   * open viewer (a filter tweak) the same index would show a different
   * photo. Follow the photo by path instead: if filteredImages changed and
   * the previously-viewed photo is still in it, move the index to it. If it
   * was filtered out or deleted, leave the index alone (existing fallback).
   * Only remap on a list change, never on a plain index change, or arrow
   * navigation would snap straight back.
   */
  const viewerPathRef = useRef<string | null>(null);
  const viewerListRef = useRef(filteredImages);
  useLayoutEffect(() => {
    const listChanged = viewerListRef.current !== filteredImages;
    viewerListRef.current = filteredImages;
    if (selectedIndex === null) {
      viewerPathRef.current = null;
      return;
    }
    const prevPath = viewerPathRef.current;
    if (
      listChanged &&
      prevPath !== null &&
      filteredImages[selectedIndex]?.path !== prevPath
    ) {
      const idx = filteredImages.findIndex((img) => img.path === prevPath);
      if (idx !== -1) {
        setSelectedIndex(idx);
        return;
      }
    }
    viewerPathRef.current = filteredImages[selectedIndex]?.path ?? null;
  }, [filteredImages, selectedIndex, setSelectedIndex]);

  /*
   * Sidebar counts bucket by path, so deleted photos count under the folder
   * they came from.
   */
  const sidebarImages = useMemo(() => {
    const filtered = applyFilters(displayImages, filter);
    return viewMode === "deleted"
      ? filtered.map((img) => ({ ...img, path: placePath(img) }))
      : filtered;
  }, [displayImages, filter, viewMode]);

  /*
   * Global hotkey listener on `window` - this is one of the rare genuine
   * justifications for window-level event handling. There is no single DOM
   * node that reliably holds focus across all app states (grid, detail view,
   * palettes, filter bar inputs). The handler is stable because `openPalette`
   * and `closePalette` are Zustand actions whose references never change.
   */
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (selectDialogOpen(useAppStore.getState())) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === "t") {
        // Deleted photos are read-only: no tagging.
        if (useAppStore.getState().viewMode === "deleted") return;
        e.preventDefault();
        activePalette === "tag" ? closePalette() : openPalette("tag");
      }
      if (mod && e.key === "f") {
        e.preventDefault();
        activePalette === "filter" ? closePalette() : openPalette("filter");
      }
      /*
       * Cmd/Ctrl+Shift+D toggles the dev stats overlay. Mirrors devtools
       * conventions and avoids stomping on the browser's Cmd+D bookmark.
       */
      if (mod && e.shiftKey && (e.key === "D" || e.key === "d")) {
        e.preventDefault();
        toggleDebugOverlay();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [activePalette, openPalette, closePalette, toggleDebugOverlay]);

  /*
   * Resolves true once the root's images are in the store, false if it was
   * refused or failed to load (e.g. its drive isn't mounted).
   */
  const addRoot = useCallback(
    async (path: string): Promise<boolean> => {
      const existing = useAppStore.getState().roots;
      if (rootOverlaps(existing, path)) {
        console.warn(
          "Refused to add overlapping root:",
          path,
          "(conflicts with existing roots)",
        );
        return false;
      }
      try {
        const result = await invoke<LoadLibraryResult>("load_library", {
          path,
        });
        mergeRootResult(result.root, {
          folders: result.folders,
          images: result.images,
        });
        /*
         * Also repairs any delete/restore a crash interrupted (see
         * reconcile in src-tauri/src/commands/deleted.rs).
         */
        void refreshDeleted();

        /*
         * Prewarm is per-root additive: the Rust side owns its own
         * scheduler/semaphore, so calling it each time just extends the
         * background queue. Fire-and-forget for the same reason as before -
         * the on-demand protocol handler covers any thumb that prewarm
         * hasn't reached yet.
         */
        /*
         * Faces only: the RAW half of a RAW+JPG pair never gets its own
         * thumbnail.
         */
        invoke("prewarm_library", {
          paths: collapseGroups(result.images).images.map((img) => img.path),
        }).catch((err) => console.error("prewarm_library failed:", err));
        return true;
      } catch (err) {
        console.error("load_library failed for", path, err);
        return false;
      }
    },
    [mergeRootResult, refreshDeleted],
  );

  const handleAddLibrary = useCallback(async () => {
    if (scan.active) return;
    const selected = await open({ directory: true, multiple: false });
    if (!selected) return;
    await addRoot(selected as string);
  }, [scan.active, addRoot]);

  /*
   * Bootstrap the persisted roots once on mount. StrictMode fires effects
   * twice in dev; the ref gate prevents us from kicking off duplicate
   * load_library IPC calls. The overlap check inside addRoot is a second
   * line of defense - even without the ref, the second fire would no-op
   * because each root would already be present.
   */
  const didHydrateRef = useRef(false);
  useEffect(() => {
    if (didHydrateRef.current) return;
    didHydrateRef.current = true;
    Promise.all(initialRoots.map(addRoot)).then((loaded) => {
      /*
       * One-time move of the previous per-folder .thumbs files into each
       * library's thumbnail database (<library>/.akyuu/thumbs.db); the
       * backend deletes the .thumbs folders afterwards and no-ops for
       * libraries already migrated. Only when EVERY library loaded, so a
       * half-mounted setup never runs it.
       */
      if (loaded.length === 0 || !loaded.every(Boolean)) return;
      const faces = collapseGroups(useAppStore.getState().images).images;
      invoke("migrate_legacy_thumbs", {
        paths: faces.map((img) => img.path),
      }).catch((err) => console.error("migrate_legacy_thumbs failed:", err));
    });
  }, [initialRoots, addRoot]);

  const hasLibraryUI = roots.length > 0 || initialRoots.length > 0;
  const folderGridKey =
    viewMode +
    ":" +
    (activeFolderPaths.size === 0
      ? "__all__"
      : [...activeFolderPaths].sort().join("\0"));

  const headerLabel =
    activeFolderPaths.size === 0
      ? roots.length > 1
        ? `${roots.length} libraries`
        : (roots[0] ?? "")
      : activeFolderPaths.size === 1
        ? [...activeFolderPaths][0]
        : `${activeFolderPaths.size} folders`;

  if (!hasLibraryUI) {
    return (
      <>
        <div className="flex h-screen w-screen items-center justify-center bg-background">
          <div className="flex flex-col items-center gap-4">
            <p className="text-muted-foreground text-sm tracking-widest uppercase">
              Project Swift
            </p>
            <Button onClick={handleAddLibrary} size="lg" disabled={scan.active}>
              {scan.active ? "Scanning…" : "Open Library"}
            </Button>
          </div>
        </div>
        <ScanModal />
        <DebugOverlay />
      </>
    );
  }

  const detailPath = selectedImage?.path ?? null;

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-col h-screen w-screen bg-background text-foreground overflow-hidden">
        <div
          className={[
            "flex flex-1 min-h-0 overflow-hidden transition-[filter]",
            activePalette !== null || exportBordersTargets !== null
              ? "blur-sm"
              : "",
          ].join(" ")}
        >
          <Sidebar
            filteredImages={sidebarImages}
            onAddLibrary={handleAddLibrary}
          />
          <div className="flex flex-1 flex-col overflow-hidden">
            <header className="flex items-center justify-between px-4 py-2 border-b border-border shrink-0">
              <span
                className="text-muted-foreground text-xs truncate max-w-sm"
                title={headerLabel}
              >
                {headerLabel}
              </span>
              <div className="flex items-center gap-3">
                {viewMode === "deleted" && <DeletedActions />}
                <span className="text-muted-foreground text-xs tabular-nums">
                  {filteredImages.length}
                  {filteredImages.length !== displayImages.length &&
                    `/${displayImages.length}`}{" "}
                  {filteredImages.length === 1 ? "image" : "images"}
                </span>
                <Button
                  variant={
                    filterBarVisible || isFilterActive(filter)
                      ? "secondary"
                      : "ghost"
                  }
                  size="sm"
                  onClick={toggleFilterBar}
                >
                  {isFilterActive(filter) ? "Filters ●" : "Filters"}
                </Button>
                <ViewModeToggle />
              </div>
            </header>
            {filterBarVisible && <FilterBar />}
            <main className="flex-1 overflow-hidden relative">
              {/*
               * PhotoGrid stays mounted while DetailView is active so its scroll
               * position and already-loaded <img> elements survive a round-trip.
               * We use absolute-stacking + visibility rather than display:none
               * because VirtuosoGrid's internal ResizeObserver would otherwise
               * see 0x0 and collapse its virtual range, remounting items.
               */}
              {filteredImages.length > 0 ? (
                <div
                  className="absolute inset-0"
                  style={{
                    visibility: hasSelection ? "hidden" : "visible",
                    pointerEvents: hasSelection ? "none" : "auto",
                  }}
                  aria-hidden={hasSelection}
                >
                  {/*
                   * Keying on activeFolderPath forces VirtuosoGrid to fully
                   * remount when the user picks a different folder from the
                   * sidebar. Without this, Virtuoso reuses its DOM nodes and
                   * preserves scroll position from the previous selection,
                   * which causes stale thumbnails to linger while new <img src>
                   * fetches race to replace them.
                   */}
                  <PhotoGrid
                    key={folderGridKey}
                    images={filteredImages}
                    memberMap={memberMap}
                    onSelect={setSelectedIndex}
                    otherFiles={otherFiles}
                    otherFileBases={otherFileBases}
                  />
                </div>
              ) : otherFiles.length > 0 && !hasSelection ? (
                /*
                 * No photos to grid, but stray files to list: show just the
                 * list, with a short note where the grid would be.
                 */
                <div className="h-full overflow-y-auto px-[30px] pb-[30px]">
                  <p className="pt-8 text-muted-foreground text-sm">
                    {isFilterActive(filter)
                      ? "No images match the current filters"
                      : "No supported images in this folder"}
                  </p>
                  <OtherFilesList files={otherFiles} bases={otherFileBases} />
                </div>
              ) : (
                !hasSelection && (
                  <div className="flex h-full items-center justify-center text-muted-foreground text-sm">
                    {isFilterActive(filter)
                      ? "No images match the current filters"
                      : roots.length === 0
                        ? "Loading library…"
                        : viewMode === "deleted"
                          ? "No deleted photos here"
                          : "No supported images in this folder"}
                  </div>
                )
              )}
              {hasSelection && (
                <div className="absolute inset-0">
                  <DetailView images={filteredImages} />
                </div>
              )}
            </main>
          </div>
        </div>

        <StatusBar detailPath={detailPath} />

        {activePalette === "tag" && <TagPalette />}
        {activePalette === "filter" && <FilterPalette />}
        {exportBordersTargets !== null && <ExportBordersModal />}
        <ScanModal />
        <ThumbNotices />
        <DeleteDialogs />
        <DebugOverlay />
      </div>
    </TooltipProvider>
  );
};

export default App;
