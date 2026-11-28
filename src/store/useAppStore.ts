import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { ImageInfo, ScanResult } from "../types";
import { applyFilters, type FilterState, emptyFilter } from "../utils/filters";
import { isUnderAnyFolder, isUnderFolder } from "../utils/folderTree";
import { collapseGroups, expandToMembers } from "../utils/grouping";

type FilmstripOrientation = "bottom" | "side";
type ActivePalette = "tag" | "filter" | null;

export interface ScanState {
  active: boolean;
  path: string | null;
  folders: number;
  images: number;
}

const emptyScan: ScanState = {
  active: false,
  path: null,
  folders: 0,
  images: 0,
};

export interface PersistedSettings {
  roots: string[];
  gridCols: number;
  sidebarCollapsed: boolean;
  filmstripVisible: boolean;
  filmstripOrientation: FilmstripOrientation;
  filmstripThumbSize: number;
  groupRawJpeg: boolean;
  statusBarVisible: boolean;
  activeFolderPaths: string[];
  exportSettings: ExportSettings;
}

export interface ExportSettings {
  resolutionPct: number;
  jpegQuality: number;
  borderPx: number;
  color: string;
}

export const MIN_BORDER_PX = 30;
export const MAX_BORDER_PX = 150;
export const BORDER_PX_STEP = 10;

export const clampBorderPx = (value: number): number => {
  const snapped = Math.round(value / BORDER_PX_STEP) * BORDER_PX_STEP;
  return Math.max(MIN_BORDER_PX, Math.min(MAX_BORDER_PX, snapped));
};

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  resolutionPct: 100,
  jpegQuality: 92,
  borderPx: 30,
  color: "#ffffff",
};

const EXPORT_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export const clampExportSettings = (
  raw: Partial<ExportSettings> | undefined,
): ExportSettings => {
  const base = { ...DEFAULT_EXPORT_SETTINGS, ...raw };
  return {
    resolutionPct: Math.max(25, Math.min(100, Math.round(base.resolutionPct))),
    jpegQuality: Math.max(1, Math.min(100, Math.round(base.jpegQuality))),
    borderPx: clampBorderPx(base.borderPx),
    color: EXPORT_COLOR_PATTERN.test(base.color)
      ? base.color.toLowerCase()
      : DEFAULT_EXPORT_SETTINGS.color,
  };
};

interface AppState {
  roots: string[];
  activeFolderPaths: Set<string>;
  folderSelectionAnchor: string | null;
  sidebarCollapsed: boolean;
  images: ImageInfo[];
  folders: string[];
  /*
   * Grid-level multi-selection. Separate from selectedIndex (which is the
   * viewer's cursor). Persisting path strings rather than indices means
   * selection survives filter changes without having to remap indices; the
   * price is O(paths) membership checks during rendering which we do with
   * a Set to keep it O(1).
   */
  selectedPaths: Set<string>;
  /*
   * Anchor for shift-range selection - the path from which a subsequent
   * Shift+click extends. Updated by plain clicks and Cmd+clicks so the
   * anchor is always "wherever you last clicked without a range modifier",
   * matching Finder/Explorer/Lightroom conventions.
   */
  selectionAnchor: string | null;
  /*
   * Viewer open state. When non-null, DetailView is mounted and this index
   * points into the currently-rendered filteredImages list. Kept separate
   * from selectedPaths so Escape can close the viewer without nuking bulk
   * selection, and so multi-selection doesn't ambiguously open N viewers.
   */
  selectedIndex: number | null;
  filmstripVisible: boolean;
  filmstripOrientation: FilmstripOrientation;
  gridCols: number;
  filmstripThumbSize: number;
  filter: FilterState;
  filterBarVisible: boolean;
  tagCatalog: string[];
  activePalette: ActivePalette;
  zoom: number;
  scan: ScanState;
  debugOverlayVisible: boolean;
  /*
   * When true, same-stem RAW + non-RAW pairs collapse to a single tile in
   * the grid (JPEG-faced) and every metadata write or delete fans out to
   * all on-disk members. Reads ignore RAW sidecars and trust the JPEG's
   * as the group's metadata - matches the "always-consistent" contract
   * the user signed up for by flipping this on.
   */
  groupRawJpeg: boolean;
  /*
   * Bottom status bar visibility. Persisted so a user who hides it stays
   * with it hidden across restarts. hoveredPath is NOT persisted - it's a
   * transient hover signal from the grid, and we don't want the status bar
   * to boot with stale EXIF from the last session.
   */
  statusBarVisible: boolean;
  hoveredPath: string | null;
  exportBordersTargets: string[] | null;
  exportSettings: ExportSettings;

  hydrateSettings: (settings: Partial<PersistedSettings>) => void;
  mergeRootResult: (root: string, result: ScanResult) => void;
  replaceRootResult: (root: string, result: ScanResult) => void;
  addRootPath: (path: string) => void;
  removeRoot: (path: string) => void;
  setActiveFolderPath: (path: string) => Promise<void>;
  clickFolder: (
    path: string,
    modifiers: { shift: boolean; meta: boolean; ctrl: boolean },
    orderedPaths: string[],
  ) => Promise<void>;
  toggleSidebar: () => void;
  startScan: (path: string) => void;
  updateScan: (folders: number, images: number, path: string) => void;
  endScan: () => void;
  setSelectedIndex: (index: number | null) => void;
  setSelection: (paths: string[], anchor: string | null) => void;
  toggleSelection: (path: string) => void;
  selectRange: (toPath: string, orderedPaths: string[]) => void;
  selectAll: (paths: string[]) => void;
  clearSelection: () => void;
  deleteSelection: (paths: string[]) => Promise<void>;
  bulkUpdateRating: (
    rating: number | undefined,
    paths: string[],
  ) => Promise<void>;
  bulkAddTag: (tag: string, paths: string[]) => Promise<void>;
  bulkRemoveTag: (tag: string, paths: string[]) => Promise<void>;
  toggleFilmstrip: () => void;
  toggleFilmstripOrientation: () => void;
  setGridCols: (cols: number) => void;
  stepGridCols: (delta: number) => void;
  setFilmstripThumbSize: (size: number) => void;
  setRatingFilter: (rating: FilterState["rating"]) => void;
  setTagFilter: (include: string[], exclude: string[]) => void;
  clearFilters: () => void;
  toggleFilterBar: () => void;
  toggleDebugOverlay: () => void;
  updateImageMetadata: (
    path: string,
    rating: number | undefined,
    tags: string[],
  ) => void;
  openPalette: (palette: "tag" | "filter") => void;
  closePalette: () => void;
  zoomBy: (factor: number) => void;
  setZoom: (zoom: number) => void;
  resetZoom: () => void;
  toggleGroupRawJpeg: () => void;
  toggleStatusBar: () => void;
  setHoveredPath: (path: string | null) => void;
  openExportBorders: (paths: string[]) => void;
  closeExportBorders: () => void;
  setExportSettings: (patch: Partial<ExportSettings>) => void;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 20;
export const clampZoom = (n: number) =>
  Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, n));

export const MIN_COLS = 1;
export const MAX_COLS = 6;
export const DEFAULT_COLS = 4;
export const clampGridCols = (n: number) =>
  Math.max(MIN_COLS, Math.min(MAX_COLS, Math.round(n)));

const mergeTagsIntoCatalog = (
  catalog: string[],
  newTags: string[],
): string[] => {
  const set = new Set(catalog);
  newTags.forEach((t) => set.add(t));
  return [...set].sort();
};

/*
 * Split a union image/folder list into "under this root" and "everything
 * else". Used when a root is removed or its fresh scan result comes in and
 * we need to swap out that root's slice without disturbing the others.
 */
const partitionByRoot = <T extends { path: string } | string>(
  items: T[],
  root: string,
): { under: T[]; rest: T[] } => {
  const under: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    const p = typeof item === "string" ? item : item.path;
    if (isUnderFolder(p, root)) {
      under.push(item);
    } else {
      rest.push(item);
    }
  }
  return { under, rest };
};

/*
 * A new root can't overlap an existing one either direction - treating two
 * overlapping roots as separate would let the same image show up twice in
 * the union and make sidebar navigation ambiguous (which root's tree owns
 * that subfolder?). Rejection keeps the aggregation clean.
 */
export const rootOverlaps = (existing: string[], candidate: string): boolean =>
  existing.some(
    (r) =>
      r === candidate ||
      isUnderFolder(r, candidate) ||
      isUnderFolder(candidate, r),
  );

/*
 * Snapshot of "what's currently visible in the grid". Bulk ops outside
 * PhotoGrid (TagPalette, context menu) don't have the already-filtered
 * images prop, so they go via this helper. Kept separate from the store
 * shape because filteredImages is logically derived - baking it in would
 * force every store update to recompute it even when nothing changed.
 */
export interface VisibleSnapshot {
  images: ImageInfo[];
  paths: string[];
}

export interface VisibleInput {
  images: ImageInfo[];
  filter: FilterState;
  activeFolderPaths: Set<string>;
  groupRawJpeg: boolean;
}

/*
 * Collapse BEFORE filtering so rating/tag predicates operate on the JPEG
 * "face" when grouping is on - otherwise a RAW with no rating would be
 * filtered out while its paired JPEG (which actually holds the rating)
 * never gets a chance to represent the group.
 */
export const selectVisibleImages = (input: VisibleInput): VisibleSnapshot => {
  const { images: collapsed } = collapseGroups(
    input.images,
    input.groupRawJpeg,
  );
  let images = applyFilters(collapsed, input.filter);
  if (input.activeFolderPaths.size > 0) {
    images = images.filter((img) =>
      isUnderAnyFolder(img.path, input.activeFolderPaths),
    );
  }
  return { images, paths: images.map((i) => i.path) };
};

/*
 * Intersect the current selection with what's visible. "Never silently
 * act on hidden photos" - if the user has 200 selected but the filter
 * currently shows 50 of those, a bulk rate hits those 50, not all 200.
 */
export const selectBulkTargets = (state: AppState): string[] => {
  const visible = selectVisibleImages(state).paths;
  if (state.selectedPaths.size === 0) return [];
  const sel = state.selectedPaths;
  return visible.filter((p) => sel.has(p));
};

/*
 * Paths whose metadata we wrote locally, with the time of the write. Lets a
 * background rescan that raced an unflushed sidecar write (the Rust queue
 * debounces 300ms) avoid clobbering the user's newer in-memory value.
 */
const recentEdits = new Map<string, number>();
const RECENT_EDIT_WINDOW_MS = 3000;
const markEdited = (paths: Iterable<string>) => {
  const now = Date.now();
  for (const p of paths) recentEdits.set(p, now);
};

const clearGridOnFolderChange = {
  selectedIndex: null as number | null,
  selectedPaths: new Set<string>(),
  selectionAnchor: null as string | null,
};

const useAppStore = create<AppState>((set, get) => ({
  roots: [],
  activeFolderPaths: new Set<string>(),
  folderSelectionAnchor: null,
  sidebarCollapsed: false,
  images: [],
  folders: [],
  selectedPaths: new Set<string>(),
  selectionAnchor: null,
  selectedIndex: null,
  filmstripVisible: true,
  filmstripOrientation: "bottom",
  gridCols: DEFAULT_COLS,
  filmstripThumbSize: 80,
  filter: emptyFilter,
  filterBarVisible: false,
  tagCatalog: [],
  activePalette: null,
  zoom: 1,
  scan: emptyScan,
  debugOverlayVisible: false,
  groupRawJpeg: false,
  statusBarVisible: true,
  hoveredPath: null,
  exportBordersTargets: null,
  exportSettings: DEFAULT_EXPORT_SETTINGS,

  startScan: (path) =>
    set({ scan: { active: true, path, folders: 0, images: 0 } }),

  updateScan: (folders, images, path) =>
    set({ scan: { active: true, path, folders, images } }),

  endScan: () => set({ scan: emptyScan }),

  hydrateSettings: (settings) => {
    set((s) => ({
      gridCols:
        settings.gridCols !== undefined
          ? clampGridCols(settings.gridCols)
          : s.gridCols,
      sidebarCollapsed: settings.sidebarCollapsed ?? s.sidebarCollapsed,
      filmstripVisible: settings.filmstripVisible ?? s.filmstripVisible,
      filmstripOrientation:
        settings.filmstripOrientation ?? s.filmstripOrientation,
      filmstripThumbSize:
        settings.filmstripThumbSize !== undefined
          ? Math.max(48, Math.min(160, settings.filmstripThumbSize))
          : s.filmstripThumbSize,
      groupRawJpeg: settings.groupRawJpeg ?? s.groupRawJpeg,
      statusBarVisible: settings.statusBarVisible ?? s.statusBarVisible,
      activeFolderPaths:
        settings.activeFolderPaths !== undefined
          ? new Set(settings.activeFolderPaths)
          : s.activeFolderPaths,
      exportSettings:
        settings.exportSettings !== undefined
          ? clampExportSettings(settings.exportSettings)
          : s.exportSettings,
    }));
  },

  /*
   * Bookkeeping for a root the caller has already decided to track. Used by
   * addRoot flows in App.tsx after load_library resolves - keeps the store
   * agnostic of IPC while still centralizing the "is this root new?" check.
   */
  addRootPath: (path) => {
    set((s) => (s.roots.includes(path) ? s : { roots: [...s.roots, path] }));
  },

  /*
   * First-time merge for a root: append its images/folders to the union and
   * fold its tags into the catalog. No dedup beyond the roots[] gate in
   * addRootPath - two separate roots shouldn't share paths (rootOverlaps
   * rejects on add), so the union is naturally disjoint.
   */
  mergeRootResult: (root, result) => {
    set((s) => {
      const incomingTags = result.images.flatMap((img) => img.tags ?? []);
      return {
        roots: s.roots.includes(root) ? s.roots : [...s.roots, root],
        images: [...s.images, ...result.images],
        folders: [...s.folders, ...result.folders],
        tagCatalog: mergeTagsIntoCatalog(s.tagCatalog, incomingTags),
      };
    });
  },

  /*
   * Background-rescan landing: swap the root's slice for fresh content.
   * Preserves existing ImageInfo entries by path so in-memory edits (recent
   * rating/tag changes not yet reflected in the sidecar) don't get clobbered
   * when they should - the rescan only claims a slot, the slot keeps its
   * latest state.
   */
  replaceRootResult: (root, result) => {
    set((s) => {
      const { rest: imagesRest } = partitionByRoot(s.images, root);
      const { rest: foldersRest } = partitionByRoot(s.folders, root);

      /*
       * The rescan is the source of truth (it just read the sidecars), and
       * the cached snapshot we booted from can be stale - ratings written
       * since the snapshot was saved only exist in the sidecars. Previously
       * we kept the existing in-memory entry here, which meant the stale
       * cached rating always beat the fresh one until the NEXT launch. We
       * only keep local state for paths edited in the last few seconds,
       * whose sidecar write may not have flushed before the rescan read it.
       */
      const now = Date.now();
      const existingByPath = new Map(s.images.map((img) => [img.path, img]));
      const nextUnderRoot = result.images.map((incoming) => {
        const editedAt = recentEdits.get(incoming.path);
        if (editedAt !== undefined && now - editedAt < RECENT_EDIT_WINDOW_MS) {
          return existingByPath.get(incoming.path) ?? incoming;
        }
        return incoming;
      });
      const freshTags = result.images.flatMap((img) => img.tags ?? []);

      return {
        images: [...imagesRest, ...nextUnderRoot],
        folders: [...foldersRest, ...result.folders],
        tagCatalog: mergeTagsIntoCatalog(s.tagCatalog, freshTags),
      };
    });
  },

  /*
   * Removing a root: forget its slice. If the user was focused on a
   * subfolder inside it, bounce activeFolderPath back to "show everything"
   * rather than leave them staring at a phantom selection. selectedIndex
   * resets for the same reason - its target may not exist anymore. We
   * always prune selectedPaths to exclude any path under the removed root
   * so bulk ops don't silently reach into a library we no longer manage.
   */
  removeRoot: (path) => {
    set((s) => {
      const { rest: imagesRest } = partitionByRoot(s.images, path);
      const { rest: foldersRest } = partitionByRoot(s.folders, path);
      const prunedFolders = new Set<string>();
      for (const p of s.activeFolderPaths) {
        if (!isUnderFolder(p, path)) prunedFolders.add(p);
      }
      const folderAnchorGone =
        s.folderSelectionAnchor !== null &&
        isUnderFolder(s.folderSelectionAnchor, path);
      const prunedSelection = new Set<string>();
      for (const p of s.selectedPaths) {
        if (!isUnderFolder(p, path)) prunedSelection.add(p);
      }
      const selectionAnchorGone =
        s.selectionAnchor !== null && isUnderFolder(s.selectionAnchor, path);
      const folderSelectionChanged =
        prunedFolders.size !== s.activeFolderPaths.size;
      return {
        roots: s.roots.filter((r) => r !== path),
        images: imagesRest,
        folders: foldersRest,
        activeFolderPaths: prunedFolders,
        folderSelectionAnchor: folderAnchorGone
          ? null
          : s.folderSelectionAnchor,
        selectedIndex: folderSelectionChanged ? null : s.selectedIndex,
        selectedPaths: prunedSelection,
        selectionAnchor: selectionAnchorGone ? null : s.selectionAnchor,
      };
    });
    invoke("forget_library", { root: path }).catch((err) =>
      console.error("forget_library failed:", err),
    );
  },

  /*
   * Intentionally async and awaited on the invoke: bumping the thumbnail
   * generation has to land on the Rust side BEFORE React commits the state
   * change and mounts new <img> elements. Otherwise the new tags fire swift-img
   * requests that birth at the current gen, then get retroactively cancelled
   * when the async bump finally lands, leaving the grid permanently empty.
   */
  setActiveFolderPath: async (path) => {
    await invoke("cancel_pending_thumbnails").catch(console.error);
    set((s) => {
      const onlySelected =
        s.activeFolderPaths.size === 1 && s.activeFolderPaths.has(path);
      return {
        activeFolderPaths: onlySelected ? new Set<string>() : new Set([path]),
        folderSelectionAnchor: onlySelected ? null : path,
        ...clearGridOnFolderChange,
      };
    });
  },

  clickFolder: async (path, modifiers, orderedPaths) => {
    await invoke("cancel_pending_thumbnails").catch(console.error);
    set((s) => {
      const { shift, meta, ctrl } = modifiers;
      const toggle = meta || ctrl;

      if (shift && s.folderSelectionAnchor !== null) {
        const anchorIdx = orderedPaths.indexOf(s.folderSelectionAnchor);
        const clickIdx = orderedPaths.indexOf(path);
        if (anchorIdx !== -1 && clickIdx !== -1) {
          const [from, to] =
            anchorIdx < clickIdx
              ? [anchorIdx, clickIdx]
              : [clickIdx, anchorIdx];
          return {
            activeFolderPaths: new Set(orderedPaths.slice(from, to + 1)),
            folderSelectionAnchor: path,
            ...clearGridOnFolderChange,
          };
        }
      }

      if (toggle) {
        const next = new Set(s.activeFolderPaths);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return {
          activeFolderPaths: next,
          folderSelectionAnchor: path,
          ...clearGridOnFolderChange,
        };
      }

      const onlySelected =
        s.activeFolderPaths.size === 1 && s.activeFolderPaths.has(path);
      return {
        activeFolderPaths: onlySelected ? new Set<string>() : new Set([path]),
        folderSelectionAnchor: onlySelected ? null : path,
        ...clearGridOnFolderChange,
      };
    });
  },

  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  setSelectedIndex: (index) =>
    set((s) => ({
      selectedIndex: index,
      zoom: index === null || s.selectedIndex === null ? 1 : s.zoom,
    })),

  /*
   * Replace the selection wholesale. Used by plain-click in the grid and
   * by the "right-click on non-selected item" Finder convention in the
   * context menu. Anchor tracks the last plain/Cmd click so shift-range
   * knows where a subsequent extension starts from.
   */
  setSelection: (paths, anchor) =>
    set({
      selectedPaths: new Set(paths),
      selectionAnchor: anchor,
    }),

  /*
   * Toggle a single path in/out of the selection. Treats the toggled path
   * as the new anchor regardless of whether it was added or removed -
   * matches how Finder treats Cmd+click for range-extension purposes
   * (the "most recent point of interaction" is always the anchor).
   */
  toggleSelection: (path) =>
    set((s) => {
      const next = new Set(s.selectedPaths);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return { selectedPaths: next, selectionAnchor: path };
    }),

  /*
   * Shift-range: select every path between the current anchor and toPath
   * in the provided ordered list (which is filteredImages.map(i => i.path)
   * - passed in because the store doesn't know about filtering). If there
   * is no anchor yet, fall back to single-select so the first Shift+click
   * in a session doesn't no-op.
   */
  selectRange: (toPath, orderedPaths) =>
    set((s) => {
      const anchor = s.selectionAnchor;
      if (anchor === null) {
        return {
          selectedPaths: new Set([toPath]),
          selectionAnchor: toPath,
        };
      }
      const fromIdx = orderedPaths.indexOf(anchor);
      const toIdx = orderedPaths.indexOf(toPath);
      if (fromIdx === -1 || toIdx === -1) {
        return {
          selectedPaths: new Set([toPath]),
          selectionAnchor: toPath,
        };
      }
      const [lo, hi] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
      const next = new Set<string>();
      for (let i = lo; i <= hi; i++) next.add(orderedPaths[i]);
      return { selectedPaths: next, selectionAnchor: toPath };
    }),

  selectAll: (paths) =>
    set({
      selectedPaths: new Set(paths),
      selectionAnchor: paths.length > 0 ? paths[paths.length - 1] : null,
    }),

  clearSelection: () =>
    set({ selectedPaths: new Set<string>(), selectionAnchor: null }),

  /*
   * Optimistic trash. Removes from the in-memory union + selection + anchor
   * immediately so the grid updates without waiting for IPC. On success
   * Rust returns the paths it FAILED to trash; we restore those back into
   * images but leave selection cleared (the user asked to delete them,
   * surfacing a failed-count notice is enough). No toast system exists
   * yet, so we log; tolerable for a power-user tool.
   */
  deleteSelection: async (paths) => {
    if (paths.length === 0) return;
    const s0 = get();
    const { memberMap } = collapseGroups(s0.images, s0.groupRawJpeg);
    const expanded = expandToMembers(paths, memberMap);
    const doomed = new Set(expanded);
    const snapshot = s0.images.filter((img) => doomed.has(img.path));
    set((s) => ({
      images: s.images.filter((img) => !doomed.has(img.path)),
      selectedPaths: new Set(
        [...s.selectedPaths].filter((p) => !doomed.has(p)),
      ),
      selectionAnchor:
        s.selectionAnchor !== null && doomed.has(s.selectionAnchor)
          ? null
          : s.selectionAnchor,
      selectedIndex: null,
    }));
    try {
      const failed = await invoke<string[]>("trash_images", {
        paths: expanded,
      });
      if (failed.length > 0) {
        console.error(
          `trash_images: ${failed.length}/${expanded.length} failed`,
          failed,
        );
        const failedSet = new Set(failed);
        const restored = snapshot.filter((img) => failedSet.has(img.path));
        set((s) => ({ images: [...s.images, ...restored] }));
      }
    } catch (err) {
      console.error("trash_images threw, restoring all:", err);
      set((s) => ({ images: [...s.images, ...snapshot] }));
    }
  },

  /*
   * Bulk rating/tag writes fan out one invoke per path because the backend
   * command is single-path. The write queue in src-tauri/src/queue.rs
   * coalesces these with a 300ms debounce so the disk sees one sidecar
   * write per photo even if the user smashes the 5 key. We fire all
   * invokes in parallel - no point awaiting sequentially when the queue
   * absorbs them.
   */
  bulkUpdateRating: async (rating, paths) => {
    if (paths.length === 0) return;
    const s0 = get();
    const { memberMap } = collapseGroups(s0.images, s0.groupRawJpeg);
    const expanded = expandToMembers(paths, memberMap);
    const pathSet = new Set(expanded);
    markEdited(expanded);
    const currentById = new Map(
      s0.images.map((img) => [img.path, img.tags ?? []] as const),
    );
    set((s) => ({
      images: s.images.map((img) =>
        pathSet.has(img.path) ? { ...img, rating } : img,
      ),
    }));
    await Promise.allSettled(
      expanded.map((p) =>
        invoke("update_image_metadata", {
          path: p,
          rating: rating ?? null,
          tags: currentById.get(p) ?? [],
        }),
      ),
    );
  },

  bulkAddTag: async (tag, paths) => {
    if (paths.length === 0 || !tag) return;
    const s0 = get();
    const { memberMap } = collapseGroups(s0.images, s0.groupRawJpeg);
    const expanded = expandToMembers(paths, memberMap);
    const pathSet = new Set(expanded);
    markEdited(expanded);
    const nextTagsByPath = new Map<string, string[]>();
    set((s) => ({
      images: s.images.map((img) => {
        if (!pathSet.has(img.path)) return img;
        const existing = img.tags ?? [];
        if (existing.includes(tag)) {
          nextTagsByPath.set(img.path, existing);
          return img;
        }
        const next = [...existing, tag];
        nextTagsByPath.set(img.path, next);
        return { ...img, tags: next };
      }),
      tagCatalog: mergeTagsIntoCatalog(s.tagCatalog, [tag]),
    }));
    await Promise.allSettled(
      expanded.map((p) => {
        const img = get().images.find((i) => i.path === p);
        if (!img) return Promise.resolve();
        return invoke("update_image_metadata", {
          path: p,
          rating: img.rating ?? null,
          tags: nextTagsByPath.get(p) ?? img.tags ?? [],
        });
      }),
    );
  },

  bulkRemoveTag: async (tag, paths) => {
    if (paths.length === 0 || !tag) return;
    const s0 = get();
    const { memberMap } = collapseGroups(s0.images, s0.groupRawJpeg);
    const expanded = expandToMembers(paths, memberMap);
    const pathSet = new Set(expanded);
    markEdited(expanded);
    const nextTagsByPath = new Map<string, string[]>();
    set((s) => ({
      images: s.images.map((img) => {
        if (!pathSet.has(img.path)) return img;
        const existing = img.tags ?? [];
        if (!existing.includes(tag)) {
          nextTagsByPath.set(img.path, existing);
          return img;
        }
        const next = existing.filter((t) => t !== tag);
        nextTagsByPath.set(img.path, next);
        return { ...img, tags: next };
      }),
    }));
    await Promise.allSettled(
      expanded.map((p) => {
        const img = get().images.find((i) => i.path === p);
        if (!img) return Promise.resolve();
        return invoke("update_image_metadata", {
          path: p,
          rating: img.rating ?? null,
          tags: nextTagsByPath.get(p) ?? img.tags ?? [],
        });
      }),
    );
  },

  toggleFilmstrip: () =>
    set((s) => ({ filmstripVisible: !s.filmstripVisible })),

  toggleFilmstripOrientation: () =>
    set((s) => ({
      filmstripOrientation:
        s.filmstripOrientation === "bottom" ? "side" : "bottom",
    })),

  setGridCols: (cols) => set({ gridCols: clampGridCols(cols) }),

  stepGridCols: (delta) =>
    set((s) => ({ gridCols: clampGridCols(s.gridCols + delta) })),

  setFilmstripThumbSize: (size) =>
    set({ filmstripThumbSize: Math.max(48, Math.min(160, size)) }),

  setRatingFilter: (rating) =>
    set((s) => ({ filter: { ...s.filter, rating } })),

  setTagFilter: (includeTags, excludeTags) =>
    set((s) => ({ filter: { ...s.filter, includeTags, excludeTags } })),

  clearFilters: () => set({ filter: emptyFilter }),

  toggleFilterBar: () =>
    set((s) => ({ filterBarVisible: !s.filterBarVisible })),

  toggleDebugOverlay: () =>
    set((s) => ({ debugOverlayVisible: !s.debugOverlayVisible })),

  updateImageMetadata: (path, rating, tags) => {
    const s0 = get();
    const { memberMap } = collapseGroups(s0.images, s0.groupRawJpeg);
    const expanded = expandToMembers([path], memberMap);
    const pathSet = new Set(expanded);
    markEdited(expanded);
    set((s) => ({
      images: s.images.map((img) =>
        pathSet.has(img.path) ? { ...img, rating, tags } : img,
      ),
      tagCatalog: mergeTagsIntoCatalog(s.tagCatalog, tags),
    }));

    for (const p of expanded) {
      invoke("update_image_metadata", {
        path: p,
        rating: rating ?? null,
        tags,
      }).catch(console.error);
    }
  },

  openPalette: (palette) => set({ activePalette: palette }),
  closePalette: () => set({ activePalette: null }),

  zoomBy: (factor) => set((s) => ({ zoom: clampZoom(s.zoom * factor) })),
  setZoom: (zoom) => set({ zoom: clampZoom(zoom) }),
  resetZoom: () => set({ zoom: 1 }),

  /*
   * Flipping the group-mode swaps the visible tile set. Any previously-
   * selected path that just went from "a tile you can see" to "hidden
   * inside a group" gets remapped to its group's face so the user's
   * selection survives the toggle - a raw file selected while grouping
   * was off becomes the paired JPEG once it's on. selectedIndex targets
   * the filteredImages array, which is about to be re-derived, so we
   * reset it to null rather than risk landing on a stale slot.
   */
  toggleGroupRawJpeg: () =>
    set((s) => {
      const next = !s.groupRawJpeg;
      const { images: collapsed, memberMap } = collapseGroups(s.images, next);
      const visibleSet = new Set(collapsed.map((i) => i.path));
      const nextSel = new Set<string>();
      for (const p of s.selectedPaths) {
        if (visibleSet.has(p)) {
          nextSel.add(p);
          continue;
        }
        const members = memberMap.get(p);
        const face = members?.find((m) => visibleSet.has(m));
        if (face) nextSel.add(face);
      }
      const anchor =
        s.selectionAnchor !== null && visibleSet.has(s.selectionAnchor)
          ? s.selectionAnchor
          : null;
      return {
        groupRawJpeg: next,
        selectedPaths: nextSel,
        selectionAnchor: anchor,
        selectedIndex: null,
      };
    }),

  toggleStatusBar: () =>
    set((s) => ({ statusBarVisible: !s.statusBarVisible })),

  setHoveredPath: (path) => set({ hoveredPath: path }),

  openExportBorders: (paths) => set({ exportBordersTargets: paths }),
  closeExportBorders: () => set({ exportBordersTargets: null }),
  setExportSettings: (patch) =>
    set((s) => ({
      exportSettings: clampExportSettings({ ...s.exportSettings, ...patch }),
    })),
}));

export default useAppStore;
