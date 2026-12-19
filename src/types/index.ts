export interface ImageInfo {
  path: string;
  rating?: number;
  tags: string[];
  /*
   * Set only on photos in the Deleted view: `path` is then where the file
   * sits inside <library>/.akyuu/deleted/<id>/, and originalPath is where it
   * came from (used for folder filtering and shown to the user).
   */
  deleted?: DeletedMeta;
  /*
   * Bumped when a different photo takes over an existing path (a restore
   * that replaced the photo there), so its image URLs change and the
   * webview's HTTP cache can't serve the previous photo's pixels.
   */
  rev?: number;
}

export interface DeletedRef {
  root: string;
  id: string;
}

export interface DeletedMeta extends DeletedRef {
  originalPath: string;
  deletedAtMs: number;
}

export interface ScanResult {
  folders: string[];
  images: ImageInfo[];
}

export interface ThumbStats {
  cacheHits: number;
  previewHits: number;
  fallbackDecodes: number;
  rawDecodes: number;
  pngDecodes: number;
  errors: number;
  cancelled: number;
  decodeCount: number;
  avgDecodeMs: number;
  p50DecodeMs: number;
  p95DecodeMs: number;
  maxDecodeMs: number;
  prewarmTotal: number;
  prewarmDone: number;
  currentPrewarmPath: string | null;
  uptimeSecs: number;
}

export interface ExifSummary {
  shutterSpeed?: string;
  aperture?: string;
  focalLength?: string;
  iso?: number;
}

/* A non-photo file listed read-only under the grid (stray videos etc). */
export interface OtherFile {
  path: string;
  size: number;
  modifiedMs?: number | null;
}
