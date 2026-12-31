import { useId } from "react";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { PathText } from "@/components/path-text";
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { copyText } from "@/lib/clipboard";
import { revealInExplorer } from "@/lib/git/api";
import {
  aiExcludePatternLinesForPath,
  globLiteralPath,
  literalPathspec,
} from "@/lib/git/glob";
import { reservedDeviceName } from "@/lib/git/reserved-device-name";
import type { FileEntry } from "@/lib/git/types";
import { isWindows } from "@/lib/hotkeys/binding";
import {
  useAiEnabled,
  useReviewConfigured,
  useSettings,
} from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";
import { canUntrack, isConflictedEntry } from "./bulk-row-targets";
import {
  embeddedRepoStaysOutOfStash,
  staysOutOfStash,
  submoduleStaysOutOfStash,
} from "./changes-confirm-copy";
import {
  fileMenuOpens,
  hintSlots,
  openChangedFileAction,
  runOpenChangedFile,
} from "./open-changed-file";
import {
  repoReplacedFile,
  submoduleDiscardBlocked,
  submoduleFileOnDisk,
  submoduleStageBlocked,
} from "./submodule-row";

/** What the one shared context menu acts on, set on right-click. */
export type MenuTarget =
  | { kind: "row"; entry: FileEntry; staged: boolean }
  | {
      kind: "folder";
      section: "staged" | "unstaged";
      /** Repo-relative directory path, "/"-separated. */
      path: string;
      /** The repository the right-click landed in. */
      repo: string;
    }
  | { kind: "global" }
  | null;

/** A right-clicked folder's counts, resolved by the parent from its live lists
 *  at every render (the menu stays open across polls). */
export interface FolderMenuCounts {
  /** Files shown under the folder in its section: the row's "(N)". */
  fileCount: number;
  /** Of those, the ones staging can reach (Changes section only). */
  stageableCount: number;
  /** Stage's label when `stageableCount` is 0, naming why. */
  noneStageableLabel: string;
  /** Same-side files under the folder that the filter hides. */
  hiddenCount: number;
  /** Shown files that are conflicted: Discard leaves them alone. */
  conflictedCount: number;
  /** Shown submodule rows Discard leaves alone (nothing it could restore). */
  discardBlockedCount: number;
  /** Shown files a Stash takes: untracked Windows-reserved names stay behind. */
  stashableCount: number;
}

/** Callbacks the menu items invoke — all owned by the parent ChangesPanel so the
 *  menu stays presentational (selection mutations, confirm-dialog scopes, etc.). */
export interface ChangesMenuActions {
  discardAll: () => void;
  stashAll: () => void;
  stageFolder: () => void;
  unstageFolder: () => void;
  discardFolder: () => void;
  stashFolder: () => void;
  stageSelected: () => void;
  unstageSelected: () => void;
  discardSelected: () => void;
  stashSelected: () => void;
  ignoreSelected: () => void;
  untrackSelected: () => void;
  toggle: (entry: FileEntry, staged: boolean) => void;
  resolveWithAi: (path: string) => void;
  discardFile: (entry: FileEntry) => void;
  stashFile: (entry: FileEntry, staged: boolean) => void;
  /** Opens the working tree's file; `hasHistory` is false for a new file,
   *  which no commit holds yet. */
  viewFile: (path: string, hasHistory: boolean) => void;
  viewHistory: (path: string) => void;
  blame: (path: string) => void;
  // The three below take what git gets and, separately, what the user reads: a
  // concrete path is glob-escaped while `label` stays the plain path. A
  // deliberate glob (`*.log`) is identical in both.
  /** `pattern` is a gitignore line — glob-escape a concrete path. */
  ignore: (pattern: string, label: string) => void;
  /** `pathspec` reaches `git rm --cached` as given, so a concrete path must
   *  arrive through `literalPathspec` or it removes its glob-siblings too. */
  untrack: (pathspec: string, ignorePattern: string, label: string) => void;
  /** AI-ignore LINES for a concrete path — build them with
   *  `aiExcludePatternLinesForPath`, which glob-escapes and adds the
   *  `/`-separated twin a `\`-holding path needs to be hidden on Windows. */
  aiExclude: (patterns: string[], label: string) => void;
  aiExcludeSelected: () => void;
  /** The function useOpenSubmoduleAsRepo returns. */
  openSubmodule: (subPath: string) => Promise<boolean>;
}

/** A disabled menu item can't carry a tooltip, so the reason rides its label. */
const RESERVED_HINT = " (Windows-reserved name)";
/** Git refuses every path stash while any file is conflicted. */
const CONFLICT_HINT = " (resolve conflicts first)";
/** A submodule whose commit hasn't moved: `git add` records nothing. */
const SUBMODULE_STAGE_HINT = " (commit inside the submodule first)";
/** Why Discard is off on a submodule row, by its unstaged kind. */
const DISCARD_BLOCKED_HINT: Partial<Record<string, string>> = {
  modified: " (open the submodule to discard)",
  typechange: " (not available when a submodule and a file swap places)",
};
/** Why Stash is off on a row `submoduleStaysOutOfStash` names: only changes
 *  inside a submodule stash there; a pointer, an addition or a deletion can't. */
const SUBMODULE_INSIDE_STASH_HINT = " (open the submodule to stash)";
const SUBMODULE_COMMIT_STASH_HINT = " (a submodule's commit can't be stashed)";
/** An untracked folder holding its own repository: a stash saves none of it. */
const EMBEDDED_STASH_HINT = " (an embedded repository can't be stashed)";
/** A selection or folder Stash when none of its files can go: the menu holds
 *  counts, not rows, so the label names every cause. */
const NOTHING_TO_STASH_LABEL =
  "Nothing to stash (submodules, embedded repositories and reserved names stay out of a stash)";

/** A Stash label counts the files that go: untracked Windows-reserved names,
 *  embedded repositories and the submodule rows git stash doesn't save stay
 *  behind, so a target holding any takes the "N of M" form, like Stage. */
function stashLabel(stashable: number, total: number): string {
  return stashable === total
    ? `Stash ${total} change${total === 1 ? "" : "s"}…`
    : `Stash ${stashable} of ${total} changes…`;
}

/** "src/lib/x.ts" -> ["src/lib", "src"] (closest folder first). */
function ancestorFolders(path: string): string[] {
  const folders: string[] = [];
  let current = path;
  for (;;) {
    const slash = current.lastIndexOf("/");
    if (slash === -1) break;
    current = current.slice(0, slash);
    folders.push(current);
  }
  return folders;
}

/**
 * The shared context menu's items, chosen from whatever was right-clicked: the
 * whole tree (header / blank space), a multi-selection, or a single file. Lives
 * in one always-mounted `<ContextMenuContent>`; the parent records the target on
 * right-click (capture phase) and hands it down here.
 */
export function ChangesContextMenuItems({
  target,
  repoPath,
  inSelection,
  rowCount,
  stagedRowCount,
  unstagedRowCount,
  stageableCount,
  noneStageableLabel,
  pathCount,
  stashablePathCount,
  untrackedPaths,
  trackedPathCount,
  discardableCount,
  anyConflicted,
  discardAllHint,
  folderCounts,
  actions,
}: {
  target: MenuTarget;
  repoPath: string;
  /** Whether the right-clicked row is part of the active multi-selection. */
  inSelection: boolean;
  /** Selected rows that still resolve to a change; above 1 opens the bulk menu. */
  rowCount: number;
  /** Selected staged rows (Unstage). */
  stagedRowCount: number;
  /** Selected unstaged rows (Stage, Discard). */
  unstagedRowCount: number;
  /** Selected unstaged rows staging can actually reach: minus the
   *  Windows-reserved device names `git add` refuses and the submodules
   *  with nothing to stage. */
  stageableCount: number;
  /** Stage's label when `stageableCount` is 0, naming why. */
  noneStageableLabel: string;
  /** Distinct selected files (Stash, Ignore, Exclude from AI act per file). */
  pathCount: number;
  /** Of those, the ones a Stash takes: minus untracked Windows-reserved names,
   *  embedded repositories and the submodule rows a path stash doesn't save. */
  stashablePathCount: number;
  /** The panel's `untrackedPathsOf` its live entries: a staged submodule
   *  deletion whose path holds an untracked file stashes with it. */
  untrackedPaths: ReadonlySet<string>;
  /** Distinct selected files `canUntrack` accepts (Untrack). */
  trackedPathCount: number;
  /** Selected unstaged rows Discard sends: minus the conflicted ones and the
   *  submodule rows it can't restore. */
  discardableCount: number;
  /** Whether any file in the repository is conflicted; every Stash item
   *  disables while one is. */
  anyConflicted: boolean;
  /** Why Discard all is held, as its label's hint; empty while it is free. */
  discardAllHint: string;
  /** The folder target's counts; null for any other target. */
  folderCounts: FolderMenuCounts | null;
  actions: ChangesMenuActions;
}) {
  const settings = useSettings();
  const aiEnabled = useAiEnabled();
  const reviewConfigured = useReviewConfigured();
  const noteId = useId();
  const editorPath = (settings.data?.externalEditor ?? "").trim();
  const editorName =
    (settings.data?.externalEditorName ?? "").trim() || "editor";
  const onError = (e: unknown) => toastError(e);
  // Build the absolute path with the OS-native separator: git emits "/" in
  // entry.path, but reveal/open/copy expect "\" on Windows and "/" elsewhere.
  const sep = isWindows ? "\\" : "/";
  const absoluteOf = (path: string) =>
    `${repoPath}${sep}${path.replaceAll("/", sep)}`;

  if (!target) return null;
  if (target.kind === "folder") {
    const staged = target.section === "staged";
    const files = folderCounts?.fileCount ?? 0;
    const stageable = folderCounts?.stageableCount ?? 0;
    const stashable = folderCounts?.stashableCount ?? 0;
    const hidden = folderCounts?.hiddenCount ?? 0;
    const discardable = staged
      ? 0
      : files -
        (folderCounts?.conflictedCount ?? 0) -
        (folderCounts?.discardBlockedCount ?? 0);
    const plural = files === 1 ? "" : "s";
    const verb = staged ? "unstage" : "stage";
    let label: string;
    if (files === 0 && hidden > 0) label = `No visible files to ${verb}`;
    else if (files === 0) label = `Nothing to ${verb} in this folder`;
    else if (staged) label = `Unstage ${files} file${plural}`;
    else if (stageable === 0) label = folderCounts?.noneStageableLabel ?? "";
    else if (stageable < files) label = `Stage ${stageable} of ${files} files`;
    else label = `Stage ${files} file${plural}`;
    const absoluteFolder = absoluteOf(target.path);
    return (
      <>
        {/* Base UI's GroupLabel must sit inside a group, which it names for
            assistive tech. The label's max width makes PathText truncate
            instead of widening the menu. */}
        <ContextMenuGroup>
          <ContextMenuLabel className="max-w-64">
            <PathText path={target.path} />
          </ContextMenuLabel>
          <ContextMenuItem
            className={MENU_HELD_ROW_CLASS}
            disabled={files === 0 || (!staged && stageable === 0)}
            aria-describedby={hidden > 0 ? noteId : undefined}
            onClick={staged ? actions.unstageFolder : actions.stageFolder}
          >
            {label}
          </ContextMenuItem>
          {discardable > 0 && (
            <ContextMenuItem
              aria-describedby={hidden > 0 ? noteId : undefined}
              onClick={actions.discardFolder}
            >
              {discardable === files
                ? `Discard ${discardable} change${discardable === 1 ? "" : "s"}…`
                : `Discard ${discardable} of ${files} changes…`}
            </ContextMenuItem>
          )}
          {files > 0 && (
            <ContextMenuItem
              className={MENU_HELD_ROW_CLASS}
              disabled={anyConflicted || stashable === 0}
              aria-describedby={hidden > 0 ? noteId : undefined}
              onClick={actions.stashFolder}
            >
              {stashable === 0
                ? NOTHING_TO_STASH_LABEL
                : `${stashLabel(stashable, files)}${anyConflicted ? CONFLICT_HINT : ""}`}
            </ContextMenuItem>
          )}
          {hidden > 0 && (
            <div
              id={noteId}
              className="max-w-64 px-2 pb-1.5 text-xs text-muted-foreground"
            >
              {files === 0
                ? `${hidden} file${hidden === 1 ? " here is" : "s here are"} hidden by the filter.`
                : `${hidden} more ${hidden === 1 ? "is" : "are"} hidden by the filter and ${hidden === 1 ? "is" : "are"} left alone.`}
            </div>
          )}
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuItem
          onClick={() => copyText(absoluteFolder, "Path copied")}
        >
          Copy folder path
        </ContextMenuItem>
        <ContextMenuItem
          onClick={() => copyText(target.path, "Relative path copied")}
        >
          Copy relative folder path
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onClick={() => revealInExplorer(absoluteFolder).catch(onError)}
        >
          Show in Explorer
        </ContextMenuItem>
      </>
    );
  }
  if (target.kind === "global") {
    return (
      <>
        <ContextMenuItem
          className={MENU_HELD_ROW_CLASS}
          disabled={discardAllHint !== ""}
          onClick={actions.discardAll}
        >
          Discard all changes…
          {discardAllHint}
        </ContextMenuItem>
        <ContextMenuItem
          className={MENU_HELD_ROW_CLASS}
          disabled={anyConflicted}
          onClick={actions.stashAll}
        >
          Stash all changes…
          {anyConflicted ? CONFLICT_HINT : ""}
        </ContextMenuItem>
      </>
    );
  }
  const { entry, staged } = target;
  if (inSelection && rowCount > 1) {
    // Each item counts the selected rows (or files) it acts on and hides at
    // zero; the clicked side's verb leads. Stage and Stash stay visible but
    // disabled when nothing selected can go (reserved names, submodules), their
    // labels naming why.
    const unstageItem = stagedRowCount > 0 && (
      <ContextMenuItem onClick={actions.unstageSelected}>
        {`Unstage ${stagedRowCount} file${stagedRowCount === 1 ? "" : "s"}`}
      </ContextMenuItem>
    );
    const stageItem = unstagedRowCount > 0 && (
      <ContextMenuItem
        className={MENU_HELD_ROW_CLASS}
        disabled={stageableCount === 0}
        onClick={actions.stageSelected}
      >
        {stageableCount === 0
          ? noneStageableLabel
          : stageableCount < unstagedRowCount
            ? `Stage ${stageableCount} of ${unstagedRowCount} files`
            : `Stage ${stageableCount} file${stageableCount === 1 ? "" : "s"}`}
      </ContextMenuItem>
    );
    return (
      <>
        {staged ? unstageItem : stageItem}
        {staged ? stageItem : unstageItem}
        {discardableCount > 0 && (
          <ContextMenuItem onClick={actions.discardSelected}>
            {discardableCount === unstagedRowCount
              ? `Discard ${discardableCount} change${discardableCount === 1 ? "" : "s"}…`
              : `Discard ${discardableCount} of ${unstagedRowCount} changes…`}
          </ContextMenuItem>
        )}
        {pathCount > 0 && (
          <ContextMenuItem
            className={MENU_HELD_ROW_CLASS}
            disabled={anyConflicted || stashablePathCount === 0}
            onClick={actions.stashSelected}
          >
            {stashablePathCount === 0
              ? NOTHING_TO_STASH_LABEL
              : `${stashLabel(stashablePathCount, pathCount)}${anyConflicted ? CONFLICT_HINT : ""}`}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={actions.ignoreSelected}>
          {`Ignore ${pathCount} file${pathCount === 1 ? "" : "s"} (add to .gitignore)`}
        </ContextMenuItem>
        {trackedPathCount > 0 && (
          <ContextMenuItem onClick={actions.untrackSelected}>
            {`Untrack ${trackedPathCount} file${trackedPathCount === 1 ? "" : "s"} (keep on disk)`}
          </ContextMenuItem>
        )}
        {aiEnabled && (
          <ContextMenuItem onClick={actions.aiExcludeSelected}>
            {`Exclude ${pathCount} file${pathCount === 1 ? "" : "s"} from AI (add to .gitdesktop/aiignore)`}
          </ContextMenuItem>
        )}
      </>
    );
  }
  const absolutePath = absoluteOf(entry.path);
  const folders = ancestorFolders(entry.path);
  const dot = entry.path.lastIndexOf(".");
  const extension =
    dot > entry.path.lastIndexOf("/") + 1 ? entry.path.slice(dot + 1) : null;
  // `*.` is a deliberate glob, but the extension after it is path-derived and can
  // hold a metacharacter of its own (`a.ts[x]`), which would widen the match.
  const extensionPattern = extension && `*.${globLiteralPath(extension)}`;
  const untrackable = canUntrack(entry);
  // A staged deletion has no index entry to untrack, but HEAD still holds its
  // history.
  const hasHistory = untrackable || entry.staged === "deleted";
  // A folder (`sub/`) or a submodule has no text; a file in a submodule's place does.
  const viewable =
    !entry.path.endsWith("/") &&
    (entry.submodule === undefined || submoduleFileOnDisk(entry));
  // Only staging reads the working-tree file, so only it hits the device.
  // A reserved name outranks the submodule reason, as on the row.
  let stageHint = "";
  if (!staged && reservedDeviceName(entry.path) !== null)
    stageHint = RESERVED_HINT;
  else if (submoduleStageBlocked(entry, staged))
    stageHint = SUBMODULE_STAGE_HINT;
  const discardHint = DISCARD_BLOCKED_HINT[entry.unstaged ?? "none"] ?? "";
  const discardBlocked = submoduleDiscardBlocked(entry);
  // The stash leaves this row in place, so stashing it alone would stash
  // nothing. The reserved name outranks the others and the submodule outranks
  // the conflicts: resolving them wouldn't make this row stashable.
  let stashHint = "";
  if (staysOutOfStash(entry)) stashHint = RESERVED_HINT;
  else if (embeddedRepoStaysOutOfStash(entry)) stashHint = EMBEDDED_STASH_HINT;
  // Files changed inside stash from the submodule, whether or not its commit
  // moved; a pointer, an addition or a deletion alone has nothing to stash. A
  // typechange record carries no inner flags, so a repository that replaced a
  // file always gets the inside hint: its own changes stash from inside it.
  else if (submoduleStaysOutOfStash(entry, untrackedPaths))
    stashHint =
      repoReplacedFile(entry) ||
      (entry.unstaged === "modified" &&
        (entry.submodule?.trackedModified || entry.submodule?.untracked))
        ? SUBMODULE_INSIDE_STASH_HINT
        : SUBMODULE_COMMIT_STASH_HINT;
  const stashBlocked = stashHint !== "";
  if (!stashBlocked && anyConflicted) stashHint = CONFLICT_HINT;
  // The double-click's decision: a worktree deletion, a submodule row and an
  // untracked folder row offer no file Open items, and the item a double-click
  // runs carries the hint.
  const openInput = { entry, repoPath, editorPath, windows: isWindows };
  const action = openChangedFileAction(openInput);
  const { showFileOpens, hintOn } = fileMenuOpens(action);
  const slots = hintSlots(hintOn);
  // A pointer gesture, not a key: kept out of the item's accessible name.
  const doubleClickHint = (
    <ContextMenuShortcut aria-hidden className="tracking-normal">
      Double-click
    </ContextMenuShortcut>
  );
  return (
    <>
      {isConflictedEntry(entry) && aiEnabled && reviewConfigured && (
        <>
          <ContextMenuItem onClick={() => actions.resolveWithAi(entry.path)}>
            Resolve with AI…
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      <ContextMenuItem
        disabled={stageHint !== ""}
        onClick={() => actions.toggle(entry, staged)}
      >
        {staged ? "Unstage file" : "Stage file"}
        {stageHint}
      </ContextMenuItem>
      {!staged && (
        <ContextMenuItem
          disabled={discardBlocked}
          onClick={() => actions.discardFile(entry)}
        >
          Discard changes…
          {discardBlocked ? discardHint : ""}
        </ContextMenuItem>
      )}
      <ContextMenuItem
        className={MENU_HELD_ROW_CLASS}
        disabled={anyConflicted || stashBlocked}
        onClick={() => actions.stashFile(entry, staged)}
      >
        Stash change…
        {stashHint}
      </ContextMenuItem>
      {(viewable || hasHistory) && <ContextMenuSeparator />}
      {viewable && (
        <ContextMenuItem
          onClick={() => actions.viewFile(entry.path, hasHistory)}
        >
          View file
        </ContextMenuItem>
      )}
      {hasHistory && (
        <>
          <ContextMenuItem onClick={() => actions.viewHistory(entry.path)}>
            View file history…
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.blame(entry.path)}>
            Blame…
          </ContextMenuItem>
        </>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem
        onClick={() =>
          actions.ignore(`/${globLiteralPath(entry.path)}`, `/${entry.path}`)
        }
      >
        Ignore file (add to .gitignore)
      </ContextMenuItem>
      {folders.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            Ignore folder (add to .gitignore)
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {folders.map((folder) => (
              <ContextMenuItem
                key={folder}
                onClick={() =>
                  actions.ignore(`/${globLiteralPath(folder)}/`, `/${folder}/`)
                }
              >
                <span className="font-mono">{folder}/</span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {extensionPattern && (
        <ContextMenuItem
          onClick={() => actions.ignore(extensionPattern, `*.${extension}`)}
        >
          Ignore all .{extension} files (add to .gitignore)
        </ContextMenuItem>
      )}
      {untrackable && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem
            onClick={() =>
              actions.untrack(
                literalPathspec(entry.path),
                `/${globLiteralPath(entry.path)}`,
                `"${entry.path}"`,
              )
            }
          >
            Untrack file (keep on disk)
          </ContextMenuItem>
          {folders.length > 0 && (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                Untrack folder (keep on disk)
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {folders.map((folder) => (
                  <ContextMenuItem
                    key={folder}
                    onClick={() =>
                      actions.untrack(
                        literalPathspec(folder),
                        `/${globLiteralPath(folder)}/`,
                        `"${folder}/"`,
                      )
                    }
                  >
                    <span className="font-mono">{folder}/</span>
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {extensionPattern && (
            <ContextMenuItem
              onClick={() =>
                actions.untrack(
                  extensionPattern,
                  extensionPattern,
                  `*.${extension} files`,
                )
              }
            >
              Untrack all .{extension} files (keep on disk)
            </ContextMenuItem>
          )}
        </>
      )}
      {aiEnabled && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem
            onClick={() =>
              actions.aiExclude(
                aiExcludePatternLinesForPath(entry.path),
                `/${entry.path}`,
              )
            }
          >
            Exclude from AI (add to .gitdesktop/aiignore)
          </ContextMenuItem>
          {folders.length > 0 && (
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                Exclude folder from AI (add to .gitdesktop/aiignore)
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {folders.map((folder) => (
                  <ContextMenuItem
                    key={folder}
                    onClick={() =>
                      actions.aiExclude(
                        aiExcludePatternLinesForPath(folder).map(
                          (line) => `${line}/`,
                        ),
                        `/${folder}/`,
                      )
                    }
                  >
                    <span className="font-mono">{folder}/</span>
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
          {extensionPattern && (
            <ContextMenuItem
              onClick={() =>
                actions.aiExclude([extensionPattern], `*.${extension}`)
              }
            >
              Exclude all .{extension} files from AI (add to
              .gitdesktop/aiignore)
            </ContextMenuItem>
          )}
        </>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onClick={() => copyText(absolutePath, "Path copied")}>
        Copy file path
      </ContextMenuItem>
      <ContextMenuItem
        onClick={() => copyText(entry.path, "Relative path copied")}
      >
        Copy relative file path
      </ContextMenuItem>
      <ContextMenuSeparator />
      {slots.submodule && (
        <ContextMenuItem
          onClick={() =>
            void runOpenChangedFile(action, repoPath, actions.openSubmodule)
          }
        >
          Open submodule
          {doubleClickHint}
        </ContextMenuItem>
      )}
      {/* A folder row reveals the folder itself, not a path ending in a
          separator. */}
      <ContextMenuItem
        onClick={() =>
          revealInExplorer(
            action.kind === "folder" ? action.absolutePath : absolutePath,
          ).catch(onError)
        }
      >
        Show in Explorer
      </ContextMenuItem>
      {showFileOpens && editorPath && (
        <ContextMenuItem
          onClick={() =>
            void runOpenChangedFile(
              openChangedFileAction({ ...openInput, via: "editor" }),
              repoPath,
              actions.openSubmodule,
            )
          }
        >
          Open in {editorName}
          {slots.editor && doubleClickHint}
        </ContextMenuItem>
      )}
      {showFileOpens && (
        <ContextMenuItem
          onClick={() =>
            void runOpenChangedFile(
              openChangedFileAction({ ...openInput, via: "default" }),
              repoPath,
              actions.openSubmodule,
            )
          }
        >
          Open with default program
          {slots.default && doubleClickHint}
        </ContextMenuItem>
      )}
    </>
  );
}
