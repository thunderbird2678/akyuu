import { invoke } from "@tauri-apps/api/core";
import { startDrag } from "@crabnebula/tauri-plugin-drag";

/*
 * External drag for dropping photos into other apps (Twitter, Discord,
 * Messages, Finder, etc).
 *
 * CRITICAL TIMING CONSTRAINT: tauri-plugin-drag starts a native
 * NSDragSession from the Rust side when `startDrag` is invoked. On macOS
 * that session has to kick off while the browser's `dragstart` event is
 * still the current OS event - any microtask yield (i.e. any `await`)
 * between `dragstart` firing and `startDrag` dispatching pushes us past
 * that window and the target app sees only the HTML drag payload, which
 * Twitter/Discord do not accept as a file. This is exactly why the old
 * implementation (which awaited `get_thumb_path` before calling
 * `startDrag`) looked correct but silently did nothing in external apps.
 *
 * Fix: keep `startExternalDrag` strictly synchronous. It reads the icon
 * path from an in-memory cache and fires the IPC without awaiting. The
 * cache is populated out-of-band via `primeThumbPath` from hover / mount
 * / selection-change handlers so the relevant path is ready by the time
 * the user starts dragging. If the cache misses we pass the original
 * image path as the icon - macOS will render a preview from the JPEG
 * directly, slower than a cached thumb but still correct.
 */

const thumbPathCache = new Map<string, string>();
const thumbPathInflight = new Map<string, Promise<string>>();

/*
 * Kick off a thumb-path resolution for `path` and cache the result. Safe
 * to call repeatedly; duplicate calls while one is inflight are deduped,
 * and subsequent calls after resolution are a Map.has check.
 */
export const primeThumbPath = (path: string): void => {
  if (thumbPathCache.has(path) || thumbPathInflight.has(path)) return;
  const promise = invoke<string>("get_thumb_path", { path })
    .then((thumbPath) => {
      thumbPathCache.set(path, thumbPath);
      thumbPathInflight.delete(path);
      return thumbPath;
    })
    .catch((err) => {
      thumbPathInflight.delete(path);
      console.warn(
        "primeThumbPath: get_thumb_path failed, will fall back to original path",
        path,
        err,
      );
      return path;
    });
  thumbPathInflight.set(path, promise);
};

/*
 * Synchronous drag launcher. Must be called directly from an onDragStart
 * handler without any awaits between event and call. The `startDrag`
 * promise is intentionally not awaited - the IPC dispatch happens
 * synchronously inside invoke(), which is what the native drag session
 * needs; the returned promise only settles when the drag ends, which we
 * don't care about here.
 */
export const startExternalDrag = (paths: string[]): void => {
  if (paths.length === 0) return;
  const iconSource = paths[0];
  const iconPath = thumbPathCache.get(iconSource) ?? iconSource;

  startDrag({ item: paths, icon: iconPath, mode: "copy" }).catch((err) => {
    console.error("startDrag failed:", err);
  });

  if (!thumbPathCache.has(iconSource)) primeThumbPath(iconSource);
};
