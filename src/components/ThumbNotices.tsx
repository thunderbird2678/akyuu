import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AlertTriangle, X } from "lucide-react";
import useAppStore from "../store/useAppStore";

interface MigrateProgress {
  done: number;
  total: number;
}

interface MigrateComplete {
  moved: number;
  failed: number;
}

const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/*
 * Bottom-right notices about thumbnail storage (one database per library,
 * at <library>/.akyuu/thumbs.db; see src-tauri/src/thumb_store.rs):
 *
 *  - read-only libraries: thumbnails there can't be saved, so they're
 *    rebuilt on every view. Dismissable; reappears if another turns up.
 *  - the one-time migration of per-folder .thumbs files into the database.
 *
 * Plus the store's one-line `notice` (e.g. photos a delete or restore
 * couldn't move). The thumbnail notices are local state only.
 */
const ThumbNotices = () => {
  const [readonly, setReadonly] = useState<string[]>([]);
  const [dismissedAt, setDismissedAt] = useState(0);
  const [migrate, setMigrate] = useState<MigrateProgress | null>(null);
  const [migrateResult, setMigrateResult] = useState<MigrateComplete | null>(
    null,
  );

  useEffect(() => {
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const track = (p: Promise<() => void>) =>
      p.then((un) => (disposed ? un() : unlisteners.push(un)));

    const addFolder = (folder: string) =>
      setReadonly((prev) =>
        prev.includes(folder) ? prev : [...prev, folder].sort(),
      );

    /* Folders flagged before this component mounted. */
    invoke<string[]>("get_readonly_thumb_folders")
      .then((folders) => folders.forEach(addFolder))
      .catch((err) => console.error("get_readonly_thumb_folders:", err));

    track(
      listen<{ folder: string }>("thumb-folder-readonly", (e) =>
        addFolder(e.payload.folder),
      ),
    );
    track(
      listen<MigrateProgress>("thumb-migrate-progress", (e) =>
        setMigrate(e.payload),
      ),
    );
    track(
      listen<MigrateComplete>("thumb-migrate-complete", (e) => {
        setMigrate(null);
        if (e.payload.moved > 0 || e.payload.failed > 0) {
          setMigrateResult(e.payload);
        }
      }),
    );

    return () => {
      disposed = true;
      unlisteners.forEach((un) => un());
    };
  }, []);

  /* A clean migration summary goes away on its own. */
  useEffect(() => {
    if (!migrateResult || migrateResult.failed > 0) return;
    const t = setTimeout(() => setMigrateResult(null), 5000);
    return () => clearTimeout(t);
  }, [migrateResult]);

  const notice = useAppStore((s) => s.notice);
  const setNotice = useAppStore((s) => s.setNotice);

  const showReadonly = readonly.length > dismissedAt;
  if (!showReadonly && !migrate && !migrateResult && !notice) return null;

  return (
    <div className="fixed bottom-8 right-3 z-40 flex w-80 flex-col gap-2 text-xs">
      {notice && (
        <Notice onDismiss={() => setNotice(null)}>
          <div className="flex items-start gap-1.5 text-foreground">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <span>{notice}</span>
          </div>
        </Notice>
      )}
      {migrate && (
        <Notice>
          <div className="text-foreground">
            Moving thumbnails into the library database…
          </div>
          <div className="mt-1 h-1 w-full overflow-hidden rounded bg-muted">
            <div
              className="h-full bg-accent transition-[width]"
              style={{
                width: `${migrate.total ? (migrate.done / migrate.total) * 100 : 0}%`,
              }}
            />
          </div>
          <div className="mt-0.5 tabular-nums text-muted-foreground">
            {migrate.done.toLocaleString()} / {migrate.total.toLocaleString()}
          </div>
        </Notice>
      )}

      {migrateResult && (
        <Notice onDismiss={() => setMigrateResult(null)}>
          {migrateResult.failed > 0 ? (
            <span className="text-foreground">
              {migrateResult.failed.toLocaleString()} thumbnails couldn't be
              moved into the library database. Their .thumbs folders were kept
              and the move retries next launch.
            </span>
          ) : (
            <span className="text-foreground">
              Moved {migrateResult.moved.toLocaleString()} thumbnails into the
              library database and removed the .thumbs folders.
            </span>
          )}
        </Notice>
      )}

      {showReadonly && (
        <Notice onDismiss={() => setDismissedAt(readonly.length)}>
          <div className="flex items-start gap-1.5 text-foreground">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <span>
              Can't save thumbnails in{" "}
              {readonly.length === 1
                ? `"${folderName(readonly[0])}"`
                : `${readonly.length} folders`}{" "}
              (read-only). They'll be rebuilt every time, which is slower.
            </span>
          </div>
          <div
            className="mt-1 truncate text-muted-foreground"
            title={readonly.join("\n")}
          >
            {readonly.join(", ")}
          </div>
        </Notice>
      )}
    </div>
  );
};

const Notice = ({
  children,
  onDismiss,
}: {
  children: React.ReactNode;
  onDismiss?: () => void;
}) => (
  <div className="relative rounded-md border border-border bg-popover px-3 py-2 pr-7 shadow-lg">
    {children}
    {onDismiss && (
      <button
        onClick={onDismiss}
        aria-label="Dismiss"
        className="absolute right-1.5 top-1.5 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3 w-3" />
      </button>
    )}
  </div>
);

export default ThumbNotices;
