import { useMemo, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import useAppStore, {
  placePath,
  type RestoreConflict,
  type Resolution,
} from "../../store/useAppStore";
import type { ImageInfo } from "../../types";
import { collapseGroups, isRawPath } from "../../utils/grouping";
import { toSwiftThumbUrl } from "../../utils/url";
import { RatingDots } from "../Thumbnail";

const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;
const parentOf = (p: string) => {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i === -1 ? "" : p.slice(0, i);
};
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const isMarked = (img: ImageInfo) =>
  (img.rating ?? 0) > 0 || (img.tags?.length ?? 0) > 0;

const SmallThumb = ({
  img,
  className,
}: {
  img: ImageInfo;
  className?: string;
}) => (
  <img
    src={toSwiftThumbUrl(img.path, img.rev)}
    alt=""
    className={cn("shrink-0 rounded-sm bg-muted object-cover", className)}
  />
);

const TagList = ({ tags }: { tags: string[] }) =>
  tags.length === 0 ? null : (
    <span className="truncate text-muted-foreground">{tags.join(", ")}</span>
  );

/* ---------------------------------------------------------------- delete */

const MAX_LISTED = 6;

/*
 * "Delete {x} photos across {y} folders?" (only for 2+ photos; one photo is
 * deleted without asking). When any target has a rating or a tag, the same
 * dialog escalates: red, lists those photos, and Cancel holds
 * the focus so Enter pressed out of habit doesn't delete photos you rated.
 */
const DeleteConfirmDialog = () => {
  const pending = useAppStore((s) => s.pendingDelete);
  const images = useAppStore((s) => s.images);
  const cancelDelete = useAppStore((s) => s.cancelDelete);
  const confirmDelete = useAppStore((s) => s.confirmDelete);
  const actionRef = useRef<HTMLButtonElement>(null);

  const summary = useMemo(() => {
    if (!pending) return null;
    const byPath = new Map(images.map((img) => [img.path, img]));
    const targets = pending
      .map((p) => byPath.get(p))
      .filter((img): img is ImageInfo => img !== undefined);
    const folders = new Set(targets.map((img) => parentOf(img.path)));
    return {
      count: pending.length,
      folders: folders.size,
      marked: targets.filter(isMarked),
    };
  }, [pending, images]);

  if (!summary) return null;
  const escalated = summary.marked.length > 0;

  return (
    <AlertDialog open onOpenChange={(open) => !open && cancelDelete()}>
      <AlertDialogContent
        aria-describedby={undefined}
        className={cn("max-w-sm gap-3 p-4", escalated && "border-destructive")}
        onOpenAutoFocus={(e) => {
          // Plain deletes: Enter confirms. Escalated: Radix's default, Cancel.
          if (escalated) return;
          e.preventDefault();
          actionRef.current?.focus();
        }}
      >
        <AlertDialogTitle className="flex items-center gap-2">
          {escalated && (
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
          )}
          Delete {plural(summary.count, "photo")} across{" "}
          {plural(summary.folders, "folder")}?
        </AlertDialogTitle>

        {escalated && (
          <div className="flex flex-col gap-1.5 rounded-md border border-destructive/60 bg-destructive/10 p-2.5 text-xs">
            <div className="font-medium text-foreground">
              {summary.marked.length === summary.count
                ? summary.count === 1
                  ? "This photo has a rating or tags:"
                  : "All of these have ratings or tags:"
                : `${summary.marked.length} of these have ratings or tags:`}
            </div>
            <ul className="flex flex-col gap-1.5">
              {summary.marked.slice(0, MAX_LISTED).map((img) => (
                <li key={img.path} className="flex min-w-0 items-center gap-2">
                  <SmallThumb img={img} className="h-6 w-6" />
                  <span className="truncate text-foreground">
                    {fileName(img.path)}
                  </span>
                  {img.rating ? <RatingDots rating={img.rating} /> : null}
                  <TagList tags={img.tags ?? []} />
                </li>
              ))}
            </ul>
            {summary.marked.length > MAX_LISTED && (
              <div className="text-muted-foreground">
                and {summary.marked.length - MAX_LISTED} more
              </div>
            )}
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            ref={actionRef}
            destructive
            onClick={confirmDelete}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/* ----------------------------------------------------------------- purge */

const PurgeConfirmDialog = () => {
  const pending = useAppStore((s) => s.pendingPurge);
  const cancelPurge = useAppStore((s) => s.cancelPurge);
  const confirmPurge = useAppStore((s) => s.confirmPurge);

  if (!pending) return null;
  const photos = plural(pending.count, "photo");

  return (
    <AlertDialog open onOpenChange={(open) => !open && cancelPurge()}>
      <AlertDialogContent className="max-w-sm gap-3 p-4 border-destructive">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
            Permanently delete {photos}?
          </AlertDialogTitle>
          <AlertDialogDescription>This can't be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction destructive onClick={() => void confirmPurge()}>
            Delete permanently
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/* --------------------------------------------------------------- restore */

/* The photo a deleted item shows as: its JPG (or only file). */
const deletedFace = (deletedImages: ImageInfo[], id: string) =>
  collapseGroups(deletedImages.filter((img) => img.deleted?.id === id))
    .images[0];

interface Side {
  img?: ImageInfo;
  name: string;
  caption: string;
}

const describeConflict = (
  c: RestoreConflict,
  deletedImages: ImageInfo[],
  liveImages: ImageInfo[],
): { incoming: Side; existing: Side; folder: string } | null => {
  const incomingImg = deletedFace(deletedImages, c.id);
  if (!incomingImg?.deleted) return null;
  const folder = parentOf(incomingImg.deleted.originalPath);
  const incoming: Side = {
    img: incomingImg,
    name: fileName(incomingImg.deleted.originalPath),
    caption: `Deleted ${new Date(incomingImg.deleted.deletedAtMs).toLocaleString()}`,
  };

  if (c.batchId) {
    const other = deletedFace(deletedImages, c.batchId);
    return {
      incoming,
      folder,
      existing: {
        img: other,
        name: other ? fileName(placePath(other)) : "",
        caption: other?.deleted
          ? `Also being restored · deleted ${new Date(other.deleted.deletedAtMs).toLocaleString()}`
          : "Also being restored",
      },
    };
  }

  const liveByPath = new Map(liveImages.map((img) => [img.path, img]));
  const facePath =
    c.existing.find((p) => liveByPath.has(p) && !isRawPath(p)) ??
    c.existing.find((p) => liveByPath.has(p));
  if (facePath) {
    return {
      incoming,
      folder,
      existing: {
        img: liveByPath.get(facePath),
        name: fileName(facePath),
        caption: "In the folder now",
      },
    };
  }
  // Nothing displayable: a leftover sidecar (or a photo not loaded yet).
  const names = c.existing.map(fileName).join(", ");
  return {
    incoming,
    folder,
    existing: {
      name: names,
      caption: c.existing.every((p) => p.toLowerCase().endsWith(".xmp"))
        ? "A leftover sidecar with no photo. Its rating and tags would attach to the restored photo."
        : "In the folder now",
    },
  };
};

const SideCard = ({ label, side }: { label: string; side: Side }) => (
  <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs">
    <div className="text-muted-foreground">{label}</div>
    <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md bg-muted">
      {side.img ? (
        <SmallThumb img={side.img} className="h-full w-full object-contain" />
      ) : (
        <span className="px-3 text-center text-muted-foreground">
          No preview
        </span>
      )}
    </div>
    <div className="truncate font-medium text-foreground" title={side.name}>
      {side.name}
    </div>
    <div className="text-muted-foreground">{side.caption}</div>
    {side.img && (side.img.rating || side.img.tags?.length) ? (
      <div className="flex min-w-0 items-center gap-2">
        {side.img.rating ? <RatingDots rating={side.img.rating} /> : null}
        <TagList tags={side.img.tags ?? []} />
      </div>
    ) : null}
  </div>
);

/*
 * One conflict at a time, oldest deletion first. Replace never destroys
 * anything: the photo in the way moves into Deleted. Keep both is the
 * focused default, so a stray Enter still restores without replacing.
 */
const RestoreConflictDialog = () => {
  const session = useAppStore((s) => s.restoreSession);
  const deletedImages = useAppStore((s) => s.deletedImages);
  const liveImages = useAppStore((s) => s.images);
  const resolveConflict = useAppStore((s) => s.resolveConflict);
  const cancelRestore = useAppStore((s) => s.cancelRestore);
  const [applyToRest, setApplyToRest] = useState(false);
  const keepBothRef = useRef<HTMLButtonElement>(null);

  const conflict = session ? session.conflicts[session.index] : undefined;
  const described = useMemo(
    () =>
      conflict ? describeConflict(conflict, deletedImages, liveImages) : null,
    [conflict, deletedImages, liveImages],
  );

  if (!session || !conflict) return null;

  const remaining = session.conflicts.length - session.index;
  const choose = (r: Resolution) => {
    const all = applyToRest;
    setApplyToRest(false);
    resolveConflict(r, all);
  };

  const inBatch = conflict.batchId !== null;
  const folderName = described
    ? fileName(described.folder) || described.folder
    : "";

  return (
    <AlertDialog open onOpenChange={(open) => !open && cancelRestore()}>
      <AlertDialogContent
        className="max-w-xl"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          keepBothRef.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {inBatch
              ? `Two photos named “${described?.incoming.name}” are being restored to “${folderName}”`
              : `“${described?.existing.name || described?.incoming.name}” is already in “${folderName}”`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {remaining > 1
              ? `Conflict ${session.index + 1} of ${session.conflicts.length}. `
              : ""}
            Replace moves the {inBatch ? "first one" : "photo in the folder"}{" "}
            into Deleted, so nothing is lost.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {described ? (
          <div className="flex gap-4">
            <SideCard
              label={inBatch ? "Restoring first" : "In the folder"}
              side={described.existing}
            />
            <SideCard label="Restoring" side={described.incoming} />
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">
            This photo is no longer in Deleted.
          </div>
        )}

        {remaining > 1 && (
          <label className="flex items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={applyToRest}
              onChange={(e) => setApplyToRest(e.target.checked)}
            />
            Do this for the remaining {plural(remaining - 1, "conflict")}
          </label>
        )}

        <AlertDialogFooter className="justify-between">
          <AlertDialogCancel>Cancel restore</AlertDialogCancel>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => choose("skip")}>
              Skip
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => choose("replace")}
            >
              Replace
            </Button>
            <Button
              ref={keepBothRef}
              size="sm"
              onClick={() => choose("keepBoth")}
            >
              Keep both
            </Button>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const DeleteDialogs = () => (
  <>
    <DeleteConfirmDialog />
    <PurgeConfirmDialog />
    <RestoreConflictDialog />
  </>
);

export default DeleteDialogs;
