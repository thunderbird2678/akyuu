import { cn } from "@/lib/utils";
import useAppStore from "../../store/useAppStore";

const RatingFilter = () => {
  const filter = useAppStore((s) => s.filter);
  const setRatingFilter = useAppStore((s) => s.setRatingFilter);

  const rating = filter.rating;
  const isUnrated = rating !== null && rating.mode === "unrated";
  const starValue =
    rating !== null && rating.mode !== "unrated" ? rating.value : null;
  const starMode =
    rating !== null && rating.mode !== "unrated" ? rating.mode : "gte";

  const handleStar = (value: number) => {
    if (starValue === value) {
      setRatingFilter(null);
    } else {
      setRatingFilter({ value, mode: starMode });
    }
  };

  const handleUnrated = () => {
    if (isUnrated) {
      setRatingFilter(null);
    } else {
      setRatingFilter({ mode: "unrated" });
    }
  };

  const toggleMode = () => {
    if (rating === null || rating.mode === "unrated") return;
    setRatingFilter({
      value: rating.value,
      mode: rating.mode === "gte" ? "exact" : "gte",
    });
  };

  return (
    <div className="flex items-center gap-1.5">
      <span className="text-muted-foreground text-xs shrink-0">Rating</span>
      <button
        onClick={handleUnrated}
        className={cn(
          "text-[10px] px-1.5 py-0.5 rounded border cursor-default transition-colors",
          isUnrated
            ? "bg-accent text-accent-foreground border-accent"
            : "border-border text-muted-foreground hover:text-foreground",
        )}
        title="Only show photos with no rating"
      >
        Unrated
      </button>
      {starValue !== null && (
        <button
          onClick={toggleMode}
          className="text-[10px] text-muted-foreground hover:text-foreground cursor-default border border-border px-1 rounded"
          title="Toggle between >= and ="
        >
          {starMode === "gte" ? "≥" : "="}
        </button>
      )}
      <div className="flex gap-0.5">
        {[1, 2, 3, 4, 5].map((v) => (
          <button
            key={v}
            onClick={() => handleStar(v)}
            className={cn(
              "text-sm cursor-default transition-colors",
              starValue !== null && v <= starValue
                ? "text-accent"
                : "text-muted-foreground/40 hover:text-accent",
            )}
            title={`${v} star${v > 1 ? "s" : ""}`}
          >
            ★
          </button>
        ))}
      </div>
    </div>
  );
};

export default RatingFilter;
