import { useRef, useState, useCallback, useEffect } from "react";
import type React from "react";
import { cn } from "@/lib/utils";

export interface PaletteItem {
  id: string;
  label: string;
  checked?: boolean;
  extra?: string;
}

interface CommandPaletteProps {
  placeholder: string;
  items: PaletteItem[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onSubmitNew?: (value: string) => void;
  header?: React.ReactNode;
}

const CommandPalette = ({
  placeholder,
  items,
  onSelect,
  onClose,
  onSubmitNew,
  header,
}: CommandPaletteProps) => {
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = query
    ? items.filter((item) =>
        item.label.toLowerCase().includes(query.toLowerCase()),
      )
    : items;

  const clampedIndex = Math.min(
    highlightedIndex,
    Math.max(filtered.length - 1, 0),
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          setHighlightedIndex((i) => Math.min(i + 1, filtered.length - 1));
          break;
        case "ArrowUp":
          e.preventDefault();
          setHighlightedIndex((i) => Math.max(i - 1, 0));
          break;
        case "Enter": {
          e.preventDefault();
          if (filtered[clampedIndex]) {
            onSelect(filtered[clampedIndex].id);
          } else if (onSubmitNew && query.trim()) {
            onSubmitNew(query.trim());
            setQuery("");
          }
          break;
        }
        case "Escape":
          e.preventDefault();
          /*
           * Escape here means "close the palette", nothing more. Without
           * this it bubbles on to PhotoGrid's window listener, which (once
           * the close has re-rendered it with no palette open) reads it as
           * "clear selection" and drops the user's selected photos.
           */
          e.stopPropagation();
          onClose();
          break;
      }
    },
    [filtered, clampedIndex, onSelect, onSubmitNew, onClose, query],
  );

  useEffect(() => {
    const el = listRef.current?.children[clampedIndex] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex]);

  return (
    <div
      className="fixed inset-0 bg-background/60 backdrop-blur-sm z-50 flex items-center justify-center"
      onClick={onClose}
    >
      <div
        className="w-[480px] max-h-[60vh] flex flex-col rounded-xl bg-popover text-popover-foreground border border-border shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {header && (
          <div className="px-4 pt-4 pb-2 border-b border-border">{header}</div>
        )}
        <div className="px-3 py-2 border-b border-border">
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlightedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            className="w-full bg-transparent text-foreground placeholder:text-muted-foreground text-sm outline-none"
          />
        </div>
        <div ref={listRef} className="overflow-y-auto flex-1">
          {filtered.length === 0 && onSubmitNew && query.trim() ? (
            <div className="px-4 py-2 text-sm text-muted-foreground">
              Press Enter to add{" "}
              <span className="text-foreground font-medium">
                "{query.trim()}"
              </span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-4 py-3 text-sm text-muted-foreground">
              No results
            </div>
          ) : (
            filtered.map((item, i) => (
              <button
                key={item.id}
                onClick={() => onSelect(item.id)}
                className={cn(
                  "w-full flex items-center gap-3 px-4 py-2 text-sm text-left transition-colors cursor-default",
                  i === clampedIndex
                    ? "bg-accent text-accent-foreground"
                    : "text-foreground hover:bg-muted",
                )}
              >
                <span
                  className={cn(
                    "w-4 h-4 flex items-center justify-center text-xs shrink-0",
                    i === clampedIndex
                      ? "text-accent-foreground"
                      : item.checked
                        ? "text-accent"
                        : "text-muted-foreground",
                  )}
                >
                  {item.checked ? "✓" : "·"}
                </span>
                <span className="flex-1">{item.label}</span>
                {item.extra && (
                  <span className="text-muted-foreground text-xs">
                    {item.extra}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

export default CommandPalette;
