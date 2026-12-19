import { useEffect, useMemo, useRef } from "react";
import { FolderPlus, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import useAppStore, {
  selectArrowScope,
  selectDialogOpen,
} from "../store/useAppStore";
import {
  buildTree,
  flattenFolderPaths,
  isUnderFolder,
} from "../utils/folderTree";
import type { ImageInfo } from "../types";
import FolderNode from "./Sidebar/FolderNode";

interface SidebarProps {
  filteredImages: ImageInfo[];
  onAddLibrary: () => void;
}

const basename = (path: string): string => {
  const sep = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const idx = path.lastIndexOf(sep);
  return idx < 0 ? path : path.slice(idx + 1) || path;
};

const Sidebar = ({ filteredImages, onAddLibrary }: SidebarProps) => {
  const roots = useAppStore((s) => s.roots);
  const activeFolderPaths = useAppStore((s) => s.activeFolderPaths);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const clickFolder = useAppStore((s) => s.clickFolder);
  const scanning = useAppStore((s) => s.scan.active);
  const folders = useAppStore((s) => s.folders);
  const removeRoot = useAppStore((s) => s.removeRoot);

  /*
   * Build one tree per root, partitioning the union folders/images lists by
   * root prefix so each root's tree shows only its own content. Done in a
   * single pass rather than per-root filters to keep the O(n*roots) cost
   * down for huge libraries - we scan folders/images once and bucket them.
   */
  const trees = useMemo(() => {
    if (roots.length === 0) return [];

    const foldersByRoot = new Map<string, string[]>();
    const imagesByRoot = new Map<string, ImageInfo[]>();
    for (const r of roots) {
      foldersByRoot.set(r, []);
      imagesByRoot.set(r, []);
    }

    for (const folder of folders) {
      const owner = roots.find((r) => isUnderFolder(folder, r));
      if (owner) foldersByRoot.get(owner)!.push(folder);
    }
    for (const img of filteredImages) {
      const owner = roots.find((r) => isUnderFolder(img.path, r));
      if (owner) imagesByRoot.get(owner)!.push(img);
    }

    return roots.map((root) => ({
      root,
      tree: buildTree(root, imagesByRoot.get(root)!, foldersByRoot.get(root)!),
    }));
  }, [roots, folders, filteredImages]);

  const orderedFolderPaths = useMemo(
    () => trees.flatMap(({ tree }) => flattenFolderPaths(tree)),
    [trees],
  );

  /*
   * Up/Down walk the folder list while a folder is selected and no photos
   * are (see selectArrowScope; PhotoGrid yields the arrows in that case).
   * Left/Right are swallowed so they don't fall through to anything else.
   * Rows are read from the DOM rather than orderedFolderPaths because
   * collapsed subtrees are unmounted: the rendered order is exactly the
   * visible order, so arrows never step into a folder you can't see.
   */
  const treeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key !== "ArrowUp" &&
        e.key !== "ArrowDown" &&
        e.key !== "ArrowLeft" &&
        e.key !== "ArrowRight"
      )
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const state = useAppStore.getState();
      if (state.activePalette !== null) return;
      if (selectDialogOpen(state)) return;
      if (state.selectedIndex !== null) return;
      if (selectArrowScope(state) !== "sidebar") return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      )
        return;

      e.preventDefault();
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") return;

      const rows = Array.from(
        treeRef.current?.querySelectorAll<HTMLElement>("[data-folder-path]") ??
          [],
      );
      if (rows.length === 0) return;
      const paths = rows.map((r) => r.dataset.folderPath!);
      const { folderSelectionAnchor: anchor, activeFolderPaths: active } =
        state;
      let from = anchor !== null ? paths.indexOf(anchor) : -1;
      if (from === -1) from = paths.findIndex((p) => active.has(p));
      if (from === -1) return;

      const to = from + (e.key === "ArrowUp" ? -1 : 1);
      if (to < 0 || to >= paths.length) return;
      clickFolder(
        paths[to],
        { shift: false, meta: false, ctrl: false },
        orderedFolderPaths,
      );
      rows[to].scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clickFolder, orderedFolderPaths]);

  const handleFolderSelect = (path: string, e: React.MouseEvent) => {
    clickFolder(
      path,
      { shift: e.shiftKey, meta: e.metaKey, ctrl: e.ctrlKey },
      orderedFolderPaths,
    );
  };

  if (sidebarCollapsed) {
    return (
      <aside className="flex w-10 shrink-0 flex-col items-center border-r border-border bg-background py-2">
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          aria-label="Expand sidebar"
        >
          <PanelLeftOpen className="h-4 w-4" />
        </Button>
      </aside>
    );
  }

  return (
    <aside
      className={cn(
        "flex w-64 shrink-0 flex-col border-r border-border bg-background",
      )}
    >
      <header className="flex items-center gap-1 px-2 py-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onAddLibrary}
          disabled={scanning}
          className="flex-1 justify-start truncate font-normal"
          title="Add folder"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          <span className="truncate">
            {roots.length === 0 ? "Open library" : "Add folder"}
          </span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          aria-label="Collapse sidebar"
          className="h-8 w-8"
        >
          <PanelLeftClose className="h-4 w-4" />
        </Button>
      </header>
      <Separator />
      <ScrollArea className="flex-1">
        {trees.length > 0 ? (
          <div ref={treeRef} className="flex flex-col gap-1 py-1 pr-1">
            {trees.map(({ root, tree }) => (
              <div key={root} className="group/root">
                <div className="flex items-center gap-1 px-1.5 pt-2 pb-0.5">
                  <span
                    className="text-muted-foreground text-[10px] uppercase tracking-wider truncate flex-1"
                    title={root}
                  >
                    {basename(root)}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5 opacity-0 group-hover/root:opacity-100 transition-opacity"
                    onClick={() => removeRoot(root)}
                    aria-label={`Remove ${basename(root)}`}
                    title="Remove from library"
                  >
                    <X className="h-3 w-3" />
                  </Button>
                </div>
                <FolderNode
                  node={tree}
                  depth={0}
                  activePaths={activeFolderPaths}
                  onSelect={handleFolderSelect}
                />
              </div>
            ))}
          </div>
        ) : (
          <p className="p-3 text-xs text-muted-foreground">
            No library open yet.
          </p>
        )}
      </ScrollArea>
    </aside>
  );
};

export default Sidebar;
