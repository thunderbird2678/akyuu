import { memo } from "react";
import Thumbnail from "../Thumbnail";
import ThumbnailContextMenu from "../ThumbnailContextMenu";
import type { ImageInfo } from "../../types";

/*
 * Memoized wrapper over <ThumbnailContextMenu><Thumbnail/></> so that a
 * rerender of PhotoGrid (which fires every time selectedIndex or zoom or
 * activePalette ticks) doesn't force every visible cell to reconcile
 * Radix's ContextMenu subtree. Radix mounts a non-trivial provider tree
 * per menu instance - with ~50 mounted cells and the grid staying alive
 * behind the viewer, an unthrottled rerender cascade from the viewer's
 * arrow-nav was showing up as DetailView sluggishness.
 *
 * For memo to actually bail, every incoming prop must be shallow-equal
 * across parent rerenders. That means the handler props MUST come from
 * useCallback upstream; inline arrow closures (e.g. (e) => click(e, i))
 * create a fresh function per parent render and defeat the memo. We
 * take (e, index, path) signatures so PhotoGrid can stabilize the
 * handlers once and each cell's DOM listener binds its own index/path
 * locally.
 */
interface Props {
  image: ImageInfo;
  index: number;
  isSelected: boolean;
  groupSize: number;
  onClick: (e: React.MouseEvent, index: number, path: string) => void;
  onDoubleClick: (e: React.MouseEvent, index: number, path: string) => void;
  onDragStart: (e: React.DragEvent, index: number, path: string) => void;
  onHoverEnter: (path: string) => void;
  onHoverLeave: () => void;
}

const GridCell = memo(
  ({
    image,
    index,
    isSelected,
    groupSize,
    onClick,
    onDoubleClick,
    onDragStart,
    onHoverEnter,
    onHoverLeave,
  }: Props) => (
    <ThumbnailContextMenu image={image} openIndex={index}>
      <Thumbnail
        image={image}
        isSelected={isSelected}
        groupSize={groupSize}
        onClick={(e) => onClick(e, index, image.path)}
        onDoubleClick={(e) => onDoubleClick(e, index, image.path)}
        onDragStart={(e) => onDragStart(e, index, image.path)}
        onMouseEnter={() => onHoverEnter(image.path)}
        onMouseLeave={() => onHoverLeave()}
      />
    </ThumbnailContextMenu>
  ),
);
GridCell.displayName = "GridCell";

export default GridCell;
