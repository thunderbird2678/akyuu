import { forwardRef } from "react";
import type { ImageInfo } from "../types";
import { toSwiftThumbUrl } from "../utils/url";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface Props {
  image: ImageInfo;
  isSelected?: boolean;
  /*
   * Number of on-disk files collapsed into this tile. 1 means "just this
   * file"; anything higher (realistically 2) means there's a RAW+JPEG
   * pair behind this tile and writes fan out. Used to render a badge so
   * users can tell at a glance when the group toggle is affecting them.
   */
  groupSize?: number;
  onClick?: (e: React.MouseEvent) => void;
  onDoubleClick?: (e: React.MouseEvent) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  onDragStart?: (e: React.DragEvent) => void;
  onMouseEnter?: (e: React.MouseEvent) => void;
  onMouseLeave?: (e: React.MouseEvent) => void;
}

/*
 * Only rendered stars are the rating count (1–5); no empty placeholders.
 * `large` is for the filmstrip overlay; grid uses default sizing.
 */
export const RatingDots = ({
  rating,
  large,
}: {
  rating: number;
  large?: boolean;
}) => {
  const n = Math.min(5, Math.max(0, Math.round(rating)));
  if (n === 0) return null;

  return (
    <div className="flex shrink-0 gap-0.5">
      {Array.from({ length: n }, (_, i) => (
        <span
          key={i}
          className={cn(
            "leading-none text-accent",
            large ? "text-[12px]" : "text-[10px]",
          )}
        >
          ★
        </span>
      ))}
    </div>
  );
};

const filenameFor = (path: string) => path.split(/[\\/]/).pop() ?? path;

const Thumbnail = forwardRef<HTMLDivElement, Props>(
  (
    {
      image,
      isSelected,
      groupSize = 1,
      onClick,
      onDoubleClick,
      onContextMenu,
      onDragStart,
      onMouseEnter,
      onMouseLeave,
      ...rest
    },
    ref,
  ) => {
    const rating = image.rating ?? 0;
    const isGroup = groupSize > 1;

    return (
      <div
        ref={ref}
        className={cn(
          "flex flex-col bg-background cursor-pointer transition-colors rounded-sm border-2",
          isSelected ? "border-accent" : "border-transparent",
        )}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
        onDragStart={onDragStart}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        draggable={onDragStart !== undefined}
        data-path={image.path}
        {...rest}
      >
        <div className="aspect-[3/2] bg-background flex items-center justify-center overflow-hidden relative rounded-t-sm">
          <img
            src={toSwiftThumbUrl(image.path, image.rev)}
            alt=""
            className="w-full h-full object-contain"
            loading="lazy"
            draggable={false}
          />
          {isGroup && (
            <Badge
              variant="muted"
              className="absolute top-1 right-1 px-1.5 py-0 text-[9px] font-medium bg-background/80 backdrop-blur-sm"
              title={`${groupSize} files grouped (RAW + JPEG)`}
            >
              RAW+JPG
            </Badge>
          )}
        </div>
        <div className="shrink-0 flex items-center gap-2 px-2 py-1.5 min-w-0 w-full rounded-b-sm">
          <div className="flex-1 min-w-0 text-left">
            <span
              className="text-[11px] text-foreground truncate block text-left"
              title={filenameFor(image.path)}
            >
              {filenameFor(image.path)}
            </span>
          </div>
          <div className="shrink-0">
            <RatingDots rating={rating} />
          </div>
        </div>
      </div>
    );
  },
);
Thumbnail.displayName = "Thumbnail";

export default Thumbnail;
