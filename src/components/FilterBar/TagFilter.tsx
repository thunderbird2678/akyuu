import { useMemo } from "react";
import { cn } from "@/lib/utils";
import useAppStore from "../../store/useAppStore";

const TagFilter = () => {
  const images = useAppStore((s) => s.images);
  const filter = useAppStore((s) => s.filter);
  const setTagFilter = useAppStore((s) => s.setTagFilter);

  const allTags = useMemo(
    () => [...new Set(images.flatMap((img) => img.tags ?? []))].sort(),
    [images],
  );

  if (allTags.length === 0) return null;

  const handleTag = (tag: string) => {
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
  };

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <span className="text-muted-foreground text-xs shrink-0">Tags</span>
      {allTags.map((tag) => {
        const isIncluded = filter.includeTags.includes(tag);
        const isExcluded = filter.excludeTags.includes(tag);
        return (
          <button
            key={tag}
            onClick={() => handleTag(tag)}
            title={
              isIncluded
                ? "Click to exclude"
                : isExcluded
                  ? "Click to clear"
                  : "Click to include"
            }
            className={cn(
              "text-[11px] px-1.5 py-0.5 rounded cursor-default transition-colors border",
              isIncluded
                ? "bg-accent/20 border-accent text-accent-foreground"
                : isExcluded
                  ? "bg-destructive/20 border-destructive text-destructive-foreground line-through"
                  : "bg-muted border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {tag}
          </button>
        );
      })}
    </div>
  );
};

export default TagFilter;
