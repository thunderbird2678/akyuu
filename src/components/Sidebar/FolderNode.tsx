import { useState, type MouseEvent } from "react";
import { ChevronRight, Folder, FolderOpen } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { FolderNode as FolderNodeData } from "../../utils/folderTree";

interface FolderNodeProps {
  node: FolderNodeData;
  depth: number;
  activePaths: Set<string>;
  onSelect: (path: string, e: MouseEvent) => void;
}

const FolderNode = ({
  node,
  depth,
  activePaths,
  onSelect,
}: FolderNodeProps) => {
  const [open, setOpen] = useState(depth < 1);
  const isActive = activePaths.has(node.path);
  const hasChildren = node.children.length > 0;

  const handleSelect = (e: MouseEvent) => {
    e.stopPropagation();
    onSelect(node.path, e);
  };

  const handleToggle = (e: MouseEvent) => {
    e.stopPropagation();
    setOpen((v) => !v);
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div
        data-folder-path={node.path}
        onClick={handleSelect}
        className={cn(
          "group flex items-center gap-1 rounded-sm px-1.5 py-1 text-sm cursor-default transition-colors",
          isActive
            ? "bg-accent text-accent-foreground"
            : "hover:bg-muted text-foreground",
        )}
        style={{ paddingLeft: `${depth * 12 + 6}px` }}
      >
        {hasChildren ? (
          <CollapsibleTrigger asChild>
            <button
              onClick={handleToggle}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm cursor-default"
            >
              <ChevronRight
                className={cn(
                  "h-3 w-3 transition-transform",
                  open && "rotate-90",
                )}
              />
            </button>
          </CollapsibleTrigger>
        ) : (
          <span className="h-4 w-4 shrink-0" />
        )}
        {open && hasChildren ? (
          <FolderOpen className="h-3.5 w-3.5 shrink-0 opacity-70" />
        ) : (
          <Folder className="h-3.5 w-3.5 shrink-0 opacity-70" />
        )}
        <span className="flex-1 truncate">{node.name}</span>
        {node.descendantCount > 0 && (
          <Badge
            variant={isActive ? "secondary" : "accent"}
            className="ml-auto shrink-0 tabular-nums font-mono"
          >
            {node.descendantCount}
          </Badge>
        )}
      </div>
      {hasChildren && (
        <CollapsibleContent>
          {node.children.map((child) => (
            <FolderNode
              key={child.path}
              node={child}
              depth={depth + 1}
              activePaths={activePaths}
              onSelect={onSelect}
            />
          ))}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
};

export default FolderNode;
