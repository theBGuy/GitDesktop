import { useQuery } from "@tanstack/react-query";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useId, useState } from "react";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  notInWorkingTree,
  openWorkingFileAction,
  revealWorkingPath,
  runOpenWorkingFile,
  workingFilePath,
} from "@/features/repository/open-changed-file";
import { copyText } from "@/lib/clipboard";
import { suppressContextMenu } from "@/lib/context-menu";
import { workingPathKindOptions } from "@/lib/git/queries";
import { isWindows } from "@/lib/hotkeys/binding";
import { useSettings } from "@/lib/settings/queries";
import { useRepoVisitKey, useRepoVisitReset } from "@/lib/stores/repo-visit";
import { BlameDialog } from "./BlameDialog";
import { FileHistoryDialog } from "./FileHistoryDialog";

/**
 * Wraps a file-row list with a right-click menu offering **View file history…**,
 * **Blame…**, the two copy items and, for a diff of the checked-out branch, the
 * items that act on today's file, plus the two dialogs the first two open. One
 * shared component so the commit drill-ins, PR Files pane, and Compare list don't
 * each duplicate the menu + dialog wiring.
 *
 * The rows must carry `data-path={file.path}`; the capture-phase handler resolves
 * which one was hit before the menu opens. Right-clicking blank space (no
 * `data-path` under the cursor) opens no menu — same as ChangesPanel falling back
 * to its global target, but here there's simply nothing to show.
 *
 * `blameRev` pins Blame at that revision (a commit sha or a branch name): the
 * dialog blames the file *as of* that rev and titles it `@ <rev>`. The one at the
 * right-click counts; when there is none then, the Blame item is hidden — a
 * worktree blame on these historical surfaces would show the wrong (current)
 * content.
 *
 * Composition: the list's existing scroll-inner container is re-created here via
 * the `render` prop of `ContextMenuTrigger`, so callers hand over the container's
 * props (`className`, `onKeyDown`) and their rows as `children`. That keeps each
 * surface's arrow-key navigation (`onKeyDown`) intact on the same element.
 */
export function FileRowActions({
  repoPath,
  blameRev,
  workingTree = false,
  rowsOf,
  className,
  onKeyDown,
  children,
}: {
  repoPath: string;
  /** Revision to pin Blame at (commit sha or branch). Omit to hide Blame. */
  blameRev?: string;
  /** The diff's branch is the one checked out here, so today's file at this
   *  path is that branch's file. True shows the working-tree group; false or
   *  omitted leaves it out. One that turns true under an open menu waits for the
   *  next: added items would move the ones under the pointer. */
  workingTree?: boolean;
  /** Names the diff the rows list; undefined while they are still another's.
   *  The working-tree group shows only for a row clicked under this same name,
   *  so a menu that outlives its list never offers today's file at an old
   *  list's path; its history, blame and copy items keep working. */
  rowsOf?: string;
  /** Passed to the wrapped container element. */
  className?: string;
  /** The list's arrow-key handler — preserved on the container. */
  onKeyDown?: (e: KeyboardEvent) => void;
  /** The file rows (each carrying `data-path`). */
  children: ReactNode;
}) {
  // The row under the cursor when the menu opened, or null for blank space.
  const [menuTarget, setMenuTarget] = useState<{
    path: string;
    rowsOf: string | undefined;
    workingTree: boolean;
    /** The revision Blame opens at; without one the item is hidden. A later one
     *  waits for the next menu, as `workingTree` does. */
    blameRev: string | undefined;
  } | null>(null);
  const [historyPath, setHistoryPath] = useState<string | null>(null);
  const [blame, setBlame] = useState<{ path: string; rev: string } | null>(
    null,
  );
  const visitKey = useRepoVisitKey(repoPath);
  useRepoVisitReset(repoPath, () => {
    setMenuTarget(null);
    setHistoryPath(null);
    setBlame(null);
  });

  // Capture phase, so it runs before the menu opens and records the hit row.
  function handleContextMenu(e: MouseEvent) {
    const path = (e.target as HTMLElement)
      .closest("[data-path]")
      ?.getAttribute("data-path");
    if (!path) {
      setMenuTarget(null);
      suppressContextMenu(e);
      return;
    }
    setMenuTarget({ path, rowsOf, workingTree, blameRev });
  }

  const menuPath = menuTarget?.path;
  const menuRev = menuTarget?.blameRev;
  const showWorkingTree =
    workingTree &&
    menuTarget?.workingTree === true &&
    rowsOf !== undefined &&
    menuTarget.rowsOf === rowsOf;

  return (
    <>
      {/* Keyed so a new repository visit remounts it closed: clearing the
          target under an open menu would leave Base UI's popup empty. */}
      <ContextMenu key={visitKey}>
        <ContextMenuTrigger
          render={
            <div
              className={className}
              onKeyDown={onKeyDown}
              onContextMenuCapture={handleContextMenu}
            />
          }
        >
          {children}
        </ContextMenuTrigger>
        {menuPath && (
          <ContextMenuContent className="min-w-56">
            <ContextMenuItem onClick={() => setHistoryPath(menuPath)}>
              View file history…
            </ContextMenuItem>
            {menuRev && (
              <ContextMenuItem
                onClick={() => setBlame({ path: menuPath, rev: menuRev })}
              >
                Blame…
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              onClick={() =>
                copyText(
                  workingFilePath(repoPath, menuPath, isWindows),
                  "Path copied",
                )
              }
            >
              Copy file path
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => copyText(menuPath, "Relative path copied")}
            >
              Copy relative file path
            </ContextMenuItem>
            {showWorkingTree && (
              <>
                <ContextMenuSeparator />
                <WorkingTreeItems repoPath={repoPath} relPath={menuPath} />
              </>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>

      {historyPath && (
        <FileHistoryDialog
          repoPath={repoPath}
          path={historyPath}
          open
          onOpenChange={(o) => {
            if (!o) setHistoryPath(null);
          }}
        />
      )}
      {blame && (
        <BlameDialog
          repoPath={repoPath}
          path={blame.path}
          rev={blame.rev}
          open
          onOpenChange={(o) => {
            if (!o) setBlame(null);
          }}
        />
      )}
    </>
  );
}

/** The items that act on today's file. Mounted with the open menu, so its disk
 *  check runs per open. That check only labels and holds: the path comes from
 *  someone's commit, so every click checks again before it opens anything. */
function WorkingTreeItems({
  repoPath,
  relPath,
}: {
  repoPath: string;
  relPath: string;
}) {
  const labelId = useId();
  const read = useQuery(workingPathKindOptions(repoPath, relPath));
  const kind = read.isError ? undefined : read.data;
  const settings = useSettings();
  const editorPath = (settings.data?.externalEditor ?? "").trim();
  const editorName =
    (settings.data?.externalEditorName ?? "").trim() || "editor";
  const missing = kind === "missing";
  // A link is never followed, so like a folder it only has a place to show.
  const opens = kind !== "dir" && kind !== "symlink";
  const held = {
    className: MENU_HELD_ROW_CLASS,
    disabled: missing,
    "aria-describedby": missing ? labelId : undefined,
  };
  const openVia = (via: "editor" | "default") =>
    void runOpenWorkingFile(
      openWorkingFileAction({
        relPath,
        repoPath,
        editorPath,
        windows: isWindows,
        via,
      }),
      repoPath,
      notInWorkingTree,
      "refuse",
    );
  return (
    <ContextMenuGroup>
      <ContextMenuLabel id={labelId}>
        {missing ? "Not in your working tree" : "In your working tree"}
      </ContextMenuLabel>
      <ContextMenuItem
        {...held}
        onClick={() =>
          void revealWorkingPath({ relPath, repoPath, windows: isWindows })
        }
      >
        Show in Explorer
      </ContextMenuItem>
      {opens && editorPath && (
        <ContextMenuItem {...held} onClick={() => openVia("editor")}>
          Open in {editorName}
        </ContextMenuItem>
      )}
      {opens && (
        <ContextMenuItem {...held} onClick={() => openVia("default")}>
          Open with default program
        </ContextMenuItem>
      )}
    </ContextMenuGroup>
  );
}
