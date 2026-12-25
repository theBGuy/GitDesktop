import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useState,
} from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { BlameDialog } from "@/features/history/BlameDialog";
import { FileHistoryDialog } from "@/features/history/FileHistoryDialog";
import { copyText } from "@/lib/clipboard";
import { suppressContextMenu } from "@/lib/context-menu";
import type { RangeFile } from "@/lib/git/types";
import { useOpenFile } from "@/lib/use-open-file";
import type { RangeView } from "./scopes";

/** A look at one file's past, at the folder and the state its menu was opened on. */
export type FileLookup =
  | { kind: "history"; dir: string; path: string }
  | { kind: "blame"; dir: string; path: string; rev: string };

export function FileLookupDialog({
  lookup,
  onClose,
}: {
  lookup: FileLookup;
  onClose: () => void;
}) {
  const shared = {
    repoPath: lookup.dir,
    path: lookup.path,
    open: true,
    onOpenChange: (open: boolean) => {
      if (!open) onClose();
    },
  };
  return lookup.kind === "history" ? (
    <FileHistoryDialog {...shared} />
  ) : (
    <BlameDialog {...shared} rev={lookup.rev} />
  );
}

/** The file rows with one menu for all of them, by right-click or the Menu key. */
export function FileMenu({
  view: { dir, from, to },
  files,
  canOpen,
  onKeyDown,
  onLookUp,
  children,
}: {
  view: RangeView;
  files: readonly RangeFile[];
  /** The session still has the folder the files are in. */
  canOpen: boolean;
  onKeyDown: (e: KeyboardEvent) => void;
  /** Its dialog is the pane's: the rows can all go while it is open. */
  onLookUp: (lookup: FileLookup) => void;
  children: ReactNode;
}) {
  const [path, setPath] = useState<string | null>(null);
  const openFile = useOpenFile();
  const deleted = files.some(
    (file) => file.path === path && file.kind === "deleted",
  );
  // A deleted file has no lines at `to` any more.
  const blamed = deleted ? from : to;
  const onContextMenu = (e: MouseEvent) => {
    const row = (e.target as Element).closest("[data-path]");
    setPath(row?.getAttribute("data-path") ?? null);
    if (!row) suppressContextMenu(e);
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            role="group"
            aria-label="Changed files"
            onKeyDown={onKeyDown}
            onContextMenuCapture={onContextMenu}
          />
        }
      >
        {children}
      </ContextMenuTrigger>
      {path === null ? null : (
        <ContextMenuContent className="min-w-52">
          {canOpen ? (
            <ContextMenuItem
              disabled={deleted}
              onClick={() => openFile(dir, path)}
            >
              {deleted ? "Open file (deleted)" : "Open file"}
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem
            onClick={() => onLookUp({ kind: "history", dir, path })}
          >
            View file history…
          </ContextMenuItem>
          {to === null || blamed === null ? null : (
            <ContextMenuItem
              onClick={() =>
                onLookUp({ kind: "blame", dir, path, rev: blamed })
              }
            >
              Blame…
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={() => void copyText(path, "Path copied")}>
            Copy path
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}
