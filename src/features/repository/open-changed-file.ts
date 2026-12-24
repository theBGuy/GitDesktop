// What opening a working file does. A Changes row: the one decision its
// double-click, the palette's "Open changed file" and the file menu's Open items
// share, plus the executor that carries it out. A path from someone's commit or
// pull request: the open and reveal its file menu runs.

import { toast } from "sonner";
import {
  committedPathKind,
  openNearestFolder,
  openWithDefault,
  openWithProgram,
  type PathKind,
  pathKind,
  revealInExplorer,
} from "@/lib/git/api";
import type { FileEntry } from "@/lib/git/types";
import { refuseIfSwitched } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { isConflictedEntry } from "./bulk-row-targets";
import { submoduleFileOnDisk } from "./submodule-row";
import { claimRepoOpenOrder } from "./useOpenRepoByPath";

/** The file-menu Open item a double-click runs, which carries its hint. */
export type OpenHintTarget = "editor" | "default" | "submodule";

/** `probeWorkingFile`: the working file may or may not exist (a conflict, a
 *  staged deletion that "Untrack file (keep on disk)" left in place, or a path
 *  from someone's commit), so every open checks it on disk first. */
export type FileOpenAction =
  | {
      kind: "editor";
      program: string;
      relPath: string;
      absolutePath: string;
      probeWorkingFile: boolean;
    }
  | {
      kind: "default";
      relPath: string;
      absolutePath: string;
      probeWorkingFile: boolean;
    };

export type OpenChangedFileAction =
  | FileOpenAction
  | { kind: "refuse"; reason: string }
  /** An untracked folder (git's trailing-slash spelling) is revealed in the
   *  file manager, never handed to a program. */
  | { kind: "folder"; relPath: string; absolutePath: string }
  /** A submodule row opens the submodule as its own repository while a folder
   *  is there; a file that replaced it opens as `asFile`. `typechange` marks a
   *  row whose submodule a file replaced (`submoduleFileOnDisk`). */
  | {
      kind: "submodule";
      relPath: string;
      asFile: FileOpenAction;
      typechange: boolean;
    };

export function deletedNothingToOpen(path: string): string {
  return `${path} was deleted, so there's nothing to open.`;
}

/** For a path with no status entry behind it: it may have been renamed or never
 *  been on this branch, so the sentence doesn't claim a deletion. */
export function notInWorkingTree(path: string): string {
  return `${path} isn't in your working tree.`;
}

/** `repoPath` joined with a git-style relative path, in the platform's
 *  separator. */
export function workingFilePath(
  repoPath: string,
  relPath: string,
  windows: boolean,
): string {
  const sep = windows ? "\\" : "/";
  return `${repoPath}${sep}${relPath.replaceAll("/", sep)}`;
}

function fileOpenAction(input: {
  relPath: string;
  repoPath: string;
  editorPath: string;
  windows: boolean;
  via: "editor" | "default";
  probeWorkingFile: boolean;
}): FileOpenAction {
  const { relPath, repoPath, editorPath, windows, via, probeWorkingFile } =
    input;
  const absolutePath = workingFilePath(repoPath, relPath, windows);
  return via === "editor" && editorPath !== ""
    ? {
        kind: "editor",
        program: editorPath,
        relPath,
        absolutePath,
        probeWorkingFile,
      }
    : { kind: "default", relPath, absolutePath, probeWorkingFile };
}

/** A path with no status entry: always probes before it opens. */
export function openWorkingFileAction(input: {
  relPath: string;
  repoPath: string;
  /** Trimmed settings.externalEditor; "" = none set, which opens the default. */
  editorPath: string;
  windows: boolean;
  via: "editor" | "default";
}): FileOpenAction {
  return fileOpenAction({ ...input, probeWorkingFile: true });
}

export function openChangedFileAction(input: {
  entry: FileEntry;
  repoPath: string;
  /** Trimmed settings.externalEditor; "" = none set. */
  editorPath: string;
  /** `isWindows` from @/lib/hotkeys/binding; picks the path separator. */
  windows: boolean;
  /** A menu item's own program. Omitted = editor when set, else default
   *  (double-click, palette). `"editor"` with editorPath "" yields `default`. */
  via?: "editor" | "default";
}): OpenChangedFileAction {
  const { entry, repoPath, editorPath, windows, via } = input;
  // A worktree deletion's file is certainly gone, on both rows of the entry.
  if (entry.unstaged === "deleted")
    return { kind: "refuse", reason: deletedNothingToOpen(entry.path) };
  const relPath = entry.path;
  const fileOpen = (probeWorkingFile: boolean): FileOpenAction =>
    fileOpenAction({
      relPath,
      repoPath,
      editorPath,
      windows,
      via: via ?? (editorPath !== "" ? "editor" : "default"),
      probeWorkingFile,
    });
  // A submodule row's executor checks what is on disk itself, so its file
  // fallback and its menu's file items never probe.
  const submodule = entry.submodule !== undefined;
  if (submodule && via === undefined)
    return {
      kind: "submodule",
      relPath,
      asFile: fileOpen(false),
      typechange: submoduleFileOnDisk(entry),
    };
  // git ends a path with "/" only for an untracked directory (an embedded
  // repository among them), whatever the menu item asked for.
  if (entry.path.endsWith("/"))
    return {
      kind: "folder",
      relPath: entry.path,
      absolutePath: workingFilePath(repoPath, entry.path.slice(0, -1), windows),
    };
  return fileOpen(
    !submodule &&
      (isConflictedEntry(entry) ||
        (entry.staged === "deleted" && entry.unstaged === null)),
  );
}

/** Whether the single-file menu offers its Open items, and which one carries
 *  the "Double-click" hint. */
export function fileMenuOpens(action: OpenChangedFileAction): {
  showFileOpens: boolean;
  hintOn: OpenHintTarget | null;
} {
  switch (action.kind) {
    case "refuse":
    case "folder":
      return { showFileOpens: false, hintOn: null };
    case "editor":
    case "default":
      return { showFileOpens: true, hintOn: action.kind };
    // A folder row never launches an editor: Open submodule is its open item
    // (Show in Explorer stays). A row whose submodule a file replaced offers the
    // file opens instead, hinting the one its double-click runs; a file that
    // became a submodule keeps Open submodule.
    case "submodule":
      return action.typechange
        ? { showFileOpens: true, hintOn: action.asFile.kind }
        : { showFileOpens: false, hintOn: "submodule" };
    default:
      return action satisfies never;
  }
}

/** One flag per hinted item, so the menu reads a slot instead of comparing. */
export function hintSlots(
  hintOn: OpenHintTarget | null,
): Record<OpenHintTarget, boolean> {
  switch (hintOn) {
    case null:
      return { editor: false, default: false, submodule: false };
    case "editor":
      return { editor: true, default: false, submodule: false };
    case "default":
      return { editor: false, default: true, submodule: false };
    case "submodule":
      return { editor: false, default: false, submodule: true };
    default:
      return hintOn satisfies never;
  }
}

/** Probing opens in flight, keyed `${repoPath}\0${relPath}`: a repeat while one
 *  is pending is dropped, so a probing row never launches twice. */
const probing = new Set<string>();
const probeKey = (repoPath: string, relPath: string) =>
  `${repoPath}\0${relPath}`;

function launch(action: FileOpenAction): void {
  if (action.kind === "editor")
    void openWithProgram(action.program, action.absolutePath).catch(toastError);
  else void openWithDefault(action.absolutePath).catch(toastError);
}

/** Which check an open runs, and what it does when that fails. `"open"`: a path
 *  from the working-tree status, which still opens. `"refuse"`: one from someone's
 *  commit or pull request, whose author picked it, so it takes the stricter check, a
 *  failure opens nothing and a link is never followed. */
export type UnknownKind = "open" | "refuse";

/** What is at the row's path, "unknown" when the probe failed under `"open"`, or
 *  null when the open stops: a repeat already probing, a repo switch during the
 *  probe (which says so), or a failure under `"refuse"` (its error toasts). */
async function probeKind(
  repoPath: string,
  relPath: string,
  what: string,
  unknown: UnknownKind,
): Promise<PathKind | "unknown" | null> {
  const key = probeKey(repoPath, relPath);
  if (probing.has(key)) return null;
  probing.add(key);
  let kind: PathKind | "unknown" = "unknown";
  let failure: unknown;
  const check = unknown === "refuse" ? committedPathKind : pathKind;
  try {
    kind = await check(repoPath, relPath);
  } catch (e) {
    failure = e;
  } finally {
    probing.delete(key);
  }
  if (
    refuseIfSwitched(
      repoPath,
      `the ${what} didn't open`,
      `while checking the ${what}`,
    )
  )
    return null;
  if (kind === "unknown" && unknown === "refuse") {
    toastError(failure);
    return null;
  }
  return kind;
}

/** Shows a link's folder. `revealInExplorer` would follow the link first. */
const showLinkFolder = (repoPath: string, relPath: string) =>
  void openNearestFolder(repoPath, relPath).catch(toastError);

/** Opens a working file in its program. A probed open names a missing file with
 *  the caller's sentence, reveals a folder instead of launching it, and under
 *  `"refuse"` shows a link's folder. */
export async function runOpenWorkingFile(
  action: FileOpenAction,
  repoPath: string,
  missing: (path: string) => string,
  unknown: UnknownKind,
): Promise<void> {
  if (!action.probeWorkingFile) {
    launch(action);
    return;
  }
  const kind = await probeKind(repoPath, action.relPath, "file", unknown);
  switch (kind) {
    case null:
      return;
    // Only an answered "missing" proves the file is gone.
    case "missing":
      toast.info(missing(action.relPath));
      return;
    case "dir":
      void revealInExplorer(action.absolutePath).catch(toastError);
      return;
    case "symlink":
      if (unknown === "refuse") showLinkFolder(repoPath, action.relPath);
      else launch(action);
      return;
    case "file":
    case "unknown":
      launch(action);
      return;
    default:
      return kind satisfies never;
  }
}

/** Reveals a path with no status entry, once a probe has answered that something
 *  is there. */
export async function revealWorkingPath(input: {
  relPath: string;
  repoPath: string;
  windows: boolean;
}): Promise<void> {
  const { relPath, repoPath, windows } = input;
  const kind = await probeKind(repoPath, relPath, "file", "refuse");
  if (kind === null) return;
  if (kind === "missing") {
    toast.info(notInWorkingTree(relPath));
    return;
  }
  if (kind === "symlink") {
    showLinkFolder(repoPath, relPath);
    return;
  }
  void revealInExplorer(workingFilePath(repoPath, relPath, windows)).catch(
    toastError,
  );
}

/** Carries out an open. Every arm but one only toasts, reveals or launches,
 *  touching no selection, focus or store state; the exception is `submodule`,
 *  which hands a folder off to `openSubmodule` and so can switch repositories. */
export async function runOpenChangedFile(
  action: OpenChangedFileAction,
  repoPath: string,
  /** The function useOpenSubmoduleAsRepo returns. */
  openSubmodule: (subPath: string) => Promise<boolean>,
): Promise<void> {
  switch (action.kind) {
    case "refuse":
      toast.info(action.reason);
      return;
    case "folder":
      void revealInExplorer(action.absolutePath).catch(toastError);
      return;
    // The status token outlives the folder: a file that replaced the submodule
    // keeps it, so the arm opens what is there now. The press claims its open
    // before the probe, so the latest press wins. Retired silently by: a repo
    // switch during the probe (probeKind); a newer open claimed during the
    // probe, another submodule row's press included; any interaction during the
    // probe that leaves another row selected; and a newer open or any epoch
    // bump during the hook's own validate (its claim). Exempt during the probe
    // only: re-selecting this same row, which bumps the epoch too; the hook's
    // epoch-checked claim still retires on it. A repeat of a probing row
    // returns before claiming, so it never retires the press it repeats.
    case "submodule": {
      if (probing.has(probeKey(repoPath, action.relPath))) return;
      const stillLatest = claimRepoOpenOrder();
      const pressEpoch = useUiStore.getState().interactionEpoch;
      const kind = await probeKind(
        repoPath,
        action.relPath,
        "submodule",
        "open",
      );
      const ui = useUiStore.getState();
      const movedOn =
        ui.interactionEpoch !== pressEpoch &&
        ui.selectedFile?.path !== action.relPath;
      switch (kind) {
        case null:
          return;
        case "missing":
          toast.info(deletedNothingToOpen(action.relPath));
          return;
        case "file":
        case "symlink":
          launch(action.asFile);
          return;
        case "dir":
        case "unknown":
          if (stillLatest() && !movedOn) await openSubmodule(action.relPath);
          return;
        default:
          return kind satisfies never;
      }
    }
    case "editor":
    case "default":
      await runOpenWorkingFile(action, repoPath, deletedNothingToOpen, "open");
      return;
    default:
      return action satisfies never;
  }
}
