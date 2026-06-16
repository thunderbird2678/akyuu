export interface ImageInfo {
  path: string;
  rating?: number;
  tags: string[];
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
