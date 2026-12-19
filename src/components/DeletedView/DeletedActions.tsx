import { RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import useAppStore, { selectBulkTargets } from "../../store/useAppStore";

/*
 * Header actions while viewing Deleted photos, shown only once something is
 * selected. Its own component so the selection subscription doesn't
 * rerender App (and the grid under it) on every click.
 */
const DeletedActions = () => {
  const selectedCount = useAppStore((s) => selectBulkTargets(s).length);
  const restorePaths = useAppStore((s) => s.restorePaths);
  const requestPurge = useAppStore((s) => s.requestPurge);

  if (selectedCount === 0) return null;

  const targets = () => selectBulkTargets(useAppStore.getState());
  const n = selectedCount > 1 ? ` ${selectedCount}` : "";

  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        className="h-6 px-2 text-xs"
        onClick={() => restorePaths(targets())}
      >
        <RotateCcw />
        Restore{n}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="h-6 px-2 text-xs"
        onClick={() => requestPurge(targets())}
      >
        <Trash2 />
        Delete permanently{n}
      </Button>
    </div>
  );
};

export default DeletedActions;
