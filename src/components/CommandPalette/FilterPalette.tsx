import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import useAppStore from "../../store/useAppStore";
import CommandPalette, { type PaletteItem } from "../CommandPalette";

const RATINGS = [1, 2, 3, 4, 5];

const FilterPalette = () => {
  const tagCatalog = useAppStore((s) => s.tagCatalog);
  const filter = useAppStore((s) => s.filter);
  const setRatingFilter = useAppStore((s) => s.setRatingFilter);
  const setTagFilter = useAppStore((s) => s.setTagFilter);
  const clearFilters = useAppStore((s) => s.clearFilters);
  const closePalette = useAppStore((s) => s.closePalette);

  const tagItems: PaletteItem[] = tagCatalog.map((tag) => {
    const isIncluded = filter.includeTags.includes(tag);
    const isExcluded = filter.excludeTags.includes(tag);
    return {
      id: `tag:${tag}`,
      label: tag,
      checked: isIncluded,
      extra: isIncluded ? "include" : isExcluded ? "exclude" : undefined,
    };
  });

  const handleSelect = (id: string) => {
    if (id.startsWith("tag:")) {
      const tag = id.slice(4);
      const isIncluded = filter.includeTags.includes(tag);
      const isExcluded = filter.excludeTags.includes(tag);

      if (!isIncluded && !isExcluded) {
        setTagFilter([...filter.includeTags, tag], filter.excludeTags);
      } else if (isIncluded) {
        setTagFilter(
          filter.includeTags.filter((t) => t !== tag),
          [...filter.excludeTags, tag],
        );
      } else {
        setTagFilter(
          filter.includeTags,
          filter.excludeTags.filter((t) => t !== tag),
        );
      }
    }
  };

  const rating = filter.rating;
  const isUnrated = rating !== null && rating.mode === "unrated";
  const starValue =
    rating !== null && rating.mode !== "unrated" ? rating.value : null;

  const header = (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs text-muted-foreground shrink-0 w-14">
          Rating
        </span>
        <button
          onClick={() =>
            isUnrated
              ? setRatingFilter(null)
              : setRatingFilter({ mode: "unrated" })
          }
          className={cn(
            "text-[11px] px-1.5 py-0.5 rounded border cursor-default transition-colors",
            isUnrated
              ? "bg-accent text-accent-foreground border-accent"
              : "border-border text-muted-foreground hover:text-foreground",
          )}
          title="Only show photos with no rating"
        >
          Unrated
        </button>
        <div className="flex items-center gap-1">
          {RATINGS.map((r) => {
            const isActive = starValue === r;
            return (
              <button
                key={r}
                onClick={() =>
                  isActive
                    ? setRatingFilter(null)
                    : setRatingFilter({ value: r, mode: "gte" })
                }
                title={`>= ${r} star${r > 1 ? "s" : ""}`}
                className={cn(
                  "text-base leading-none transition-colors cursor-default",
                  isActive
                    ? "text-accent"
                    : "text-muted-foreground/40 hover:text-accent",
                )}
              >
                ★
              </button>
            );
          })}
          {rating !== null && (
            <button
              onClick={() => setRatingFilter(null)}
              className="text-xs text-muted-foreground hover:text-foreground ml-1 cursor-default"
            >
              ✕
            </button>
          )}
        </div>
        {starValue !== null && (
          <span className="text-xs text-muted-foreground">≥ {starValue}★</span>
        )}
      </div>
      {(filter.includeTags.length > 0 ||
        filter.excludeTags.length > 0 ||
        filter.rating !== null) && (
        <Button
          variant="ghost"
          size="sm"
          onClick={clearFilters}
          className="h-6 px-2 self-start text-xs"
        >
          Clear all filters
        </Button>
      )}
    </div>
  );

  return (
    <CommandPalette
      placeholder="Filter by tag..."
      items={tagItems}
      onSelect={handleSelect}
      onClose={closePalette}
      header={header}
    />
  );
};

export default FilterPalette;
