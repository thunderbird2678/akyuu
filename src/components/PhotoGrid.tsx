import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { VirtuosoGrid, type VirtuosoGridHandle } from "react-virtuoso";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ImageInfo, OtherFile } from "../types";
import useAppStore, {
  DEFAULT_COLS,
  selectArrowScope,
  selectDialogOpen,
} from "../store/useAppStore";
import GridCell from "./PhotoGrid/GridCell";
import OtherFilesList from "./OtherFilesList";
import { primeThumbPath, startExternalDrag } from "../utils/drag";

interface Props {
  images: ImageInfo[];
  memberMap: Map<string, string[]>;
  onSelect: (index: number) => void;
  /* Non-photo files listed read-only below the last row of the grid. */
  otherFiles: OtherFile[];
  otherFileBases: string[];
}

interface GridContext {
  otherFiles: OtherFile[];
  otherFileBases: string[];
}

/*
 * GridList reads gridCols directly from the store instead of going via a
 * CSS variable on an ancestor. Why: VirtuosoGrid's ResizeObserver only
 * fires when the List element itself resizes. Changing --grid-cols on
 * the parent silently re-lays out the grid without ever firing an RO
 * event, so Virtuoso keeps a stale itemWidth measurement. Subscribing
 * here lets us pair the layout change with a stable identity that
 * lets the parent key VirtuosoGrid on gridCols and force a re-measure.
 *
 * minmax(0, 1fr) instead of 1fr: bare 1fr is minmax(auto, 1fr), where
 * "auto" means min-content. A single child with non-trivial min-content
 * (e.g. a nested flex row that doesn't fully respect min-w-0) blows
 * that track past 1/N and collapses the others. minmax(0, 1fr) pins
 * the floor at zero and guarantees even tracks regardless of content.
 *
 * Horizontal insets live on the PhotoGrid wrapper (30px); keep left/right
 * longhands at 0 here. Still never use the `padding` shorthand on this
 * node: VirtuosoGrid injects { paddingTop, paddingBottom } into style for
 * virtual scroll height, and `padding: …` would wipe those longhands.
 */
const GridList = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(({ style, children, ...props }, ref) => {
  // Virtuoso passes its `context` to every component; keep it off the DOM.
  delete (props as { context?: unknown }).context;
  const gridCols = useAppStore((s) => s.gridCols);
  return (
    <div
      ref={ref}
      style={{
        ...style,
        display: "grid",
        gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
        gap: "6px",
        paddingLeft: "0px",
        paddingRight: "0px",
      }}
      {...props}
    >
      {children}
    </div>
  );
});
GridList.displayName = "GridList";

/*
 * Rendered by Virtuoso after the last row, inside the same scroller, so the
 * "Other files" list scrolls in under the photos. Data arrives through
 * Virtuoso's context rather than a closure so this component's identity is
 * stable and Virtuoso doesn't remount the footer on every render.
 */
const GridFooter = ({ context }: { context?: GridContext }) =>
  context ? (
    <OtherFilesList files={context.otherFiles} bases={context.otherFileBases} />
  ) : null;

/*
 * Pinch-on-trackpad arrives as wheel events with ctrlKey=true on macOS. We
 * accumulate deltaY so the gesture has a bit of damping - otherwise a
 * normal-speed pinch rips through every integer column in one tick and
 * feels twitchy. THRESHOLD is tuned for "one clear pinch = one step";
 * slower pinches accumulate across frames and still cross the threshold.
 */
const PINCH_THRESHOLD = 40;

const PhotoGrid = ({
  images,
  memberMap,
  onSelect,
  otherFiles,
  otherFileBases,
}: Props) => {
  const gridCols = useAppStore((s) => s.gridCols);
  const setGridCols = useAppStore((s) => s.setGridCols);
  const stepGridCols = useAppStore((s) => s.stepGridCols);
  const activePalette = useAppStore((s) => s.activePalette);
  const selectedPaths = useAppStore((s) => s.selectedPaths);
  const setSelection = useAppStore((s) => s.setSelection);
  const toggleSelection = useAppStore((s) => s.toggleSelection);
  const selectRange = useAppStore((s) => s.selectRange);
  const selectAll = useAppStore((s) => s.selectAll);
  const clearSelection = useAppStore((s) => s.clearSelection);
  const requestDelete = useAppStore((s) => s.requestDelete);
  const requestPurge = useAppStore((s) => s.requestPurge);
  const undoLastDelete = useAppStore((s) => s.undoLastDelete);
  const bulkUpdateRating = useAppStore((s) => s.bulkUpdateRating);
  const setHoveredPath = useAppStore((s) => s.setHoveredPath);
  const selectedIndex = useAppStore((s) => s.selectedIndex);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const virtuosoRef = useRef<VirtuosoGridHandle>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const lastViewerIndexRef = useRef<number | null>(null);
  /*
   * Moving end of a Shift+arrow range. The anchor stays put in the store
   * (Finder semantics: the range pivots around where you started), so the
   * cursor has to live somewhere else. Paired with the selection Set we
   * last wrote: if the store's Set is a different object, something else
   * (a click, Cmd+A, a filter prune) changed selection and the cursor is
   * stale, so we fall back to the anchor.
   */
  const keyCursorRef = useRef<{ path: string; sel: Set<string> } | null>(null);

  /*
   * Ordered path list: the source of truth for shift-range selection and
   * Enter-to-open. Memoized on the images prop so we don't rebuild the
   * array every render; the store's selectRange action accepts it as a
   * parameter rather than subscribing to images itself (the store is
   * filter-agnostic, so it never sees filteredImages).
   */
  const orderedPaths = useMemo(() => images.map((i) => i.path), [images]);

  useLayoutEffect(() => {
    if (selectedIndex !== null) {
      lastViewerIndexRef.current = selectedIndex;
      return;
    }
    const idx = lastViewerIndexRef.current;
    if (idx === null || idx >= images.length) return;
    virtuosoRef.current?.scrollToIndex({
      index: idx,
      align: "center",
      behavior: "auto",
    });
    lastViewerIndexRef.current = null;
  }, [selectedIndex, images.length]);

  /*
   * Keep the selection in view across filter changes. Selection is
   * path-based so it already survives, but Virtuoso keeps its pixel scroll
   * offset, so widening a filter (e.g. rated-only -> everything) dumps the
   * user near the top of a much longer list. Re-center on the selection
   * anchor (the last-clicked photo) if it's still visible, falling back to
   * the first visible selected photo. Keyed on `filter` rather than
   * `images` so ordinary metadata edits (rating a selected photo) don't
   * yank the scroll position. Folder switches remount this component, so
   * they never reach here.
   */
  const filter = useAppStore((s) => s.filter);
  const prevFilterRef = useRef(filter);
  useLayoutEffect(() => {
    if (prevFilterRef.current === filter) return;
    prevFilterRef.current = filter;
    const { selectedPaths: sel, selectionAnchor } = useAppStore.getState();
    if (sel.size === 0) return;
    let idx =
      selectionAnchor !== null && sel.has(selectionAnchor)
        ? orderedPaths.indexOf(selectionAnchor)
        : -1;
    if (idx === -1) idx = orderedPaths.findIndex((p) => sel.has(p));
    if (idx === -1) return;
    /*
     * Wait a frame: in this commit Virtuoso's scroller is still sized for
     * the old (often much shorter) list, so scrolling now would be clamped
     * by the browser to near the top. By the next frame Virtuoso has
     * re-rendered with the new totalCount and the scroller is tall enough.
     */
    requestAnimationFrame(() => {
      virtuosoRef.current?.scrollToIndex({
        index: idx,
        align: "center",
        behavior: "auto",
      });
    });
  }, [filter, orderedPaths]);

  /*
   * Handlers wrapped in useCallback so GridCell's memo can actually bail.
   * If these were inline arrows, every PhotoGrid rerender (zoom tick,
   * selection change, palette open, or the viewer's arrow-nav while the
   * grid stays mounted behind) would create new function refs, invalidate
   * every cell's props, and reconcile the entire Radix ContextMenu tree
   * ~50x. Signatures take (e, index, path) so cells can bind their own
   * identifiers at DOM-event time without needing per-cell closures.
   */
  const handleClick = useCallback(
    (e: React.MouseEvent, _index: number, path: string) => {
      if (e.shiftKey) {
        selectRange(path, orderedPaths);
      } else if (e.metaKey || e.ctrlKey) {
        toggleSelection(path);
      } else {
        setSelection([path], path);
      }
    },
    [selectRange, toggleSelection, setSelection, orderedPaths],
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent, index: number, path: string) => {
      /*
       * Suppress dblclick-to-open when modifiers are held - Cmd+dblclick
       * would otherwise toggle selection on the first click and open the
       * viewer on the second, which is surprising. Plain dblclick only.
       */
      if (e.shiftKey || e.metaKey || e.ctrlKey) return;
      setSelection([path], path);
      onSelect(index);
    },
    [setSelection, onSelect],
  );

  /*
   * Drag-out: hand the OS a list of file paths and let it handle the
   * cross-app drop. Selection-aware: dragging a thumb that's in the
   * selection carries everything selected; dragging an unselected thumb
   * carries just itself (without mutating selection, unlike the
   * right-click convention - dragging shouldn't clobber selection state).
   * The visible-set filter is applied so a filter-hidden-but-still-
   * selected photo doesn't silently tag along.
   */
  /*
   * Hover signal for the status bar's EXIF slot. setHoveredPath is a stable
   * action reference so the callback identity holds across rerenders,
   * which keeps GridCell's memo from invalidating on every PhotoGrid pass.
   * We clear to null on leave so the status bar drops the label when the
   * cursor is parked on empty gutter space.
   */
  const handleHoverEnter = useCallback(
    (path: string) => {
      setHoveredPath(path);
      /*
       * Prime the drag-icon cache for the hovered thumb so that if the
       * user starts dragging, startExternalDrag can fire synchronously
       * with a real thumb path. The IPC runs in parallel with the user's
       * usual hover-then-click delay (>100ms), so by drag time the path
       * is cached in the common case.
       */
      primeThumbPath(path);
    },
    [setHoveredPath],
  );
  const handleHoverLeave = useCallback(
    () => setHoveredPath(null),
    [setHoveredPath],
  );

  const handleDragStart = useCallback(
    (_e: React.DragEvent, _index: number, path: string) => {
      const state = useAppStore.getState();
      const visibleSet = new Set(orderedPaths);
      const paths = state.selectedPaths.has(path)
        ? [...state.selectedPaths].filter((p) => visibleSet.has(p))
        : [path];
      if (paths.length === 0) return;
      startExternalDrag(paths);
    },
    [orderedPaths],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (activePalette !== null) return;
      // The dialog owns the keyboard (Enter/Escape/Delete) while it's up.
      if (selectDialogOpen(useAppStore.getState())) return;
      /*
       * When the viewer is open, DetailView owns all non-modifier keys
       * (arrow nav, Escape, 0-5 rating) and modifier keys (Cmd+-/0/+
       * for image zoom). Bailing here prevents PhotoGrid's handlers
       * from double-firing alongside DetailView's - a latent bug the
       * old code had but never triggered because the prior bindings
       * all required modifiers that DetailView didn't intercept.
       *
       * Read via getState() (not via a selector subscription) so that
       * arrow-nav inside DetailView - which flips selectedIndex on
       * every keystroke - doesn't rerender PhotoGrid. The grid stays
       * mounted behind the viewer; subscribing here was a hidden
       * per-keystroke reconcile across the whole VirtuosoGrid.
       */
      if (useAppStore.getState().selectedIndex !== null) return;

      const mod = e.metaKey || e.ctrlKey;
      const deletedView = useAppStore.getState().viewMode === "deleted";

      if (mod && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
        if (deletedView) return;
        e.preventDefault();
        undoLastDelete();
        return;
      }

      if (mod && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        selectAll(orderedPaths);
        return;
      }

      if (mod) {
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          stepGridCols(-1);
          return;
        }
        if (e.key === "-") {
          e.preventDefault();
          stepGridCols(1);
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          setGridCols(DEFAULT_COLS);
          return;
        }
        return;
      }

      /*
       * Arrow navigation. Left/Right step one photo, Up/Down step one row
       * (gridCols). Plain arrows move a single selection; Shift+arrow
       * extends a contiguous range from the anchor. With nothing selected,
       * the first press selects the first photo. Up/Down past the first or
       * last row is a no-op rather than wrapping, matching Finder.
       */
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown"
      ) {
        if (orderedPaths.length === 0) return;
        // A selected folder with no selected photos: the sidebar owns arrows.
        if (selectArrowScope(useAppStore.getState()) !== "grid") return;
        // Leave caret movement alone in text fields (e.g. the filter bar).
        const t = e.target as HTMLElement | null;
        if (
          t &&
          (t.tagName === "INPUT" ||
            t.tagName === "TEXTAREA" ||
            t.isContentEditable)
        )
          return;
        e.preventDefault();
        const {
          selectedPaths: sel,
          selectionAnchor,
          gridCols: cols,
        } = useAppStore.getState();

        const anchorIdx =
          selectionAnchor !== null ? orderedPaths.indexOf(selectionAnchor) : -1;
        const cursor = keyCursorRef.current;
        let fromIdx =
          cursor !== null && cursor.sel === sel
            ? orderedPaths.indexOf(cursor.path)
            : -1;
        if (fromIdx === -1 && sel.has(selectionAnchor ?? ""))
          fromIdx = anchorIdx;
        if (fromIdx === -1) fromIdx = orderedPaths.findIndex((p) => sel.has(p));

        let toIdx: number;
        if (fromIdx === -1) {
          toIdx = 0;
        } else {
          const step =
            e.key === "ArrowLeft"
              ? -1
              : e.key === "ArrowRight"
                ? 1
                : e.key === "ArrowUp"
                  ? -cols
                  : cols;
          toIdx = fromIdx + step;
          if (toIdx < 0 || toIdx >= orderedPaths.length) {
            // Left/Right clamp at the ends; Up/Down off the edge does nothing.
            if (step === 1 || step === -1) return;
            // Down from the second-to-last row onto a short last row: land on the last photo.
            if (
              step > 0 &&
              Math.floor(fromIdx / cols) <
                Math.floor((orderedPaths.length - 1) / cols)
            ) {
              toIdx = orderedPaths.length - 1;
            } else {
              return;
            }
          }
        }

        const toPath = orderedPaths[toIdx];
        if (e.shiftKey && fromIdx !== -1 && anchorIdx !== -1) {
          const [lo, hi] =
            anchorIdx <= toIdx ? [anchorIdx, toIdx] : [toIdx, anchorIdx];
          setSelection(orderedPaths.slice(lo, hi + 1), selectionAnchor);
        } else {
          setSelection([toPath], toPath);
        }
        keyCursorRef.current = {
          path: toPath,
          sel: useAppStore.getState().selectedPaths,
        };

        /*
         * Scroll only as far as needed: if the cell is already fully on
         * screen leave the viewport alone, otherwise align it to whichever
         * edge it fell off. Unrendered cells (far jumps) get centered.
         */
        const scroller = scrollerRef.current;
        const cell = scroller?.querySelector<HTMLElement>(
          `[data-index="${toIdx}"]`,
        );
        if (scroller && cell) {
          const s = scroller.getBoundingClientRect();
          const c = cell.getBoundingClientRect();
          if (c.top < s.top) {
            virtuosoRef.current?.scrollToIndex({
              index: toIdx,
              align: "start",
            });
          } else if (c.bottom > s.bottom) {
            virtuosoRef.current?.scrollToIndex({ index: toIdx, align: "end" });
          }
        } else {
          virtuosoRef.current?.scrollToIndex({ index: toIdx, align: "center" });
        }
        return;
      }

      if (e.key === "Escape") {
        if (useAppStore.getState().selectedPaths.size > 0) {
          e.preventDefault();
          clearSelection();
        }
        return;
      }

      if (e.key === "Enter") {
        const sel = useAppStore.getState().selectedPaths;
        if (sel.size === 1) {
          e.preventDefault();
          const [only] = sel;
          const idx = orderedPaths.indexOf(only);
          if (idx !== -1) onSelect(idx);
        }
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        const sel = useAppStore.getState().selectedPaths;
        if (sel.size === 0) return;
        e.preventDefault();
        const visibleSet = new Set(orderedPaths);
        const toDelete = [...sel].filter((p) => visibleSet.has(p));
        if (toDelete.length === 0) return;
        // Both go through a confirmation dialog.
        if (deletedView) requestPurge(toDelete);
        else requestDelete(toDelete);
        return;
      }

      /*
       * Bulk rating shortcuts (1-5 set rating, 0 clears). Same grammar as
       * DetailView so muscle memory transfers. Gated on non-empty selection
       * to avoid stealing plain number keys when the user just happens to
       * have the grid focused with nothing selected - otherwise typing "5"
       * in a hypothetical future search bar would nuke ratings. We also
       * narrow to selection ∩ orderedPaths so photos that slipped out of
       * the current filter (but remain in selection from before) don't
       * get silently re-rated behind the user's back.
       */
      if (e.key >= "0" && e.key <= "5") {
        if (deletedView) return;
        const sel = useAppStore.getState().selectedPaths;
        if (sel.size === 0) return;
        e.preventDefault();
        const visibleSet = new Set(orderedPaths);
        const targets = [...sel].filter((p) => visibleSet.has(p));
        if (targets.length === 0) return;
        const rating = e.key === "0" ? undefined : Number(e.key);
        bulkUpdateRating(rating, targets);
        return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activePalette,
    orderedPaths,
    onSelect,
    setSelection,
    setGridCols,
    stepGridCols,
    selectAll,
    clearSelection,
    requestDelete,
    requestPurge,
    undoLastDelete,
    bulkUpdateRating,
  ]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let pinchAccum = 0;
    const onWheel = (e: WheelEvent) => {
      /*
       * The browser reports real pinch gestures as ctrlKey+wheel regardless
       * of whether Ctrl is physically held; a genuine Ctrl+scroll lands
       * here too and we treat it identically, which matches how every
       * native app handles scroll-wheel zoom.
       *
       * preventDefault stops the webview's built-in page zoom.
       * stopPropagation keeps VirtuosoGrid's internal scroller from also
       * consuming the deltaY as a scroll command - without this, a pinch
       * both zooms AND scrolls the grid simultaneously, which manifests
       * as the grid jittering vertically while you try to change zoom.
       */
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      pinchAccum += e.deltaY;
      if (pinchAccum > PINCH_THRESHOLD) {
        stepGridCols(1);
        pinchAccum = 0;
      } else if (pinchAccum < -PINCH_THRESHOLD) {
        stepGridCols(-1);
        pinchAccum = 0;
      }
    };
    /*
     * Capture phase so we intercept BEFORE the event reaches Virtuoso's
     * internal scroll container. Bubble-phase would be too late:
     * Virtuoso's scroller lives inside us, so its handler would have
     * already fired by the time the event bubbled back up here.
     */
    container.addEventListener("wheel", onWheel, {
      passive: false,
      capture: true,
    });
    return () =>
      container.removeEventListener("wheel", onWheel, { capture: true });
  }, [stepGridCols]);

  const selectionCount = selectedPaths.size;
  const gridContext = useMemo<GridContext>(
    () => ({ otherFiles, otherFileBases }),
    [otherFiles, otherFileBases],
  );

  return (
    <div ref={containerRef} className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-1 px-3 py-1 border-b border-border shrink-0">
        <span className="text-muted-foreground text-xs tabular-nums">
          {selectionCount > 0 ? `${selectionCount} selected` : ""}
        </span>
        <div className="flex items-center gap-1">
          <span className="text-muted-foreground text-xs tabular-nums">
            {gridCols} cols
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => stepGridCols(1)}
            title="Zoom out (more columns)"
          >
            <Minus className="h-3 w-3" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => stepGridCols(-1)}
            title="Zoom in (fewer columns)"
          >
            <Plus className="h-3 w-3" />
          </Button>
        </div>
      </div>
      {/*
        Keyed on gridCols so the VirtuosoGrid fully remounts when columns
        change. Virtuoso caches itemWidth/itemHeight from a ResizeObserver
        on the List, and that observer only fires when the List's own
        box resizes - not when grid-template-columns silently re-lays out
        children. Without a remount, Virtuoso keeps stale dimensions after
        a zoom step and renders the wrong number of items per row.
        Thumbnail <img> URLs stay identical across the remount, so the
        browser image cache serves them instantly - no thumbnail reflow,
        no network churn.
      */}
      <div className="min-h-0 flex-1 px-[30px] py-[30px]">
        <VirtuosoGrid
          ref={virtuosoRef}
          scrollerRef={(el) => {
            scrollerRef.current = el instanceof HTMLElement ? el : null;
          }}
          key={gridCols}
          className="h-full"
          style={{ height: "100%" }}
          totalCount={images.length}
          components={{ List: GridList, Footer: GridFooter }}
          context={gridContext}
          increaseViewportBy={{ top: 800, bottom: 1200 }}
          itemContent={(i) => {
            const img = images[i];
            return (
              <GridCell
                image={img}
                index={i}
                isSelected={selectedPaths.has(img.path)}
                groupSize={memberMap.get(img.path)?.length ?? 1}
                onClick={handleClick}
                onDoubleClick={handleDoubleClick}
                onDragStart={handleDragStart}
                onHoverEnter={handleHoverEnter}
                onHoverLeave={handleHoverLeave}
              />
            );
          }}
        />
      </div>
    </div>
  );
};

export default PhotoGrid;
