import type { ImageInfo } from "../types";

/*
 * Rating filter has three mutually-exclusive active modes:
 *  - `{ value, mode: "exact" }`  - photos rated exactly N stars
 *  - `{ value, mode: "gte" }`    - photos rated at least N stars
 *  - `{ mode: "unrated" }`       - photos with no rating at all
 * Null means "no rating filter". Keeping these as a discriminated union
 * forces every consumer to handle the new unrated branch exhaustively -
 * no assertions, no hidden "rating is null means unrated" hack.
 */
export type RatingFilter =
  | { value: number; mode: "exact" | "gte" }
  | { mode: "unrated" }
  | null;

export interface FilterState {
  rating: RatingFilter;
  includeTags: string[];
  excludeTags: string[];
}

export const emptyFilter: FilterState = {
  rating: null,
  includeTags: [],
  excludeTags: [],
};

export const applyFilters = (
  images: ImageInfo[],
  filter: FilterState,
): ImageInfo[] => {
  let result = images;

  if (filter.rating !== null) {
    const r = filter.rating;
    result = result.filter((img) => {
      const rating = img.rating ?? 0;
      if (r.mode === "unrated") return rating === 0;
      if (r.mode === "exact") return rating === r.value;
      return rating >= r.value;
    });
  }

  if (filter.includeTags.length > 0) {
    result = result.filter((img) =>
      filter.includeTags.every((tag) => (img.tags ?? []).includes(tag)),
    );
  }

  if (filter.excludeTags.length > 0) {
    result = result.filter(
      (img) =>
        !filter.excludeTags.some((tag) => (img.tags ?? []).includes(tag)),
    );
  }

  return result;
};

export const isFilterActive = (filter: FilterState): boolean =>
  filter.rating !== null ||
  filter.includeTags.length > 0 ||
  filter.excludeTags.length > 0;
