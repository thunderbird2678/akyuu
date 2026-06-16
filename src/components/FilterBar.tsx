import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import useAppStore from "../store/useAppStore";
import { isFilterActive } from "../utils/filters";
import RatingFilter from "./FilterBar/RatingFilter";
import TagFilter from "./FilterBar/TagFilter";

const FilterBar = () => {
  const filter = useAppStore((s) => s.filter);
  const clearFilters = useAppStore((s) => s.clearFilters);
  const active = isFilterActive(filter);

  return (
    <div className="flex items-center gap-4 px-4 py-2 border-b border-border bg-card shrink-0 overflow-x-auto">
      <RatingFilter />
      <Separator orientation="vertical" className="h-4" />
      <TagFilter />
      {active && (
        <>
          <Separator orientation="vertical" className="h-4" />
          <Button
            variant="ghost"
            size="sm"
            onClick={clearFilters}
            className="h-6 px-2 text-xs"
          >
            Clear
          </Button>
        </>
      )}
    </div>
  );
};

export default FilterBar;
