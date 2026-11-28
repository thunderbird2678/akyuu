import { useMemo } from "react";
import useAppStore, { selectVisibleImages } from "../../store/useAppStore";
import CommandPalette, { type PaletteItem } from "../CommandPalette";

/*
 * Multi-selection aware tag palette. Previous behavior read
 * `images[selectedIndex]` (the unfiltered union) which disagreed with the
 * grid that renders filteredImages[selectedIndex]. Fixing that bug AND
 * scaling to N-many is the same fix: go via selectedPaths ∩ visible.
 *
 * Tag state display for mixed selection:
 *  - "all": every target has this tag → shown checked, click removes from all
 *  - "some": subset has the tag → shown as partial, click adds to the missing
 *  - "none": no target has it → shown unchecked, click adds to all
 * This mirrors Finder's three-state checkboxes and keeps a single click
 * always monotonically increasing presence until it's on everything,
 * then flipping.
 */
type TagState = "all" | "some" | "none";

const TagPalette = () => {
  const tagCatalog = useAppStore((s) => s.tagCatalog);
  const closePalette = useAppStore((s) => s.closePalette);
  const bulkAddTag = useAppStore((s) => s.bulkAddTag);
  const bulkRemoveTag = useAppStore((s) => s.bulkRemoveTag);
  /*
   * Subscribe to every input of selectVisibleImages + selection so the
   * palette repaints reactively as the user toggles tags. The palette
   * is a modal with ~10-100 items, so the cost of recomputing the target
   * list here is trivial compared to the clarity win of not stashing
   * derived state.
   */
  const images = useAppStore((s) => s.images);
  const filter = useAppStore((s) => s.filter);
  const activeFolderPaths = useAppStore((s) => s.activeFolderPaths);
  const selectedPaths = useAppStore((s) => s.selectedPaths);
  const selectedIndex = useAppStore((s) => s.selectedIndex);
  const groupRawJpeg = useAppStore((s) => s.groupRawJpeg);

  const { targets, tagCounts } = useMemo(() => {
    const visible = selectVisibleImages({
      images,
      filter,
      activeFolderPaths,
      groupRawJpeg,
    });
    const visibleByPath = new Map(visible.images.map((img) => [img.path, img]));
    /*
     * While the viewer is open the target is the photo being viewed. The
     * viewer's arrow/filmstrip nav only moves selectedIndex (it deliberately
     * doesn't touch selectedPaths), so selectedPaths is stale there - it
     * still holds whatever was selected in the grid before opening.
     */
    const viewed =
      selectedIndex !== null ? visible.images[selectedIndex] : undefined;
    const targetImages = viewed
      ? [viewed]
      : [...selectedPaths]
          .map((p) => visibleByPath.get(p))
          .filter(
            (img): img is (typeof visible.images)[number] => img !== undefined,
          );
    const counts = new Map<string, number>();
    for (const img of targetImages) {
      for (const tag of img.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return {
      targets: targetImages.map((i) => i.path),
      tagCounts: counts,
    };
  }, [
    images,
    filter,
    activeFolderPaths,
    selectedPaths,
    selectedIndex,
    groupRawJpeg,
  ]);

  const items: PaletteItem[] = tagCatalog.map((tag) => {
    const count = tagCounts.get(tag) ?? 0;
    const state: TagState =
      count === 0 ? "none" : count === targets.length ? "all" : "some";
    return {
      id: tag,
      label: tag,
      checked: state === "all",
      extra: state === "some" ? `${count}/${targets.length}` : undefined,
    };
  });

  const handleSelect = (id: string) => {
    if (targets.length === 0) return;
    const count = tagCounts.get(id) ?? 0;
    if (count === targets.length) {
      bulkRemoveTag(id, targets);
    } else {
      bulkAddTag(id, targets);
    }
  };

  const handleSubmitNew = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || targets.length === 0) return;
    bulkAddTag(trimmed, targets);
  };

  const header =
    targets.length > 1 ? (
      <div className="text-xs text-muted-foreground">
        Applying to <span className="text-foreground">{targets.length}</span>{" "}
        selected
      </div>
    ) : targets.length === 0 ? (
      <div className="text-xs text-muted-foreground">
        Nothing selected — click a photo first
      </div>
    ) : undefined;

  return (
    <CommandPalette
      placeholder="Add or remove tags…"
      items={items}
      onSelect={handleSelect}
      onClose={closePalette}
      onSubmitNew={handleSubmitNew}
      header={header}
    />
  );
};

export default TagPalette;
