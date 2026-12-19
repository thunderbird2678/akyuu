import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import type { ImageInfo } from "../../types";
import { toSwiftThumbUrl } from "../../utils/url";
import useAppStore from "../../store/useAppStore";
import { primeThumbPath, startExternalDrag } from "../../utils/drag";
import { RatingDots } from "../Thumbnail";
import ThumbnailContextMenu from "../ThumbnailContextMenu";

interface Props {
  images: ImageInfo[];
  selectedIndex: number;
  orientation: "bottom" | "side";
  onSelect: (index: number) => void;
}

/*
 * Visual breathing room between thumbs; the virtualizer needs this to
 * correctly advance cumulative offsets so scroll extent and per-cell
 * positions stay in lockstep.
 */
const ITEM_GAP = 8;
/*
 * End padding inside the scrollable spacer (matches PhotoGrid content inset).
 */
const STRIP_INSET = 30;
/*
 * Height reserved below the image for the rating row (stars). Flat so the
 * cross-axis cell size stays predictable regardless of whether a thumb has
 * a rating or not.
 */
const META_ROW_HEIGHT = 18;
/*
 * Extra thumbs rendered beyond the visible window. Hides pop-in during
 * fast scroll/arrow-nav.
 */
const OVERSCAN = 5;
/*
 * Seed aspect ratio used before the browser has decoded a thumb's natural
 * dimensions. 3:2 is the dominant AR in most photo libraries (35mm, most
 * mirrorless full-frame), so this keeps typical landscapes stable on first
 * open and only portraits shift when their real AR resolves.
 */
const DEFAULT_AR = 3 / 2;

/*
 * Module-scoped cache of naturalWidth/naturalHeight per image path. Lives
 * across FilmStrip mounts so reopening the detail view on a warm library
 * skips the wiggle entirely (we already know every visible thumb's AR).
 * Capped implicitly by the number of image paths in the library.
 */
const arCache = new Map<string, number>();

interface StripThumbProps {
  image: ImageInfo;
  index: number;
  isSelected: boolean;
  offset: number;
  imgWidth: number;
  imgHeight: number;
  onSelect: (index: number) => void;
  onArLoad: (path: string, ar: number) => void;
  isBottom: boolean;
}

/*
 * Memoized so arrow-nav only reconciles the 2 thumbs whose isSelected
 * flipped; also skips re-decoding the img on AR-revision bumps when the
 * thumb's own cell geometry didn't move.
 */
const StripThumb = memo(
  ({
    image,
    index,
    isSelected,
    offset,
    imgWidth,
    imgHeight,
    onSelect,
    onArLoad,
    isBottom,
  }: StripThumbProps) => {
    const rating = image.rating ?? 0;

    return (
      <ThumbnailContextMenu image={image} openIndex={index} viewer>
        <button
          onClick={() => onSelect(index)}
          onMouseEnter={() => primeThumbPath(image.path)}
          onDragStart={() => startExternalDrag([image.path])}
          draggable
          style={{
            position: "absolute",
            [isBottom ? "left" : "top"]: offset,
            [isBottom ? "top" : "left"]: 0,
            width: imgWidth,
            height: imgHeight + META_ROW_HEIGHT,
          }}
          className={cn(
            "box-border cursor-pointer focus:outline-none border-2 rounded-sm flex flex-col",
            isSelected ? "border-accent z-10" : "border-transparent",
          )}
        >
          <div
            className="relative w-full overflow-hidden rounded-sm bg-transparent"
            style={{ height: imgHeight }}
          >
            <img
              src={toSwiftThumbUrl(image.path, image.rev)}
              alt=""
              loading="lazy"
              decoding="async"
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  onArLoad(image.path, img.naturalWidth / img.naturalHeight);
                }
              }}
              className="w-full h-full object-cover pointer-events-none"
            />
          </div>
          <div
            className="shrink-0 flex items-center justify-center"
            style={{ height: META_ROW_HEIGHT }}
          >
            <RatingDots rating={rating} large />
          </div>
        </button>
      </ThumbnailContextMenu>
    );
  },
);
StripThumb.displayName = "StripThumb";

/*
 * Hand-rolled variable-size virtualizer. Cells are uniform on the cross
 * axis (thumbSize) but variable on the scroll axis: bottom strip gets
 * width = thumbSize * ar, side strip gets height = thumbSize / ar. We
 * maintain a cumulative-offsets array so positioning stays O(1) per thumb
 * and visibility resolution is O(log n) via binary search - vs sum-all
 * which would be O(n) per scroll event and murder smooth-scroll.
 *
 * AR discovery: img.onLoad reads naturalWidth/Height and writes to the
 * module-scoped arCache, then bumps arRevision to retrigger the offsets
 * useMemo. Unknown ARs use DEFAULT_AR. Layout shift is bounded to the
 * visible window because only rendered thumbs contribute onLoad calls.
 */
const FilmStrip = ({ images, selectedIndex, orientation, onSelect }: Props) => {
  const thumbSize = useAppStore((s) => s.filmstripThumbSize);
  const containerRef = useRef<HTMLDivElement>(null);
  const isBottom = orientation === "bottom";

  const [scrollPos, setScrollPos] = useState(0);
  const [viewportSize, setViewportSize] = useState(0);
  const [arRevision, setArRevision] = useState(0);

  const handleArLoad = useCallback((path: string, ar: number) => {
    if (!Number.isFinite(ar) || ar <= 0) return;
    const prev = arCache.get(path);
    if (prev === ar) return;
    arCache.set(path, ar);
    setArRevision((v) => v + 1);
  }, []);

  /*
   * Per-index cell scroll-axis size. For bottom orientation this is image
   * width; for side orientation it's image height + meta row (meta stacks
   * into the scroll axis when the strip is vertical).
   */
  const cellScrollSize = useCallback(
    (ar: number) =>
      isBottom ? thumbSize * ar : thumbSize / ar + META_ROW_HEIGHT,
    [isBottom, thumbSize],
  );

  /*
   * Cumulative scroll-axis offsets. offsets[i] is where thumb i starts
   * along the scroll axis (relative to STRIP_INSET). offsets[n] is the
   * trailing edge after the last thumb, including one extra ITEM_GAP
   * that we subtract when computing total size. Rebuilt when any AR
   * lands (arRevision) or thumb sizing changes.
   */
  const offsets = useMemo(() => {
    const out = new Float64Array(images.length + 1);
    out[0] = 0;
    for (let i = 0; i < images.length; i++) {
      const ar = arCache.get(images[i].path) ?? DEFAULT_AR;
      out[i + 1] = out[i] + cellScrollSize(ar) + ITEM_GAP;
    }
    return out;
    // arRevision intentionally included so AR updates recompute offsets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [images, cellScrollSize, arRevision]);

  const totalCellsExtent =
    images.length === 0 ? 0 : offsets[images.length] - ITEM_GAP;
  const totalSize = STRIP_INSET * 2 + totalCellsExtent;

  /*
   * Find the largest index i such that offsets[i] <= pos. Returns 0 when
   * pos <= 0. Used to bracket the visible window.
   */
  const findIdxAtOrBefore = useCallback(
    (pos: number) => {
      if (pos <= 0) return 0;
      let lo = 0;
      let hi = images.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid] <= pos) lo = mid + 1;
        else hi = mid;
      }
      return Math.max(0, lo - 1);
    },
    [offsets, images.length],
  );

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const measure = () => {
      setViewportSize(isBottom ? el.clientWidth : el.clientHeight);
      setScrollPos(isBottom ? el.scrollLeft : el.scrollTop);
    };
    measure();

    const onScroll = () => {
      setScrollPos(isBottom ? el.scrollLeft : el.scrollTop);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [isBottom]);

  /*
   * Center the selected thumb on selectedIndex change. Intentionally does
   * NOT retrigger on offsets/arRevision - once the user is looking at a
   * thumb we don't want to yank scroll position every time a nearby AR
   * resolves. Reading offsets via ref keeps the effect stable.
   */
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const size = isBottom ? el.clientWidth : el.clientHeight;
    if (size === 0) return;
    const curr = offsetsRef.current;
    const start = STRIP_INSET + curr[selectedIndex];
    const cellSize = curr[selectedIndex + 1] - curr[selectedIndex] - ITEM_GAP;
    const thumbCenter = start + cellSize / 2;
    const target = thumbCenter - size / 2;
    const maxScroll = Math.max(
      0,
      (isBottom ? el.scrollWidth : el.scrollHeight) - size,
    );
    const clamped = Math.max(0, Math.min(target, maxScroll));
    el.scrollTo({
      [isBottom ? "left" : "top"]: clamped,
      behavior: "smooth",
    });
  }, [selectedIndex, isBottom]);

  const startIdx =
    viewportSize === 0
      ? 0
      : Math.max(0, findIdxAtOrBefore(scrollPos - STRIP_INSET) - OVERSCAN);
  const endIdx =
    viewportSize === 0
      ? Math.min(images.length, OVERSCAN * 2)
      : Math.min(
          images.length,
          findIdxAtOrBefore(scrollPos + viewportSize - STRIP_INSET) +
            1 +
            OVERSCAN,
        );

  const visibleThumbs = [];
  for (let i = startIdx; i < endIdx; i++) {
    const image = images[i];
    if (!image) continue;
    const ar = arCache.get(image.path) ?? DEFAULT_AR;
    const imgWidth = isBottom ? thumbSize * ar : thumbSize;
    const imgHeight = isBottom ? thumbSize : thumbSize / ar;
    visibleThumbs.push(
      <StripThumb
        key={image.path}
        image={image}
        index={i}
        isSelected={i === selectedIndex}
        offset={STRIP_INSET + offsets[i]}
        imgWidth={imgWidth}
        imgHeight={imgHeight}
        onSelect={onSelect}
        onArLoad={handleArLoad}
        isBottom={isBottom}
      />,
    );
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        "shrink-0 bg-background",
        isBottom
          ? "overflow-x-auto overflow-y-hidden py-[30px]"
          : "overflow-y-auto overflow-x-hidden px-[30px]",
      )}
      style={
        isBottom
          ? { height: thumbSize + META_ROW_HEIGHT + 2 * STRIP_INSET }
          : { width: thumbSize + 2 * STRIP_INSET }
      }
    >
      <div
        style={{
          position: "relative",
          [isBottom ? "width" : "height"]: totalSize,
          [isBottom ? "height" : "width"]: "100%",
        }}
      >
        {visibleThumbs}
      </div>
    </div>
  );
};

export default FilmStrip;
