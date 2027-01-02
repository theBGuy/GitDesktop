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
import type { ViewOffer } from "@/features/files/view-offer";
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
import type { FileRowDialog } from "./use-file-row-dialogs";

/** Why a held View file has no version yet: a disabled menu item can't carry a
 *  tooltip, so the reason rides its label. */
const VIEW_HELD_HINT: Record<
  Extract<ViewOffer, { kind: "held" }>["why"],
  string
> = {
  loading: " (still loading)",
  offline: " (you're offline)",
  unknown: " (version not known)",
};

/**
 * Wraps a file-row list with a right-click menu offering **View file**, **View
 * file history…**, **Blame…**, the two copy items and, for a diff of the
 * checked-out branch, the items that act on today's file. One shared component so
 * the commit drill-ins, PR Files pane, and Compare list don't each duplicate the
 * menu wiring. The first three open their dialog through `openDialog`, in the
 * view, since the rail this list sits in can go while the dialog is open.
 *
 * The rows must carry `data-path={file.path}`; the capture-phase handler resolves
 * which one was hit before the menu opens. Right-clicking blank space (no
 * `data-path` under the cursor) opens no menu — same as ChangesPanel falling back
 * to its global target, but here there's simply nothing to show.
 *
 * `blameRev` pins Blame at that revision (a commit id or a branch's full ref): the
 * dialog blames the file *as of* that rev and its title shows the rev's short name.
 * The one at the right-click counts; when there is none then, the Blame item is
 * hidden — a worktree blame on these historical surfaces would show the wrong
 * (current) content.
 *
 * `view` is the version **View file** opens. A ready one counts as of the
 * right-click; a held one shows the item disabled with its reason, and gives way
 * to the list's current offer while the rows are still the clicked diff's.
 *
 * Composition: the list's existing scroll-inner container is re-created here via
 * the `render` prop of `ContextMenuTrigger`, so callers hand over the container's
 * props (`className`, `onKeyDown`) and their rows as `children`. That keeps each
 * surface's arrow-key navigation (`onKeyDown`) intact on the same element.
 */
export function FileRowActions({
  repoPath,
  openDialog,
  view,
  blameRev,
  workingTree = false,
  rowsOf,
  className,
  onKeyDown,
  children,
}: {
  repoPath: string;
  /** `open` of the view's `useFileRowDialogs`. */
  openDialog: (dialog: FileRowDialog) => void;
  /** The version View file opens, or why it is held. Omit to hide the item. */
  view?: ViewOffer;
  /** Revision to pin Blame at (a commit id or a branch's full ref). Omit to hide Blame. */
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
    row: Element;
    rowsOf: string | undefined;
    workingTree: boolean;
    /** The revision Blame opens at; without one the item is hidden. A later one
     *  waits for the next menu, as `workingTree` does. */
    blameRev: string | undefined;
    /** What View file was offered; one that appears later waits for the next menu. */
    view: ViewOffer | undefined;
  } | null>(null);
  const visitKey = useRepoVisitKey(repoPath);
  useRepoVisitReset(repoPath, () => setMenuTarget(null));

  // Capture phase, so it runs before the menu opens and records the hit row.
  function handleContextMenu(e: MouseEvent) {
    const row = (e.target as HTMLElement).closest("[data-path]");
    const path = row?.getAttribute("data-path");
    if (!row || !path) {
      setMenuTarget(null);
      suppressContextMenu(e);
      return;
    }
    setMenuTarget({ path, row, rowsOf, workingTree, blameRev, view });
  }

  const menuPath = menuTarget?.path;
  const at = menuTarget && { path: menuTarget.path, row: menuTarget.row };
  const menuRev = menuTarget?.blameRev;
  const sameRows = rowsOf !== undefined && menuTarget?.rowsOf === rowsOf;
  const showWorkingTree =
    workingTree && menuTarget?.workingTree === true && sameRows;
  const clickedOffer = menuTarget?.view;
  const offer =
    clickedOffer?.kind === "held" && sameRows && view ? view : clickedOffer;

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
        {at && menuPath && (
          <ContextMenuContent className="min-w-56">
            {offer && (
              <ContextMenuItem
                className={MENU_HELD_ROW_CLASS}
                disabled={offer.kind === "held"}
                onClick={() => {
                  if (offer.kind === "ready")
                    openDialog({ ...at, kind: "view", version: offer.version });
                }}
              >
                View file
                {offer.kind === "held" ? VIEW_HELD_HINT[offer.why] : ""}
              </ContextMenuItem>
            )}
            <ContextMenuItem
              onClick={() => openDialog({ ...at, kind: "history" })}
            >
              View file history…
            </ContextMenuItem>
            {menuRev && (
              <ContextMenuItem
                onClick={() =>
                  openDialog({ ...at, kind: "blame", rev: menuRev })
                }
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
