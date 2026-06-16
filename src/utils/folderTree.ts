import type { ImageInfo } from "../types";

export interface FolderNode {
  name: string;
  path: string;
  children: FolderNode[];
  directCount: number;
  descendantCount: number;
}

export const flattenFolderPaths = (node: FolderNode): string[] => {
  const paths = [node.path];
  for (const child of node.children) {
    paths.push(...flattenFolderPaths(child));
  }
  return paths;
};

/*
 * Unix paths: "/". Windows: "\". We peek at the root to decide, then use
 * that separator throughout. Mixed separators within a single library are
 * assumed impossible (Tauri always returns paths with the host OS separator).
 */
const detectSeparator = (path: string): string =>
  path.includes("\\") && !path.includes("/") ? "\\" : "/";

const parentDir = (filePath: string, sep: string): string => {
  const idx = filePath.lastIndexOf(sep);
  return idx < 0 ? "" : filePath.slice(0, idx);
};

const basename = (dirPath: string, sep: string): string => {
  const idx = dirPath.lastIndexOf(sep);
  return idx < 0 ? dirPath : dirPath.slice(idx + 1);
};

/*
 * Builds a folder tree rooted at `rootPath`. Folders are enumerated from the
 * `folders` list so empty directories still appear in the sidebar - callers
 * pass the scan-time folder list so the structure reflects disk reality, not
 * just where images happen to live. `images` is then walked to populate
 * directCount. Either list may be filter-narrowed by the caller; passing an
 * already-filtered image list gives filter-aware counts while keeping the
 * full folder hierarchy visible.
 *
 * Each node reports:
 *  - directCount: images whose immediate parent is this folder
 *  - descendantCount: directCount of this folder + all descendants (rollup)
 */
export const buildTree = (
  rootPath: string,
  images: ImageInfo[],
  folders: string[],
): FolderNode => {
  const sep = detectSeparator(rootPath);
  const rootName = basename(rootPath, sep) || rootPath;

  const nodesByPath = new Map<string, FolderNode>();
  const rootNode: FolderNode = {
    name: rootName,
    path: rootPath,
    children: [],
    directCount: 0,
    descendantCount: 0,
  };
  nodesByPath.set(rootPath, rootNode);

  const ensureNode = (dirPath: string): FolderNode | null => {
    const existing = nodesByPath.get(dirPath);
    if (existing) return existing;

    if (dirPath !== rootPath && !dirPath.startsWith(rootPath + sep)) {
      return null;
    }

    const parent = ensureNode(parentDir(dirPath, sep));
    if (!parent) return null;

    const node: FolderNode = {
      name: basename(dirPath, sep),
      path: dirPath,
      children: [],
      directCount: 0,
      descendantCount: 0,
    };
    parent.children.push(node);
    nodesByPath.set(dirPath, node);
    return node;
  };

  for (const folder of folders) {
    ensureNode(folder);
  }

  for (const img of images) {
    const dir = parentDir(img.path, sep);
    const node = ensureNode(dir);
    if (!node) continue;
    node.directCount += 1;
  }

  /*
   * Bottom-up rollup: sort-children-then-rollup in a single post-order
   * traversal. Alphabetical sort on children happens here so we don't need
   * a second pass.
   */
  const finalize = (node: FolderNode): number => {
    node.children.sort((a, b) => a.name.localeCompare(b.name));
    let total = node.directCount;
    for (const child of node.children) {
      total += finalize(child);
    }
    node.descendantCount = total;
    return total;
  };
  finalize(rootNode);

  return rootNode;
};

/*
 * True when `imagePath` lives at `folderPath` or anywhere beneath it. Used
 * by App.tsx to narrow the grid when a subfolder is selected.
 */
export const isUnderFolder = (imagePath: string, folderPath: string) => {
  const sep = detectSeparator(folderPath);
  return imagePath === folderPath || imagePath.startsWith(folderPath + sep);
};

export const isUnderAnyFolder = (
  imagePath: string,
  folderPaths: Iterable<string>,
): boolean => {
  for (const folder of folderPaths) {
    if (isUnderFolder(imagePath, folder)) return true;
  }
  return false;
};
