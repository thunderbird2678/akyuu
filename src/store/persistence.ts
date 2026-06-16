import { load, type Store } from "@tauri-apps/plugin-store";
import useAppStore, {
  clampExportSettings,
  clampGridCols,
  type ExportSettings,
  type PersistedSettings,
} from "./useAppStore";
import { isUnderFolder } from "../utils/folderTree";

const SETTINGS_FILE = "settings.json";
const DEBOUNCE_MS = 250;

let storePromise: Promise<Store> | null = null;

/*
 * Only one Store instance ever - plugin-store opens a new handle per load()
 * call and we don't want to leak handles across hydrate/subscribe/write
 * paths. Promise memoization is fine because plugin-store's load() resolves
 * with the cached handle on repeat calls anyway.
 */
const getStore = (): Promise<Store> => {
  if (!storePromise) {
    /*
     * autoSave: false because we drive writes ourselves via the debounced
     * flush in subscribePersisted. Leaving plugin-store's 100ms autoSave on
     * would double-write on every set() call - harmless but wasteful disk
     * I/O during a zoom pinch that fires N set()s in quick succession.
     */
    storePromise = load(SETTINGS_FILE, { defaults: {}, autoSave: false });
  }
  return storePromise;
};

const readKey = async <T>(store: Store, key: keyof PersistedSettings) => {
  return (await store.get<T>(key)) ?? undefined;
};

const activeFoldersAllowed = (
  paths: string[] | null | undefined,
  roots: string[],
): string[] => {
  if (!paths?.length || roots.length === 0) return [];
  return paths.filter((p) => roots.some((r) => p === r || isUnderFolder(p, r)));
};

/*
 * Pulls the whole settings blob off disk and seeds the Zustand store. Runs
 * once at app boot, before first paint, so the UI renders with the user's
 * last gridCols/sidebar/filmstrip state instead of flashing the defaults.
 * Returns the raw roots list so the caller can kick off library loads.
 *
 * Swallows errors: a corrupt or missing settings file is treated as "use
 * defaults" rather than a fatal startup failure. Plugin-store will happily
 * overwrite the bad file on the next write.
 */
export const hydrateSettings = async (): Promise<string[]> => {
  try {
    const store = await getStore();
    const [
      roots,
      gridCols,
      sidebarCollapsed,
      filmstripVisible,
      filmstripOrientation,
      filmstripThumbSize,
      groupRawJpeg,
      statusBarVisible,
      activeFolderPathsRaw,
      activeFolderPathLegacy,
      exportSettingsRaw,
    ] = await Promise.all([
      readKey<string[]>(store, "roots"),
      readKey<number>(store, "gridCols"),
      readKey<boolean>(store, "sidebarCollapsed"),
      readKey<boolean>(store, "filmstripVisible"),
      readKey<PersistedSettings["filmstripOrientation"]>(
        store,
        "filmstripOrientation",
      ),
      readKey<number>(store, "filmstripThumbSize"),
      readKey<boolean>(store, "groupRawJpeg"),
      readKey<boolean>(store, "statusBarVisible"),
      readKey<string[]>(store, "activeFolderPaths"),
      store.get<string | null>("activeFolderPath"),
      readKey<Partial<ExportSettings>>(store, "exportSettings"),
    ]);

    const rootsList = Array.isArray(roots)
      ? roots.filter((r) => typeof r === "string")
      : [];

    const restoredFolders =
      activeFolderPathsRaw !== undefined
        ? activeFoldersAllowed(activeFolderPathsRaw, rootsList)
        : activeFolderPathLegacy
          ? activeFoldersAllowed([activeFolderPathLegacy], rootsList)
          : [];

    useAppStore.getState().hydrateSettings({
      gridCols: gridCols !== undefined ? clampGridCols(gridCols) : undefined,
      sidebarCollapsed,
      filmstripVisible,
      filmstripOrientation,
      filmstripThumbSize,
      groupRawJpeg,
      statusBarVisible,
      activeFolderPaths: restoredFolders,
      exportSettings: clampExportSettings(exportSettingsRaw),
    });

    return rootsList;
  } catch (err) {
    console.error("hydrateSettings failed, using defaults:", err);
    return [];
  }
};

interface PersistedSlice {
  roots: string[];
  gridCols: number;
  sidebarCollapsed: boolean;
  filmstripVisible: boolean;
  filmstripOrientation: PersistedSettings["filmstripOrientation"];
  filmstripThumbSize: number;
  groupRawJpeg: boolean;
  statusBarVisible: boolean;
  activeFolderPaths: string[];
  exportSettings: ExportSettings;
}

const pickPersisted = (
  s: ReturnType<typeof useAppStore.getState>,
): PersistedSlice => ({
  roots: s.roots,
  gridCols: s.gridCols,
  sidebarCollapsed: s.sidebarCollapsed,
  filmstripVisible: s.filmstripVisible,
  filmstripOrientation: s.filmstripOrientation,
  filmstripThumbSize: s.filmstripThumbSize,
  groupRawJpeg: s.groupRawJpeg,
  statusBarVisible: s.statusBarVisible,
  activeFolderPaths: [...s.activeFolderPaths].sort(),
  exportSettings: s.exportSettings,
});

const exportSettingsEqual = (a: ExportSettings, b: ExportSettings) =>
  a.resolutionPct === b.resolutionPct &&
  a.jpegQuality === b.jpegQuality &&
  a.borderPx === b.borderPx &&
  a.color === b.color;

const sliceEquals = (a: PersistedSlice, b: PersistedSlice) =>
  a.gridCols === b.gridCols &&
  a.sidebarCollapsed === b.sidebarCollapsed &&
  a.filmstripVisible === b.filmstripVisible &&
  a.filmstripOrientation === b.filmstripOrientation &&
  a.filmstripThumbSize === b.filmstripThumbSize &&
  a.groupRawJpeg === b.groupRawJpeg &&
  a.statusBarVisible === b.statusBarVisible &&
  exportSettingsEqual(a.exportSettings, b.exportSettings) &&
  a.activeFolderPaths.length === b.activeFolderPaths.length &&
  a.activeFolderPaths.every((p, i) => p === b.activeFolderPaths[i]) &&
  a.roots.length === b.roots.length &&
  a.roots.every((r, i) => r === b.roots[i]);

/*
 * Subscribes to the Zustand store and mirrors the persisted slice to disk.
 * Debounced at 250ms so a trackpad pinch that flicks gridCols through every
 * value doesn't hit disk per step - only the last settled value lands.
 *
 * Returns an unsubscriber for symmetry; the typical use is "wire this once
 * at boot and forget about it".
 */
export const subscribePersisted = (): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSaved = pickPersisted(useAppStore.getState());

  const flush = async () => {
    timer = null;
    const current = pickPersisted(useAppStore.getState());
    if (sliceEquals(current, lastSaved)) return;
    lastSaved = current;
    try {
      const store = await getStore();
      await Promise.all([
        store.set("roots", current.roots),
        store.set("gridCols", current.gridCols),
        store.set("sidebarCollapsed", current.sidebarCollapsed),
        store.set("filmstripVisible", current.filmstripVisible),
        store.set("filmstripOrientation", current.filmstripOrientation),
        store.set("filmstripThumbSize", current.filmstripThumbSize),
        store.set("groupRawJpeg", current.groupRawJpeg),
        store.set("statusBarVisible", current.statusBarVisible),
        store.set("activeFolderPaths", current.activeFolderPaths),
        store.set("exportSettings", current.exportSettings),
      ]);
      await store.save();
    } catch (err) {
      console.error("persistence flush failed:", err);
    }
  };

  const unsub = useAppStore.subscribe((state, prev) => {
    const next = pickPersisted(state);
    const previous = pickPersisted(prev);
    if (sliceEquals(next, previous)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
  });

  return () => {
    if (timer) clearTimeout(timer);
    unsub();
  };
};
