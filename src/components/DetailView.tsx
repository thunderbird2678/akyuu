import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  Minus,
  Plus,
  PanelBottomClose,
  PanelBottomOpen,
  LayoutGrid,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import useAppStore, { clampZoom, selectDialogOpen } from "../store/useAppStore";
import { toSwiftImgUrl } from "../utils/url";
import { primeThumbPath } from "../utils/drag";
import FilmStrip from "./DetailView/FilmStrip";
import ThumbnailContextMenu from "./ThumbnailContextMenu";
import type { ImageInfo } from "../types";

interface Props {
  images: ImageInfo[];
}

const RATINGS = [1, 2, 3, 4, 5];
const ZOOM_STEP = 1.25;
const WHEEL_ZOOM_SENSITIVITY = 0.01;
const CLICK_ZOOM_TARGET = 2.5;
const CLICK_ZOOM_DURATION = 280;
const PAN_THRESHOLD = 5;

interface Size {
  w: number;
  h: number;
}

interface PanState {
  normX: number;
  normY: number;
  aspect: number;
}

const naturalSizeCache = new Map<string, Size>();

const cacheNaturalSize = (path: string, w: number, h: number) => {
  if (w > 0 && h > 0) {
    naturalSizeCache.set(path, { w, h });
  }
};

const DetailView = ({ images }: Props) => {
  /*
   * Per-slice selectors, NOT a useAppStore() destructure. The destructure
   * form subscribes to the whole store so every unrelated set() (scan
   * ticks, tag catalog merges, grid selection changes) rerenders this
   * component - which in turn cascades through the filmstrip and can
   * appear as "arrow nav is sluggish" even when nothing DetailView cares
   * about actually changed.
   */
  const selectedIndex = useAppStore((s) => s.selectedIndex);
  const filmstripVisible = useAppStore((s) => s.filmstripVisible);
  const filmstripOrientation = useAppStore((s) => s.filmstripOrientation);
  const filmstripThumbSize = useAppStore((s) => s.filmstripThumbSize);
  const zoom = useAppStore((s) => s.zoom);
  const setSelectedIndex = useAppStore((s) => s.setSelectedIndex);
  const setSelection = useAppStore((s) => s.setSelection);
  const toggleFilmstrip = useAppStore((s) => s.toggleFilmstrip);
  const toggleFilmstripOrientation = useAppStore(
    (s) => s.toggleFilmstripOrientation,
  );
  const setFilmstripThumbSize = useAppStore((s) => s.setFilmstripThumbSize);
  const updateImageMetadata = useAppStore((s) => s.updateImageMetadata);
  const setZoom = useAppStore((s) => s.setZoom);
  const zoomBy = useAppStore((s) => s.zoomBy);
  const resetZoom = useAppStore((s) => s.resetZoom);

  /*
   * Arrow keys and filmstrip clicks just move the viewer index. They do
   * NOT touch selectedPaths - every setSelection call creates a new Set
   * which fan-outs rerenders to every Thumbnail/ContextMenu subscribed to
   * the selection slice (the grid stays mounted behind the viewer). At 30
   * arrow presses that's thousands of wasted rerenders. Instead we sync
   * selection exactly once when the viewer closes, so the grid ends up
   * highlighting the last-viewed photo without any per-nav overhead.
   */
  const navigateTo = useCallback(
    (index: number) => {
      setSelectedIndex(index);
    },
    [setSelectedIndex],
  );

  const closeViewer = useCallback(() => {
    const currentIndex = useAppStore.getState().selectedIndex;
    if (currentIndex !== null) {
      const path = images[currentIndex]?.path;
      if (path) setSelection([path], path);
    }
    setSelectedIndex(null);
  }, [images, setSelectedIndex, setSelection]);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [containerSize, setContainerSize] = useState<Size>({ w: 0, h: 0 });
  const [imgNatural, setImgNatural] = useState<Size | null>(null);
  const pendingScrollRef = useRef<(() => void) | null>(null);
  const pointerPanRef = useRef(false);
  const panPendingRef = useRef<{
    x: number;
    y: number;
    pointerId: number;
  } | null>(null);
  const pointerPanLastRef = useRef({ x: 0, y: 0 });
  const zoomAnimRef = useRef<number | null>(null);
  const panStateRef = useRef<PanState>({ normX: 0.5, normY: 0.5, aspect: 1 });
  const prevPanIndexRef = useRef<number | null>(null);
  const pendingPanRestoreRef = useRef(false);
  const imgNaturalRef = useRef<Size | null>(null);
  imgNaturalRef.current = imgNatural;
  const [pointerPanning, setPointerPanning] = useState(false);

  const cancelZoomAnim = useCallback(() => {
    if (zoomAnimRef.current !== null) {
      cancelAnimationFrame(zoomAnimRef.current);
      zoomAnimRef.current = null;
    }
  }, []);

  const animateZoomAtPoint = useCallback(
    (clientX: number, clientY: number, targetZoom: number) => {
      cancelZoomAnim();
      const container = scrollContainerRef.current;
      if (!container) return;

      const startZoom = useAppStore.getState().zoom;
      const endZoom = clampZoom(targetZoom);
      if (startZoom === endZoom) return;

      const rect = container.getBoundingClientRect();
      const cursorX = clientX - rect.left;
      const cursorY = clientY - rect.top;
      const startTime = performance.now();
      let prevZ = startZoom;

      const tick = (now: number) => {
        const t = Math.min(1, (now - startTime) / CLICK_ZOOM_DURATION);
        const eased = 1 - (1 - t) ** 3;
        const nextZ = clampZoom(startZoom + (endZoom - startZoom) * eased);

        if (nextZ !== prevZ) {
          const contentX = container.scrollLeft + cursorX;
          const contentY = container.scrollTop + cursorY;
          const ratio = nextZ / prevZ;

          pendingScrollRef.current = () => {
            container.scrollLeft = contentX * ratio - cursorX;
            container.scrollTop = contentY * ratio - cursorY;
          };
          setZoom(nextZ);
          prevZ = nextZ;
        }

        if (t < 1) {
          zoomAnimRef.current = requestAnimationFrame(tick);
        } else {
          zoomAnimRef.current = null;
        }
      };

      zoomAnimRef.current = requestAnimationFrame(tick);
    },
    [cancelZoomAnim, setZoom],
  );

  const imagePath =
    selectedIndex !== null ? (images[selectedIndex]?.path ?? null) : null;

  useEffect(() => {
    if (selectedIndex === null) return;

    const handler = (e: KeyboardEvent) => {
      const state = useAppStore.getState();
      if (state.activePalette !== null || selectDialogOpen(state)) return;

      const currentIndex = state.selectedIndex;
      if (currentIndex === null) return;

      if (e.metaKey || e.ctrlKey) {
        switch (e.key) {
          case "=":
          case "+":
            e.preventDefault();
            state.zoomBy(ZOOM_STEP);
            return;
          case "-":
            e.preventDefault();
            state.zoomBy(1 / ZOOM_STEP);
            return;
          case "0":
            e.preventDefault();
            state.resetZoom();
            return;
        }
        return;
      }

      const image = images[currentIndex];
      if (!image) return;
      const tags = image.tags ?? [];

      const goTo = (next: number) => {
        const clamped = Math.max(0, Math.min(images.length - 1, next));
        state.setSelectedIndex(clamped);
      };

      switch (e.key) {
        case "ArrowLeft":
        case "ArrowUp":
          e.preventDefault();
          goTo(currentIndex - 1);
          break;
        case "ArrowRight":
        case "ArrowDown":
          e.preventDefault();
          goTo(currentIndex + 1);
          break;
        case "Escape":
          e.preventDefault();
          closeViewer();
          break;
        case "1":
        case "2":
        case "3":
        case "4":
        case "5":
          // Deleted photos are read-only.
          if (image.deleted) break;
          state.updateImageMetadata(image.path, Number(e.key), tags);
          break;
        case "0":
          if (image.deleted) break;
          state.updateImageMetadata(image.path, undefined, tags);
          break;
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [images, selectedIndex, closeViewer]);

  /*
   * ResizeObserver subscribes to an external DOM signal and translates it to
   * state. This is one of the legitimate uses of useEffect + setState: we're
   * not syncing derived state, we're consuming a browser API that has no
   * other integration path with React.
   *
   * Empty dep array: the scroll container is a stable DOM node that
   * outlives individual photo navigations. Re-observing on every
   * selectedIndex change (the previous dep) tore down and rebuilt the RO
   * per arrow press for no reason, and also re-fired setContainerSize
   * with the same dimensions, triggering extra renders during nav.
   */
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        setContainerSize({ w: width, h: height });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /*
   * After a zoom change, scroll position needs to be adjusted so the point
   * under the cursor stays put. useLayoutEffect runs after DOM is updated
   * with the new image dimensions but before paint — the user never sees a
   * flash of mis-positioned scroll.
   */
  useLayoutEffect(() => {
    pendingScrollRef.current?.();
    pendingScrollRef.current = null;
  }, [zoom]);

  const fitScale = useMemo(() => {
    if (!imgNatural || !containerSize.w || !containerSize.h) return 1;
    return Math.min(
      containerSize.w / imgNatural.w,
      containerSize.h / imgNatural.h,
      1,
    );
  }, [imgNatural, containerSize]);

  /*
   * Warm the browser's memory cache for adjacent photos so sequential
   * left/right navigation is instant. Full-res is served via a raw file
   * read on the backend (no decode/resize/encode), so preloading is cheap
   * from Rust's perspective — the cost is browser decode, which happens
   * off the main thread anyway.
   *
   * ±2 radius (not ±1): fast arrow-key nav outruns a ±1 preloader because
   * by the time the +1 preload finishes, the user is already on +1 and
   * needs +2. Widening to ±2 keeps the pipeline one photo ahead of even
   * aggressive key-mashing, and the browser naturally caps concurrent
   * requests so we don't DoS ourselves.
   */
  useEffect(() => {
    if (selectedIndex === null) return;
    const radius = 2;
    const neighbors: number[] = [];
    for (let d = 1; d <= radius; d++) {
      neighbors.push(selectedIndex - d, selectedIndex + d);
    }
    for (const idx of neighbors) {
      if (idx < 0 || idx >= images.length) continue;
      const path = images[idx].path;
      const preload = new Image();
      preload.onload = () => {
        cacheNaturalSize(path, preload.naturalWidth, preload.naturalHeight);
      };
      preload.src = toSwiftImgUrl(path, images[idx].rev);
    }
    /*
     * Also prime the drag-icon cache for the current photo so the external
     * drag fires synchronously if the user drags it. No hover event happens
     * in the detail viewport, so without this the first drag of a photo
     * always misses the cache.
     */
    if (selectedIndex >= 0 && selectedIndex < images.length) {
      primeThumbPath(images[selectedIndex].path);
    }
  }, [selectedIndex, images]);

  useEffect(() => {
    if (selectedIndex === null) {
      prevPanIndexRef.current = null;
      pendingPanRestoreRef.current = false;
      return;
    }
    pointerPanRef.current = false;
    panPendingRef.current = null;
    setPointerPanning(false);
    cancelZoomAnim();
  }, [selectedIndex, cancelZoomAnim]);

  /*
   * Capture normalized pan when leaving a photo (selectedIndex changes only —
   * not when imgNatural loads on the same index). Restore is deferred until
   * the new photo's layout is ready; imgNatural/fitScale updates must not be
   * mistaken for "open fresh → center" or we'd wipe pan after every nav.
   */
  useLayoutEffect(() => {
    if (selectedIndex === null) return;

    return () => {
      const el = scrollContainerRef.current;
      const natural = imgNaturalRef.current;
      if (!el || !natural || useAppStore.getState().zoom <= 1) return;

      const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
      const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
      panStateRef.current = {
        normX: maxX > 0 ? el.scrollLeft / maxX : 0.5,
        normY: maxY > 0 ? el.scrollTop / maxY : 0.5,
        aspect: natural.w / natural.h,
      };
      pendingPanRestoreRef.current = true;
    };
  }, [selectedIndex]);

  useEffect(() => () => cancelZoomAnim(), [cancelZoomAnim]);

  useLayoutEffect(() => {
    if (!imagePath) return;
    const cached = naturalSizeCache.get(imagePath);
    if (cached) {
      setImgNatural(cached);
      return;
    }
    const el = imgRef.current;
    if (el?.complete && el.naturalWidth > 0) {
      const size = { w: el.naturalWidth, h: el.naturalHeight };
      cacheNaturalSize(imagePath, size.w, size.h);
      setImgNatural(size);
    }
  }, [imagePath]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !imgNatural || selectedIndex === null) return;

    const syncPan = () => {
      if (useAppStore.getState().zoom <= 1) return;
      const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
      const maxY = Math.max(0, el.scrollHeight - el.clientHeight);
      panStateRef.current = {
        normX: maxX > 0 ? el.scrollLeft / maxX : 0.5,
        normY: maxY > 0 ? el.scrollTop / maxY : 0.5,
        aspect: imgNatural.w / imgNatural.h,
      };
    };

    el.addEventListener("scroll", syncPan, { passive: true });
    return () => el.removeEventListener("scroll", syncPan);
  }, [selectedIndex, imgNatural]);

  useLayoutEffect(() => {
    if (selectedIndex === null || !imgNatural) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    const path = images[selectedIndex]?.path;
    const cached = path ? naturalSizeCache.get(path) : undefined;
    const imgEl = imgRef.current;
    const dimsReady = path
      ? cached
        ? imgNatural.w === cached.w && imgNatural.h === cached.h
        : Boolean(
            imgEl?.complete &&
            imgEl.src === toSwiftImgUrl(path, images[selectedIndex]?.rev) &&
            imgEl.naturalWidth > 0,
          )
      : false;

    const maxX = Math.max(0, el.scrollWidth - el.clientWidth);
    const maxY = Math.max(0, el.scrollHeight - el.clientHeight);

    if (zoom > 1 && pendingPanRestoreRef.current) {
      if (!dimsReady) return;
      const { normX, normY } = panStateRef.current;
      el.scrollLeft = normX * maxX;
      el.scrollTop = normY * maxY;
      pendingPanRestoreRef.current = false;
    } else if (zoom <= 1) {
      el.scrollLeft = maxX / 2;
      el.scrollTop = maxY / 2;
    }

    prevPanIndexRef.current = selectedIndex;
  }, [selectedIndex, imgNatural, zoom, fitScale, containerSize, images]);

  if (selectedIndex === null) return null;

  /*
   * Belt-and-suspenders bounds check. App.tsx already gates mounting on a
   * derived selectedImage, but HMR and dev-time prop racing can briefly put
   * us here with a stale index. Bailing silently is safer than crashing on
   * image.path.
   */
  const image = images[selectedIndex];
  if (!image) return null;
  const isBottom = filmstripOrientation === "bottom";

  const displaySize = imgNatural
    ? { w: imgNatural.w * fitScale * zoom, h: imgNatural.h * fitScale * zoom }
    : null;

  const readOnly = image.deleted !== undefined;
  const setRating = (rating: number | undefined) => {
    if (readOnly) return;
    updateImageMetadata(image.path, rating, image.tags ?? []);
  };

  const zoomAtPoint = (clientX: number, clientY: number, nextZoom: number) => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const prev = useAppStore.getState().zoom;
    const next = clampZoom(nextZoom);
    if (next === prev) return;

    const rect = container.getBoundingClientRect();
    const cursorX = clientX - rect.left;
    const cursorY = clientY - rect.top;
    const contentX = container.scrollLeft + cursorX;
    const contentY = container.scrollTop + cursorY;
    const ratio = next / prev;

    pendingScrollRef.current = () => {
      container.scrollLeft = contentX * ratio - cursorX;
      container.scrollTop = contentY * ratio - cursorY;
    };

    setZoom(next);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    cancelZoomAnim();

    const prev = useAppStore.getState().zoom;
    const factor = Math.exp(-e.deltaY * WHEEL_ZOOM_SENSITIVITY);
    const next = clampZoom(prev * factor);
    if (next === prev) return;

    zoomAtPoint(e.clientX, e.clientY, next);
  };

  const handleImageClick = (e: React.MouseEvent<HTMLImageElement>) => {
    e.stopPropagation();
    panPendingRef.current = null;

    if (zoom > 1) {
      const container = scrollContainerRef.current;
      if (!container) {
        resetZoom();
        return;
      }
      const rect = container.getBoundingClientRect();
      animateZoomAtPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
        1,
      );
      return;
    }

    animateZoomAtPoint(e.clientX, e.clientY, CLICK_ZOOM_TARGET);
  };

  const handlePointerDownPan = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || zoom <= 1) return;
    panPendingRef.current = {
      x: e.clientX,
      y: e.clientY,
      pointerId: e.pointerId,
    };
  };

  const handlePointerMovePan = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (!el) return;

    if (pointerPanRef.current) {
      const dx = e.clientX - pointerPanLastRef.current.x;
      const dy = e.clientY - pointerPanLastRef.current.y;
      pointerPanLastRef.current = { x: e.clientX, y: e.clientY };
      el.scrollLeft -= dx;
      el.scrollTop -= dy;
      return;
    }

    const pending = panPendingRef.current;
    if (!pending || pending.pointerId !== e.pointerId) return;

    const dx = e.clientX - pending.x;
    const dy = e.clientY - pending.y;
    if (Math.hypot(dx, dy) < PAN_THRESHOLD) return;

    e.preventDefault();
    pointerPanRef.current = true;
    pointerPanLastRef.current = { x: e.clientX, y: e.clientY };
    setPointerPanning(true);
    el.setPointerCapture(e.pointerId);
  };

  const endPointerPan = (e: React.PointerEvent<HTMLDivElement>) => {
    panPendingRef.current = null;
    if (!pointerPanRef.current) return;
    pointerPanRef.current = false;
    setPointerPanning(false);
    const el = scrollContainerRef.current;
    if (el) {
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* capture already released */
      }
    }
  };

  return (
    <div className="flex flex-col h-full w-full bg-background text-foreground overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-border shrink-0">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={closeViewer}
            className="h-7 px-2 text-xs"
            title="Back to grid (Esc)"
          >
            <ArrowLeft className="h-3 w-3" />
            Grid
          </Button>
          <span className="text-muted-foreground text-xs truncate max-w-xs">
            {image.path.split("/").pop()}
          </span>
          {readOnly && (
            <span className="rounded bg-destructive/20 px-1.5 py-0.5 text-[10px] text-foreground">
              Deleted
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {zoom !== 1 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={resetZoom}
              className="h-7 px-2 text-xs tabular-nums"
              title="Reset zoom (Cmd+0)"
            >
              {Math.round(zoom * 100)}%
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => zoomBy(1 / ZOOM_STEP)}
            title="Zoom out (Cmd+-)"
          >
            <Minus className="h-3 w-3" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => zoomBy(ZOOM_STEP)}
            title="Zoom in (Cmd++)"
          >
            <Plus className="h-3 w-3" />
          </Button>
          <span className="text-muted-foreground text-xs tabular-nums px-2">
            {selectedIndex + 1} / {images.length}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={toggleFilmstripOrientation}
            title={isBottom ? "Switch to side panel" : "Switch to bottom strip"}
          >
            <LayoutGrid className="h-3 w-3" />
          </Button>
          {filmstripVisible && (
            <>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => setFilmstripThumbSize(filmstripThumbSize - 16)}
                title="Shrink strip"
              >
                <Minus className="h-3 w-3" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => setFilmstripThumbSize(filmstripThumbSize + 16)}
                title="Grow strip"
              >
                <Plus className="h-3 w-3" />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={toggleFilmstrip}
            title={filmstripVisible ? "Hide filmstrip" : "Show filmstrip"}
          >
            {filmstripVisible ? (
              <PanelBottomClose className="h-3 w-3" />
            ) : (
              <PanelBottomOpen className="h-3 w-3" />
            )}
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-4 px-4 py-1.5 border-b border-border shrink-0">
        <div className="flex items-center gap-0.5">
          {RATINGS.map((r) => (
            <button
              key={r}
              onClick={() =>
                image.rating === r ? setRating(undefined) : setRating(r)
              }
              title={
                readOnly
                  ? "Restore the photo to rate it"
                  : `Rate ${r} (press ${r})`
              }
              disabled={readOnly}
              className={cn(
                "text-lg leading-none transition-colors cursor-default",
                (image.rating ?? 0) >= r
                  ? "text-accent"
                  : "text-muted-foreground/40 hover:text-accent",
              )}
            >
              ★
            </button>
          ))}
          {image.rating !== undefined && (
            <button
              onClick={() => setRating(undefined)}
              title="Clear rating (press 0)"
              className="text-muted-foreground hover:text-foreground text-xs ml-1 cursor-default"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {(image.tags ?? []).length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap">
            {(image.tags ?? []).map((tag) => (
              <Badge key={tag} variant="muted" className="text-[11px]">
                {tag}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div
        className={cn(
          "flex flex-1 overflow-hidden",
          isBottom ? "flex-col" : "flex-row",
        )}
      >
        {filmstripVisible && !isBottom && (
          <FilmStrip
            images={images}
            selectedIndex={selectedIndex}
            orientation="side"
            onSelect={navigateTo}
          />
        )}

        <div
          ref={scrollContainerRef}
          className="flex-1 overflow-auto bg-background"
          onWheel={handleWheel}
          onPointerDown={handlePointerDownPan}
          onPointerMove={handlePointerMovePan}
          onPointerUp={endPointerPan}
          onPointerCancel={endPointerPan}
          style={{
            cursor:
              zoom <= 1 ? "default" : pointerPanning ? "grabbing" : "grab",
            touchAction: zoom > 1 ? "none" : undefined,
          }}
        >
          <div className="min-w-full min-h-full grid place-items-center">
            <ThumbnailContextMenu
              image={image}
              openIndex={selectedIndex}
              viewer
            >
              <img
                ref={imgRef}
                src={toSwiftImgUrl(image.path, image.rev)}
                alt=""
                onLoad={(e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                  cacheNaturalSize(image.path, w, h);
                  setImgNatural({ w, h });
                }}
                style={
                  displaySize
                    ? { width: displaySize.w, height: displaySize.h }
                    : undefined
                }
                className={cn(
                  displaySize
                    ? "block select-none max-w-none"
                    : "max-w-full max-h-full object-contain select-none",
                  zoom <= 1 ? "cursor-zoom-in" : "cursor-zoom-out",
                )}
                onClick={handleImageClick}
                draggable={false}
              />
            </ThumbnailContextMenu>
          </div>
        </div>

        {filmstripVisible && isBottom && (
          <FilmStrip
            images={images}
            selectedIndex={selectedIndex}
            orientation="bottom"
            onSelect={navigateTo}
          />
        )}
      </div>
    </div>
  );
};

export default DetailView;
