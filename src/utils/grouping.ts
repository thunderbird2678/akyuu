import type { ImageInfo } from "../types";

/*
 * Extensions we treat as RAW siblings for grouping purposes. Keep in sync
 * with the scanner's is_supported_format in src-tauri/src/commands/
 * filesystem.rs - anything scanned but not listed here is treated as a
 * non-RAW (JPEG-side) sibling.
 */
const RAW_EXTENSIONS = new Set([
  "cr2",
  "cr3",
  "nef",
  "arw",
  "raf",
  "dng",
  "rw2",
  "orf",
  "pef",
]);

const splitPath = (
  path: string,
): { parent: string; stem: string; ext: string } => {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const parent = slash === -1 ? "" : path.slice(0, slash);
  const name = slash === -1 ? path : path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  if (dot === -1) return { parent, stem: name, ext: "" };
  return {
    parent,
    stem: name.slice(0, dot),
    ext: name.slice(dot + 1).toLowerCase(),
  };
};

export const isRawPath = (path: string): boolean =>
  RAW_EXTENSIONS.has(splitPath(path).ext);

/*
 * Group key is "parent dir + case-insensitive stem". Case-insensitive so
 * IMG_1234.CR2 lines up with img_1234.jpg on filesystems that preserve
 * case but ignore it for lookup (macOS default, exFAT, NTFS).
 */
const groupKeyOf = (path: string): string => {
  const { parent, stem } = splitPath(path);
  return `${parent}\u0000${stem.toLowerCase()}`;
};

export interface CollapseResult {
  /*
   * Display-order list. When enabled, each group contributes exactly one
   * entry - the non-RAW sibling if present, else the first-seen RAW.
   * When disabled, returns the input unchanged.
   */
  images: ImageInfo[];
  /*
   * Every path that appeared in the input maps to its full group member
   * list (including itself). Enables write-side fan-out without a second
   * pass: given any path the user can interact with, we can look up all
   * on-disk siblings that should receive the same metadata edit or delete.
   */
  memberMap: Map<string, string[]>;
}

export const collapseGroups = (
  images: ImageInfo[],
  enabled: boolean,
): CollapseResult => {
  if (!enabled) {
    const memberMap = new Map<string, string[]>();
    for (const img of images) memberMap.set(img.path, [img.path]);
    return { images, memberMap };
  }

  const byKey = new Map<string, ImageInfo[]>();
  for (const img of images) {
    const k = groupKeyOf(img.path);
    const arr = byKey.get(k);
    if (arr) arr.push(img);
    else byKey.set(k, [img]);
  }

  const faceByKey = new Map<string, string>();
  const memberMap = new Map<string, string[]>();
  for (const [k, members] of byKey) {
    const face = members.find((m) => !isRawPath(m.path)) ?? members[0];
    faceByKey.set(k, face.path);
    const memberPaths = members.map((m) => m.path);
    for (const m of members) memberMap.set(m.path, memberPaths);
  }

  const collapsed = images.filter(
    (img) => faceByKey.get(groupKeyOf(img.path)) === img.path,
  );

  return { images: collapsed, memberMap };
};

/*
 * Walk caller-provided paths through the member map, deduping the result.
 * Any path not in the map (shouldn't happen for a well-formed call, but
 * guard against stale selection after toggles) falls through as itself.
 */
export const expandToMembers = (
  paths: string[],
  memberMap: Map<string, string[]>,
): string[] => {
  const out = new Set<string>();
  for (const p of paths) {
    const members = memberMap.get(p);
    if (members) {
      for (const m of members) out.add(m);
    } else {
      out.add(p);
    }
  }
  return [...out];
};

export const getGroupSize = (
  path: string,
  memberMap: Map<string, string[]>,
): number => memberMap.get(path)?.length ?? 1;
