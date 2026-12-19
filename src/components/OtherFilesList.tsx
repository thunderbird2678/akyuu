import { invoke } from "@tauri-apps/api/core";
import { File, FileText, Film, Music } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { OtherFile } from "../types";
import { REVEAL_LABEL } from "../utils/fileManager";

const VIDEO = new Set([
  "mp4",
  "mov",
  "m4v",
  "avi",
  "mkv",
  "mts",
  "m2ts",
  "wmv",
  "webm",
  "3gp",
  "mpg",
  "mpeg",
]);
const AUDIO = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "aiff"]);
const TEXT = new Set(["txt", "md", "pdf", "doc", "docx", "rtf", "csv", "json"]);

const extOf = (path: string) => {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

const iconFor = (path: string) => {
  const ext = extOf(path);
  if (VIDEO.has(ext)) return Film;
  if (AUDIO.has(ext)) return Music;
  if (TEXT.has(ext)) return FileText;
  return File;
};

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};

const dateFmt = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/*
 * Path shown for a row: relative to the deepest base folder containing it,
 * so files in subfolders read "sub/clip.mov" rather than a full absolute
 * path. Falls back to the absolute path if nothing matches.
 */
const displayName = (path: string, bases: string[]) => {
  let best = "";
  for (const b of bases) {
    const base = b.replace(/[\\/]+$/, "");
    if (
      base.length > best.length &&
      path.length > base.length &&
      path.startsWith(base) &&
      /[\\/]/.test(path[base.length])
    ) {
      best = base;
    }
  }
  return best ? path.slice(best.length + 1) : path;
};

const reveal = (path: string) =>
  invoke("reveal_in_finder", { path }).catch((err) =>
    console.error("reveal_in_finder failed:", err),
  );
const openFile = (path: string) =>
  invoke("open_with_default_app", { path }).catch((err) =>
    console.error("open_with_default_app failed:", err),
  );

interface Props {
  files: OtherFile[];
  /* Folders the list is scoped to, used to shorten row paths. */
  bases: string[];
}

/*
 * Read-only list of non-photo files (stray videos and the like) shown under
 * the grid. Deliberately outside the photo pipeline: no selection, rating,
 * tagging or delete. The only actions hand the file to the OS: double-click
 * opens it in its default app, right-click offers that plus reveal.
 */
const OtherFilesList = ({ files, bases }: Props) => {
  if (files.length === 0) return null;
  return (
    <section className="pt-8 select-none">
      <h2 className="flex items-baseline gap-2 border-b border-border pb-1.5 mb-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        Other files
        <span className="tabular-nums normal-case tracking-normal font-normal">
          {files.length}
        </span>
      </h2>
      <ul>
        {files.map((f) => {
          const Icon = iconFor(f.path);
          const name = displayName(f.path, bases);
          return (
            <ContextMenu key={f.path}>
              <ContextMenuTrigger asChild>
                <li
                  className="flex items-center gap-3 rounded px-2 py-1 text-sm hover:bg-accent/50 cursor-default"
                  title={f.path}
                  onDoubleClick={() => openFile(f.path)}
                >
                  <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                    {formatSize(f.size)}
                  </span>
                  <span className="w-40 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                    {f.modifiedMs != null
                      ? dateFmt.format(new Date(f.modifiedMs))
                      : ""}
                  </span>
                </li>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onSelect={() => openFile(f.path)}>
                  Open
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => reveal(f.path)}>
                  {REVEAL_LABEL}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </ul>
    </section>
  );
};

export default OtherFilesList;
