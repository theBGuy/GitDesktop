import {
  ArrowLineUpIcon,
  CaretLeftIcon,
  CopyIcon,
  DotsThreeVerticalIcon,
  FolderOpenIcon,
  GitBranchIcon,
  LockSimpleIcon,
  LockSimpleOpenIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
  WrenchIcon,
} from "@phosphor-icons/react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { RelativeTime } from "@/components/relative-time";
import { SelectClipText } from "@/components/select-clip-text";
import { StatusDetailChip } from "@/components/status-detail-chip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { runningTasksUnder } from "@/features/terminal/session-shells";
import { branchNamePlaceholder } from "@/lib/ai/branch-prefixes";
import { clipTitle, clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import {
  useAddUserWorktree,
  useBranches,
  useLockUserWorktree,
  useMoveUserWorktree,
  useRepairWorktrees,
  useRepoStatus,
  useUnlockUserWorktree,
  useUserWorktrees,
  useWorktreeCleanup,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { UserWorktree } from "@/lib/git/worktree";
import {
  deriveDefaultWorktreePath,
  isAbsolutePath,
  resolveTarget,
  sameCheckout,
  worktreeLeaf,
} from "@/lib/git/worktree-default-path";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { useRepoVisitReset } from "@/lib/stores/repo-visit";
import { runningTaskRuns, useTaskRunStore } from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import {
  isWorktreePromoting,
  useIsRemovingWorktree,
  useWorktreeRemovals,
  WORKTREE_PROMOTING_MESSAGE,
} from "@/lib/stores/worktree-removal";
import { validEpochMs } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { DeleteWorktreeDialog } from "./DeleteWorktreeDialog";
import { PromoteWorktreeDialog } from "./PromoteWorktreeDialog";
import { isOpenSession, useBranchSessions } from "./session-branch";
import { useOpenWorktree } from "./useOpenRepoByPath";
import {
  composePickedPath,
  splitPath,
  underPickedParent,
} from "./worktree-paths";

/**
 * The user-facing Git worktree manager. Lists the repo's worktrees (agent-session
 * ones are filtered out by the backend), switches the active repo to one, removes
 * them safely, and creates new ones via an inline form. Opened from the repo ⋯
 * menu and the command palette.
 */
export function WorktreesDialog({
  repoPath,
  open,
  onOpenChange,
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [mode, setMode] = useState<"list" | "create">("list");
  // Here, not in the list or the form: a swap between them mounts a fresh one,
  // which would read as opened in a repository that only landed under the dialog.
  useWorktreeCleanup(repoPath, open);

  // Always reset to the list when the dialog reopens.
  function handleOpenChange(next: boolean) {
    if (next) setMode("list");
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-xl">
        {mode === "create" ? (
          <CreateWorktree
            repoPath={repoPath}
            onCancel={() => setMode("list")}
            onCreated={() => setMode("list")}
          />
        ) : (
          <WorktreeList
            repoPath={repoPath}
            open={open}
            onAdd={() => setMode("create")}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** List mode: every worktree as a row, its actions on a removal-gated menu. */
function WorktreeList({
  repoPath,
  open,
  onAdd,
  onClose,
}: {
  repoPath: string;
  open: boolean;
  onAdd: () => void;
  onClose: () => void;
}) {
  const worktrees = useUserWorktrees(repoPath, open);
  const openWorktree = useOpenWorktree(repoPath);
  const unlock = useUnlockUserWorktree(repoPath);
  const repair = useRepairWorktrees(repoPath);
  const activeRepo = useUiStore((s) => s.repoPath);
  // Host-exact: on a case-sensitive filesystem a case twin is another checkout.
  const isActive = (w: UserWorktree) =>
    !!activeRepo && sameCheckout(w.path, activeRepo);

  const [highlight, setHighlight] = useState(-1);
  const [deleteTarget, setDeleteTarget] = useState<UserWorktree | null>(null);
  const [renameTarget, setRenameTarget] = useState<UserWorktree | null>(null);
  const [lockTarget, setLockTarget] = useState<UserWorktree | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<UserWorktree | null>(null);
  // Each names a worktree of the repository it opened in: a removal of one that the
  // repository on screen doesn't list deletes its folder.
  useRepoVisitReset(repoPath, () => {
    setDeleteTarget(null);
    setRenameTarget(null);
    setLockTarget(null);
    setPromoteTarget(null);
  });

  const list = worktrees.data ?? [];
  const linkedCount = list.filter((w) => !w.isMain).length;
  // A row whose folder is being removed still lists (the removal can outlive
  // this dialog), but nothing may act on it until it settles.
  const removals = useWorktreeRemovals(repoPath);
  const removingPaths = new Set(removals.map((r) => r.path));

  const onKeyDown = listKeyboardNav({
    items: list,
    activeIndex: highlight,
    onActivate: (_w, to) => setHighlight(to),
    rowKey: (w) => w.path,
    rowAttr: "data-wt-path",
  });

  async function handleOpen(w: UserWorktree) {
    if (isActive(w)) return; // already here
    // Its folder is on its way out. Not just the removal entry: a promote's
    // claim opens before markRemoval and releases only after the entry has
    // settled, so the entry alone misses both ends.
    if (refuseWhileLeaving(w.path, removingPaths.has(w.path))) return;
    await openWorktree(w.path);
    onClose();
  }

  // Awaited, not per-call callbacks: react-query drops those when the dialog
  // unmounts mid-flight, so the outcome would never reach the user.
  async function handleUnlock(w: UserWorktree) {
    try {
      await unlock.mutateAsync(w.path);
      toast.success("Worktree unlocked");
    } catch (e) {
      toastError(e);
    }
  }

  async function handleRepair() {
    try {
      await repair.mutateAsync(undefined);
      toast.success("Worktree links repaired");
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Worktrees</DialogTitle>
        <DialogDescription>
          Each worktree checks out a different branch into its own folder, so
          you can work on several at once without stashing or switching. Opening
          one makes it the active repository.
        </DialogDescription>
      </DialogHeader>

      {/* min-w-0: DialogContent is a grid; without it this grid item grows to
          fit a long worktree path instead of letting the rows truncate. */}
      <div className="min-w-0 border">
        <div
          role="listbox"
          aria-label="Worktrees"
          onKeyDown={onKeyDown}
          className="max-h-80 overflow-y-auto"
        >
          {worktrees.isPending ? (
            <div className="flex justify-center p-4">
              <Spinner />
            </div>
          ) : (
            list.map((w, i) => (
              <WorktreeRow
                key={w.path}
                worktree={w}
                highlighted={i === highlight}
                isCurrent={isActive(w)}
                isRemoving={removingPaths.has(w.path)}
                onFocus={() => setHighlight(i)}
                onOpen={() => handleOpen(w)}
                onRename={() => setRenameTarget(w)}
                onLock={() => setLockTarget(w)}
                onUnlock={() => handleUnlock(w)}
                onDelete={() => setDeleteTarget(w)}
                onPromote={() => setPromoteTarget(w)}
              />
            ))
          )}
        </div>
        {!worktrees.isPending && linkedCount === 0 && (
          <p className="border-t px-3 py-2 text-[11px] text-muted-foreground">
            No additional worktrees yet. Add one to work on another branch in
            its own folder.
          </p>
        )}
      </div>

      <DialogFooter>
        {linkedCount > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground sm:mr-auto"
            disabled={repair.isPending}
            title="Re-link worktrees after moving or renaming the repository folder"
            onClick={handleRepair}
          >
            {repair.isPending ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <WrenchIcon data-icon="inline-start" />
            )}
            Repair links
          </Button>
        )}
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button onClick={onAdd}>
          <PlusIcon data-icon="inline-start" />
          Add worktree
        </Button>
      </DialogFooter>

      <RenameWorktreeDialog
        key={renameTarget?.path ?? "no-rename"}
        repoPath={repoPath}
        worktree={renameTarget}
        onClose={() =>
          // Its own target alone, since a write can end after a switch.
          setRenameTarget((cur) => (cur === renameTarget ? null : cur))
        }
      />

      <LockWorktreeDialog
        key={lockTarget?.path ?? "no-lock"}
        repoPath={repoPath}
        worktree={lockTarget}
        onClose={() =>
          setLockTarget((cur) => (cur === lockTarget ? null : cur))
        }
      />

      <DeleteWorktreeDialog
        key={deleteTarget?.path ?? "none"}
        repoPath={repoPath}
        worktree={deleteTarget}
        onClose={() => setDeleteTarget(null)}
      />

      <PromoteWorktreeDialog
        key={promoteTarget?.path ?? "no-promote"}
        repoPath={repoPath}
        worktree={promoteTarget}
        onClose={() => setPromoteTarget(null)}
      />
    </>
  );
}

function WorktreeRow({
  worktree,
  highlighted,
  isCurrent,
  isRemoving,
  onFocus,
  onOpen,
  onRename,
  onLock,
  onUnlock,
  onDelete,
  onPromote,
}: {
  worktree: UserWorktree;
  highlighted: boolean;
  isCurrent: boolean;
  /** Its folder is being removed right now — every action on it is off. */
  isRemoving: boolean;
  onFocus: () => void;
  onOpen: () => void;
  onRename: () => void;
  onLock: () => void;
  onUnlock: () => void;
  onDelete: () => void;
  onPromote: () => void;
}) {
  const {
    path,
    branch,
    isMain,
    isDetached,
    isLocked,
    lockReason,
    lastActivityMs,
  } = worktree;

  const itemLabel = (label: string, otherReason?: string) =>
    worktreeItemLabel(label, isRemoving, otherReason);
  const openTitle = isCurrent ? "Current worktree" : "Open this worktree";
  const lockDetail = isLocked ? lockReason.trim() : "";

  return (
    <div
      data-highlighted={highlighted || undefined}
      className={cn(
        "flex items-center gap-1 border-b last:border-b-0",
        isCurrent
          ? "bg-accent"
          : highlighted
            ? "bg-muted"
            : "hover:bg-muted/60",
      )}
    >
      <button
        type="button"
        role="option"
        aria-selected={highlighted}
        // Not `disabled`: the current row must stay focusable so arrow-key nav
        // can move through it. onOpen already no-ops on the current worktree,
        // and refuses one that's being removed or promoted.
        aria-disabled={isCurrent || isRemoving || undefined}
        data-wt-path={path}
        onFocus={onFocus}
        onClick={onOpen}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left",
          (isCurrent || isRemoving) && "cursor-default",
        )}
        title={isRemoving ? "Removal in progress" : openTitle}
      >
        <GitBranchIcon
          weight={isCurrent ? "fill" : "regular"}
          className={cn(
            "size-3.5 shrink-0",
            isCurrent ? "text-primary" : "text-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate font-mono text-xs font-medium">
              {isDetached ? "detached HEAD" : branch || "—"}
            </span>
            <RowTags
              isMain={isMain}
              isCurrent={isCurrent}
              isDetached={isDetached}
              isLocked={isLocked}
              isRemoving={isRemoving}
            />
          </span>
          <PathText
            path={path}
            className="mt-0.5 text-[11px] text-muted-foreground"
          />
        </span>
        {lastActivityMs != null && validEpochMs(lastActivityMs) && (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            Active{" "}
            <RelativeTime date={new Date(lastActivityMs).toISOString()} />
          </span>
        )}
      </button>

      {/* A sibling, never nested: the row is itself a button, and the reason
          chip is one too. The option announces the lock via RowTags, so the
          reasonless tag stays out of the AT tree rather than repeat it. */}
      {isLocked &&
        (lockDetail ? (
          <StatusDetailChip
            variant="outline"
            className="shrink-0 text-warning"
            icon={<LockSimpleIcon data-icon="inline-start" />}
            label="Locked"
            detail={lockDetail}
          />
        ) : (
          <Badge
            aria-hidden
            variant="outline"
            className="shrink-0 text-warning"
          >
            <LockSimpleIcon data-icon="inline-start" />
            Locked
          </Badge>
        ))}

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="mr-1 shrink-0"
              aria-label={`Actions for ${branch || path}`}
            />
          }
        >
          <DotsThreeVerticalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem disabled={isCurrent || isRemoving} onClick={onOpen}>
            <FolderOpenIcon />
            {itemLabel(isCurrent ? "Current worktree" : "Open worktree")}
          </DropdownMenuItem>
          {/* Copying a path acts on nothing, so a removal doesn't block it. */}
          <DropdownMenuItem onClick={() => copyText(path, "Path copied")}>
            <CopyIcon />
            Copy path
          </DropdownMenuItem>
          <DropdownMenuItem
            // git can't move the main worktree or a locked one, and moving the
            // one you're standing in risks a cwd lock + a stale active path —
            // rename it after switching away.
            disabled={isMain || isCurrent || isLocked || isRemoving}
            onClick={onRename}
          >
            <PencilSimpleIcon />
            {itemLabel("Rename…", isLocked ? "locked" : undefined)}
          </DropdownMenuItem>
          {!isMain &&
            (isLocked ? (
              <DropdownMenuItem disabled={isRemoving} onClick={onUnlock}>
                <LockSimpleOpenIcon />
                {itemLabel("Unlock")}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled={isRemoving} onClick={onLock}>
                <LockSimpleIcon />
                {itemLabel("Lock…")}
              </DropdownMenuItem>
            ))}
          {/* Promote moves this worktree's branch into the main workspace: it
              removes the worktree (a branch can't live in two) and checks the
              branch out in main. Only for a linked worktree that has a branch. */}
          {!isMain && !isDetached && (
            <DropdownMenuItem
              disabled={isLocked || isRemoving}
              onClick={onPromote}
            >
              <ArrowLineUpIcon />
              {itemLabel(
                "Promote to main workspace…",
                isLocked ? "locked" : undefined,
              )}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            variant="destructive"
            // Can't delete the main worktree, nor the one you're standing in
            // (it'd leave the app pointing at a removed folder) — switch away first.
            disabled={isMain || isCurrent || isRemoving}
            onClick={onDelete}
          >
            <TrashIcon />
            {itemLabel("Delete worktree…")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function RowTags({
  isMain,
  isCurrent,
  isDetached,
  isLocked,
  isRemoving,
}: {
  isMain: boolean;
  isCurrent: boolean;
  isDetached: boolean;
  isLocked: boolean;
  isRemoving: boolean;
}) {
  return (
    <>
      {/* First and in words: it's why every action on this row is off, and the
          repo banner behind this dialog is the only other place it shows. */}
      {isRemoving && (
        <Badge variant="outline" className="shrink-0">
          <Spinner aria-hidden data-icon="inline-start" />
          Removing…
        </Badge>
      )}
      {isMain && (
        <Badge variant="secondary" className="shrink-0">
          Main
        </Badge>
      )}
      {isCurrent && (
        <Badge variant="outline" className="shrink-0 text-primary">
          Current
        </Badge>
      )}
      {isDetached && (
        <Badge variant="outline" className="shrink-0">
          Detached
        </Badge>
      )}
      {/* The visible lock sits at the row's right edge, outside the option. */}
      {isLocked && <span className="sr-only">Locked</span>}
    </>
  );
}

/** A disabled menu item can't carry a tooltip, so its blocking reason rides the
 *  label. A removal in progress outranks the other reasons — the worktree is on
 *  its way out, whatever else is true of it. Shared with the branch switcher's
 *  badged-branch worktree items, not just this manager. */
export function worktreeItemLabel(
  label: string,
  isRemoving: boolean,
  otherReason?: string,
): string {
  if (isRemoving) return `${label} (removal in progress)`;
  return otherReason ? `${label} (${otherReason})` : label;
}

/** Refuses an action on a worktree that's on its way out, at the moment it would
 *  fire: the UI that offered the action can outlive the state that disabled it,
 *  and a promote's claim never re-renders anything. Returns true when the caller
 *  must not proceed — mutations and open/switch navigations alike. These callers
 *  never asked for the removal, so the wording states the state rather than the
 *  store's "already" (a duplicate attempt, correct only where the store refuses
 *  one). */
export function refuseWhileLeaving(path: string, removing: boolean): boolean {
  if (removing) {
    toast.info("This worktree is being removed.");
    return true;
  }
  if (isWorktreePromoting(path)) {
    toast.info(WORKTREE_PROMOTING_MESSAGE);
    return true;
  }
  return false;
}

/** Renames (moves) a worktree's folder. Shared by the manager and the branch
 *  switcher; refuses at submit while the worktree is being removed or promoted. */
export function RenameWorktreeDialog({
  repoPath,
  worktree,
  onClose,
}: {
  repoPath: string;
  worktree: UserWorktree | null;
  onClose: () => void;
}) {
  const move = useMoveUserWorktree(repoPath);
  const removing = useIsRemovingWorktree(repoPath, worktree?.path);
  // The rename stops these first; the dialog is modal, so a line can only go.
  const running = useTaskRunStore(runningTaskRuns);
  const stoppedTasks = worktree
    ? runningTasksUnder(running, worktree.path)
    : [];
  const { parent, name: currentName } = splitPath(worktree?.path ?? "");
  const [name, setName] = useState(currentName);

  const trimmed = name.trim();
  const newPath = parent ? `${parent}/${trimmed}` : trimmed;
  // Case folds by platform, not by volume: on Windows and macOS a case-only
  // rename reads as unchanged, which also blocks one on a case-sensitive volume.
  const unchanged = !!worktree && sameCheckout(newPath, worktree.path);
  // A rename keeps the worktree in place, so block path separators (that'd be a
  // move into another folder) — keep this a simple in-place rename.
  const invalid = /[\\/]/.test(trimmed);
  // Set at the press, since `move.isPending` lands a notify batch and a render
  // later: a second Enter in that gap would release and move a second time.
  const renaming = useRef(false);

  // Awaited: this dialog is remounted by a `key` flip and unmounts on close, and
  // per-call mutation callbacks don't survive that — the outcome would be lost.
  async function handleRename() {
    if (renaming.current || move.isPending) return;
    if (!worktree || !trimmed || unchanged || invalid) return;
    if (refuseWhileLeaving(worktree.path, removing)) return;
    renaming.current = true;
    try {
      await move.mutateAsync({ from: worktree.path, to: newPath });
      toast.success(`Renamed to ${trimmed}`);
      onClose();
    } catch (e) {
      toastError(e);
    } finally {
      renaming.current = false;
    }
  }

  return (
    <Dialog
      open={worktree !== null}
      // Close requests are ignored while the move runs, matching the Cancel
      // button that is already disabled for it — and the corner X goes with
      // them, rather than sitting there dead.
      onOpenChange={(o) => {
        if (!o && !move.isPending) onClose();
      }}
    >
      <DialogContent showCloseButton={!move.isPending}>
        <DialogHeader>
          <DialogTitle>Rename worktree</DialogTitle>
          <DialogDescription>
            Renames the worktree folder in place. Its branch and commits are
            unchanged.
          </DialogDescription>
        </DialogHeader>

        <form
          className="grid grid-cols-[auto_1fr] items-center gap-x-3 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            void handleRename();
          }}
        >
          <label htmlFor="wt-rename" className="text-muted-foreground">
            Folder name
          </label>
          <Input
            id="wt-rename"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-7 font-mono"
            aria-invalid={invalid || undefined}
          />
          {invalid ? (
            <span className="col-start-2 mt-1 block truncate font-mono text-[11px] text-muted-foreground">
              Use a folder name, not a path.
            </span>
          ) : (
            <PathText
              path={newPath}
              className="col-start-2 mt-1 font-mono text-[11px] text-muted-foreground"
            />
          )}
        </form>

        {stoppedTasks.map((run) => (
          <p key={run.token} className="text-xs text-warning break-words">
            “{run.task.name}” is still running in this worktree. Renaming the
            worktree stops it.
          </p>
        ))}

        {/* A disabled button can't carry a tooltip; the reason goes on screen. */}
        {removing && (
          <p className="text-xs text-muted-foreground">
            This worktree is being removed, so it can't be renamed.
          </p>
        )}

        <DialogFooter>
          <DisabledReasonButton
            variant="outline"
            onClick={onClose}
            disabled={move.isPending}
            reason="The rename is still running."
          >
            {/* Nothing here can call the removal off, so "Cancel" would promise
                more than closing this dialog does. */}
            {removing ? "Close" : "Cancel"}
          </DisabledReasonButton>
          <Button
            disabled={
              !trimmed || unchanged || invalid || move.isPending || removing
            }
            onClick={handleRename}
          >
            {move.isPending && <Spinner data-icon="inline-start" />}
            Rename
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Locks a worktree (with an optional reason). Shared by the manager and the
 *  branch switcher; refuses at submit while it's being removed or promoted. */
export function LockWorktreeDialog({
  repoPath,
  worktree,
  onClose,
}: {
  repoPath: string;
  worktree: UserWorktree | null;
  onClose: () => void;
}) {
  const lock = useLockUserWorktree(repoPath);
  const removing = useIsRemovingWorktree(repoPath, worktree?.path);
  const [reason, setReason] = useState("");

  async function handleLock() {
    if (!worktree) return;
    if (refuseWhileLeaving(worktree.path, removing)) return;
    try {
      await lock.mutateAsync({
        path: worktree.path,
        reason: reason.trim() || undefined,
      });
      toast.success("Worktree locked");
      onClose();
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <Dialog
      open={worktree !== null}
      // Close requests are ignored while the lock runs, matching the Cancel
      // button that is already disabled for it — and the corner X goes with
      // them, rather than sitting there dead.
      onOpenChange={(o) => {
        if (!o && !lock.isPending) onClose();
      }}
    >
      <DialogContent showCloseButton={!lock.isPending}>
        <DialogHeader>
          <DialogTitle>Lock worktree</DialogTitle>
          <DialogDescription>
            Locking stops this worktree from being pruned or renamed, and
            deleting it asks for a forced confirmation — useful for one on a
            removable or network drive. Add an optional note for why.
          </DialogDescription>
        </DialogHeader>

        <form
          className="grid grid-cols-[auto_1fr] items-center gap-x-3 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            void handleLock();
          }}
        >
          <label htmlFor="wt-lock-reason" className="text-muted-foreground">
            Reason
          </label>
          <Input
            id="wt-lock-reason"
            autoFocus
            autoComplete="off"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Optional — e.g. on a USB drive"
            className="h-7"
          />
        </form>

        {/* A disabled button can't carry a tooltip; the reason goes on screen. */}
        {removing && (
          <p className="text-xs text-muted-foreground">
            This worktree is being removed, so it can't be locked.
          </p>
        )}

        <DialogFooter>
          <DisabledReasonButton
            variant="outline"
            onClick={onClose}
            disabled={lock.isPending}
            reason="The lock is still running."
          >
            {/* Nothing here can call the removal off, so "Cancel" would promise
                more than closing this dialog does. */}
            {removing ? "Close" : "Cancel"}
          </DisabledReasonButton>
          <Button onClick={handleLock} disabled={lock.isPending || removing}>
            {lock.isPending && <Spinner data-icon="inline-start" />}
            Lock
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Create mode: the add-a-worktree form this dialog swaps to. */
function CreateWorktree({
  repoPath,
  onCancel,
  onCreated,
}: {
  repoPath: string;
  onCancel: () => void;
  onCreated: () => void;
}) {
  const worktrees = useUserWorktrees(repoPath);
  const branchesQuery = useBranches(repoPath);
  const status = useRepoStatus(repoPath);
  const add = useAddUserWorktree(repoPath);

  const list = worktrees.data ?? [];
  const checkedOut = new Set(
    list.map((w) => w.branch).filter((b): b is string => Boolean(b)),
  );
  // Hide the app-internal agent-session branches — they're never something a
  // user picks as a base or checks out into a manual worktree.
  const branches = (branchesQuery.data ?? []).filter(
    (b) => !isSessionBranchName(b.name),
  );
  // An open session's folder is a worktree too, which the list above leaves out.
  const sessionOf = useBranchSessions();
  const available = branches.filter(
    (b) => !checkedOut.has(b.name) && !isOpenSession(sessionOf(b)),
  );
  const currentBranch = status.data?.branch.name ?? "";
  const newBranchPlaceholder = useMemo(
    () =>
      branchNamePlaceholder(
        (branchesQuery.data ?? []).map((b) => b.name),
        { sample: "login" },
      ),
    [branchesQuery.data],
  );

  const [source, setSource] = useState<"new" | "existing">("new");
  const [newBranch, setNewBranch] = useState("");
  const [base, setBase] = useState(currentBranch || "HEAD");
  const [existing, setExisting] = useState("");
  const [path, setPath] = useState("");
  // Stop auto-deriving the path once the user edits it by hand.
  const [pathEdited, setPathEdited] = useState(false);
  // A Browse pick replaces only the folder's parent: the leaf keeps following
  // the branch until a direct edit latches the whole field.
  const [pickedParent, setPickedParent] = useState<string | null>(null);

  const branch = source === "new" ? newBranch.trim() : existing;

  // The folder follows the branch until the user takes the field over; null
  // until the worktree list says which checkout is main.
  const derivedPath = deriveDefaultWorktreePath(
    repoPath,
    worktrees.data,
    branch,
  );
  const followingPath =
    pickedParent === null
      ? (derivedPath ?? "")
      : underPickedParent(pickedParent, worktreeLeaf(branch));
  const effectivePath = pathEdited ? path : followingPath;
  // A failed read leaves no default but lets the user type one.
  const findingMain =
    !pathEdited &&
    pickedParent === null &&
    derivedPath === null &&
    !worktrees.isError;

  async function browseParent() {
    let picked: string | null;
    try {
      picked = await openDialog({
        directory: true,
        title: "Folder to create the worktree in",
      });
    } catch (e) {
      toastError(e);
      return;
    }
    if (typeof picked !== "string" || !picked) return;
    // After a direct edit the latch stands, and the typed folder name with it.
    if (pathEdited)
      setPath(
        composePickedPath(picked, path, derivedPath ?? worktreeLeaf(branch)),
      );
    else setPickedParent(picked);
  }

  const missing = (() => {
    if (branch && findingMain) return FINDING_MAIN_REASON;
    return !branch || !effectivePath ? MISSING_COPY[source] : "";
  })();

  async function handleCreate() {
    try {
      await add.mutateAsync({
        path: effectivePath,
        branch,
        newBranch: source === "new",
        baseRef: source === "new" ? base : undefined,
      });
      toast.success(`Worktree created on ${branch}`);
      onCreated();
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <>
      <DialogHeader>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onCancel}
            aria-label="Back to worktrees"
          >
            <CaretLeftIcon />
          </Button>
          <DialogTitle>New worktree</DialogTitle>
        </div>
        <DialogDescription>
          Check out a branch into a new folder. The branch can't already be
          checked out in another worktree.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3">
        <RadioGroup
          aria-label="Branch source"
          value={source}
          onValueChange={(v) => setSource(v as "new" | "existing")}
          className="flex gap-4 text-xs"
        >
          <label className="flex cursor-pointer items-center gap-1.5">
            <Radio value="new" />
            New branch
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <Radio value="existing" />
            Existing branch
          </label>
        </RadioGroup>

        {source === "new" ? (
          <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs">
            <label htmlFor="wt-new-branch" className="text-muted-foreground">
              Branch name
            </label>
            <Input
              id="wt-new-branch"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder={newBranchPlaceholder}
              className="h-7 font-mono"
            />
            <label htmlFor="wt-base" className="text-muted-foreground">
              Based on
            </label>
            <Select value={base} onValueChange={(v) => v && setBase(v)}>
              <SelectTrigger id="wt-base" size="sm" className="font-mono">
                <SelectValue onMouseEnter={clipTitleFromText} />
              </SelectTrigger>
              <SelectContent>
                {currentBranch &&
                  !branches.some((b) => b.name === currentBranch) && (
                    <SelectItem value={currentBranch}>
                      <SelectClipText>{currentBranch}</SelectClipText>
                    </SelectItem>
                  )}
                {branches.map((b) => (
                  <SelectItem key={b.name} value={b.name}>
                    <SelectClipText>{b.name}</SelectClipText>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs">
            <label htmlFor="wt-existing" className="text-muted-foreground">
              Branch
            </label>
            {available.length === 0 ? (
              <p className="text-muted-foreground">
                Every branch is already checked out in a worktree.
              </p>
            ) : (
              <Select
                value={existing}
                onValueChange={(v) => v && setExisting(v)}
              >
                <SelectTrigger id="wt-existing" size="sm" className="font-mono">
                  <SelectValue
                    placeholder="Select a branch"
                    onMouseEnter={clipTitleFromText}
                  />
                </SelectTrigger>
                <SelectContent>
                  {available.map((b) => (
                    <SelectItem key={b.name} value={b.name}>
                      <SelectClipText>{b.name}</SelectClipText>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        )}

        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 text-xs">
          <label htmlFor="wt-path" className="text-muted-foreground">
            Folder
          </label>
          <Input
            id="wt-path"
            autoComplete="off"
            spellCheck={false}
            value={effectivePath}
            onChange={(e) => {
              setPath(e.target.value);
              setPathEdited(true);
            }}
            onMouseEnter={clipTitle(effectivePath)}
            aria-describedby="wt-path-full"
            placeholder={
              findingMain ? FINDING_MAIN_REASON : "Path for the new worktree"
            }
            className="h-7 font-mono"
          />
          <DisabledReasonButton
            variant="outline"
            size="icon-sm"
            disabled={add.isPending}
            reason="The worktree is being created."
            onClick={() => void browseParent()}
            aria-label="Browse for the folder to create it in"
            title="Browse for the folder to create it in"
          >
            <FolderOpenIcon />
          </DisabledReasonButton>
          <FullPathRow
            id="wt-path-full"
            repoPath={repoPath}
            value={effectivePath}
          />
        </div>
      </div>

      <DialogFooter className="items-center">
        {missing && (
          <span className="mr-auto text-[11px] text-muted-foreground">
            {missing}
          </span>
        )}
        <Button variant="outline" onClick={onCancel} disabled={add.isPending}>
          Cancel
        </Button>
        <Button
          disabled={Boolean(missing) || add.isPending}
          onClick={handleCreate}
        >
          {add.isPending && <Spinner data-icon="inline-start" />}
          Create worktree
        </Button>
      </DialogFooter>
    </>
  );
}

const MISSING_COPY: Record<"new" | "existing", string> = {
  new: "Enter a branch name and folder to continue.",
  existing: "Pick a branch and folder to continue.",
};

/** Holds a default folder until the worktree list names the main checkout. */
export const FINDING_MAIN_REASON = "Finding the main worktree…";

/** Where a Folder field's value lands, in the field's grid and named by its
 *  `aria-describedby`. The line stays reserved while nothing resolves, so the
 *  controls below never move. */
export function FullPathRow({
  id,
  repoPath,
  value,
}: {
  id: string;
  repoPath: string;
  value: string;
}) {
  const typed = value.trim();
  const full = typed ? resolveTarget(repoPath, typed) : "";
  return (
    <>
      <span className="text-[11px] text-muted-foreground">Full path</span>
      <span
        id={id}
        className="col-span-2 flex h-4 min-w-0 items-center text-[11px]"
      >
        {isAbsolutePath(full) && <PathText path={full} className="font-mono" />}
      </span>
    </>
  );
}
