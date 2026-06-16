import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import useAppStore from "../store/useAppStore";
import type { ImageInfo } from "../types";

interface ScanProgress {
  folders: number;
  images: number;
  path: string;
}

interface ScanRefreshed {
  root: string;
  folders: string[];
  images: ImageInfo[];
}

/*
 * Bridges Tauri scan-* events into the store. Kept as a side-effect hook so
 * the modal can render purely off store state and we don't have to thread
 * progress through component props.
 *
 * scan-refreshed is special: it fires from background rescans triggered by
 * load_library cache hits. It replaces just one root's slice of the union
 * rather than popping a modal or restarting the whole scan flow - the user
 * shouldn't even notice unless the library actually changed on disk.
 */
export const useScanEvents = () => {
  useEffect(() => {
    const unlisteners: UnlistenFn[] = [];

    const subscribe = async () => {
      unlisteners.push(
        await listen<ScanProgress>("scan-started", (event) => {
          useAppStore.getState().startScan(event.payload.path);
        }),
      );
      unlisteners.push(
        await listen<ScanProgress>("scan-progress", (event) => {
          const { folders, images, path } = event.payload;
          useAppStore.getState().updateScan(folders, images, path);
        }),
      );
      unlisteners.push(
        await listen("scan-complete", () => {
          useAppStore.getState().endScan();
        }),
      );
      unlisteners.push(
        await listen<ScanRefreshed>("scan-refreshed", (event) => {
          const { root, folders, images } = event.payload;
          useAppStore.getState().replaceRootResult(root, { folders, images });
        }),
      );
    };

    subscribe().catch((err) => console.error("scan listeners failed:", err));

    return () => {
      unlisteners.forEach((fn) => fn());
    };
  }, []);
};
