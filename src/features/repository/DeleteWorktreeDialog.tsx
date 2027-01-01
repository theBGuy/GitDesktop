import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { runningTasksUnder } from "@/features/terminal/session-shells";
import { useBranches, useDefaultBranch } from "@/lib/git/queries";
import type { UserWorktree } from "@/lib/git/worktree";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { runningTaskRuns, useTaskRunStore } from "@/lib/stores/taskRun";
import {
  registerRemovalListener,
  useIsRemovingWorktree,
  useWorktreeRemovalStore,
} from "@/lib/stores/worktree-removal";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";

/** Why the dialog offers a force remove: a lock, or uncommitted changes. */
type ForceNeed = { kind: "locked" | "changes"; lockReason: string };

const FORCE_NOTE: Record<ForceNeed["kind"], (lockReason: string) => ReactNode> =
  {
    locked: (lockReason) => (
      <>
        This worktree is locked{lockReason ? ` (${lockReason})` : ""}. Removing
        it forces it.
      </>
    ),
    changes: () =>
      "This worktree has uncommitted changes. Force-removing discards them.",
  };

// git's lock refusal, and the reason it quotes there, which runs over as many
// lines as the reason holds, up to git's closing "use 'remove -f -f'" line: the
// last one, since a reason can hold that line too.
const LOCK_REFUSAL = /locked working tree/i;
const LOCK_REASON =
  /lock reason: ([\s\S]*?)(?:\r?\nuse 'remove -f -f' to override or unlock first)?\s*$/i;

/**
 * Confirms removing a worktree's folder while keeping its branch. Escalates to a
 * force remove when git refuses a dirty or locked worktree. Shared by the
 * worktree manager and the branch switcher's "Delete worktree…" actions.
 *
 * The removal itself belongs to `worktree-removal`, not this dialog: it can run
 * for minutes, and closing the dialog must not take its spinner (or its failure)
 * with it. While one runs this dialog is a view of it — dismissible, with no
 * cancel to offer.
 */
export function DeleteWorktreeDialog({
  repoPath,
  worktree,
  onClose,
}: {
  repoPath: string;
  worktree: UserWorktree | null;
  onClose: () => void;
}) {
  const startRemoval = useWorktreeRemovalStore((s) => s.startRemoval);
  const removing = useIsRemovingWorktree(repoPath, worktree?.path);
  // Both reset per target only because every mount site keys this dialog by the
  // target's path (WorktreesDialog, BranchSwitcher); an unkeyed third mount
  // would carry one worktree's force escalation and archive intent to the next.
  // A listed lock always needs --force; git's refusal reveals anything else, and
  // once it has answered, its refusal names the reason (a lock added elsewhere
  // reads locked, not dirty).
  const [refused, setRefused] = useState<ForceNeed | null>(null);
  const [archiveAfter, setArchiveAfter] = useState(false);
  const forceNeed: ForceNeed | null =
    refused ??
    (worktree?.isLocked
      ? { kind: "locked", lockReason: worktree.lockReason }
      : null);
  // The intent the running removal actually recorded, so a dialog re-opened
  // over one shows what it will do rather than this mount's fresh `false`.
  const inFlightArchive = useWorktreeRemovalStore((s) =>
    Boolean(worktree && s.byRepo[repoPath]?.[worktree.path]?.archiveWhenDone),
  );
  // Same query the branch switcher resolves its default branch from, so the two
  // can't disagree about which branch Archive is refused for. Unresolved (still
  // loading, or unreadable) leaves the offer up — the store re-checks at
  // completion time, and that guard is the one that has to hold.
  const defaultBranch = useDefaultBranch(repoPath);
  // The branch the archive offer applies to, or null when there is none to
  // offer: a detached worktree has no branch to put away, and the default
  // branch is never archivable.
  const archivableBranch =
    worktree?.branch && worktree.branch !== defaultBranch.data
      ? worktree.branch
      : null;
  // Only a SETTLED true replaces the offer with the explanation: a pending or
  // failed read must not withdraw a checkbox that would work, and the store's
  // completion-time re-check catches a branch archived while this sat open.
  const branches = useBranches(repoPath);
  const alreadyArchived =
    branches.data?.find((b) => b.name === worktree?.branch)?.archived === true;
  // Read live: a stop that lands drops its line, and one that fails leaves the
  // run running, so its line stays beside the Remove offered again.
  const running = useTaskRunStore(runningTaskRuns);
  const stoppedTasks = worktree
    ? runningTasksUnder(running, worktree.path)
    : [];

  // Behind a ref because the store invokes these from its own async stack, long
  // after the render that wrote them: what gets registered is a plain object
  // whose methods read the ref, so nothing bound to a render escapes into the
  // module-level registry.
  const handlersRef = useLatestRef({
    onSuccess: () => onClose(),
    onError: (e: unknown, force: boolean) => {
      if (!worktree) return;
      // The app's own refusal (another worktree inside the folder, another checkout in
      // its place, a listed worktree included, or a list of Git's that couldn't be read):
      // force doesn't override it, and it names a path the word test below would read.
      if (isAppError(e) && e.kind === "invalidArgument") {
        toastError(e);
        return;
      }
      const msg = String((e as { message?: string })?.message ?? e);
      // git refuses a non-force remove of a dirty/locked worktree; surface
      // the escalation rather than failing silently. The path is stripped
      // first so a folder NAMED e.g. "locked-tools" can't turn every
      // refusal into a force offer. The lock reason is read from the unstripped
      // message, since a reason may name the path.
      const reason = msg.replaceAll(worktree.path, "");
      if (!force && /force|modified|untracked|locked/i.test(reason)) {
        setRefused(
          LOCK_REFUSAL.test(reason)
            ? {
                kind: "locked",
                lockReason:
                  LOCK_REASON.exec(msg)?.[1]?.trim() || worktree.lockReason,
              }
            : { kind: "changes", lockReason: "" },
        );
      } else {
        toastError(e);
      }
    },
  });

  // Claim this target's outcome for as long as the dialog is mounted; the store
  // falls back to a toast once it isn't, so a failure surfaces exactly once.
  useEffect(() => {
    if (!worktree) return;
    return registerRemovalListener(repoPath, worktree.path, {
      onSuccess: () => handlersRef.current.onSuccess(),
      onError: (e, force) => handlersRef.current.onError(e, force),
    });
  }, [repoPath, worktree]);

  function doRemove(force: boolean) {
    if (!worktree) return;
    const refused = startRemoval({
      repoPath,
      path: worktree.path,
      name: worktree.branch || repoNameFromPath(worktree.path),
      branch: worktree.branch || null,
      head: worktree.head,
      archiveWhenDone:
        archiveAfter && Boolean(worktree.branch) && !alreadyArchived,
      force,
    });
    if (refused) toast.info(refused);
  }

  return (
    <Dialog open={worktree !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete this worktree?</DialogTitle>
          <DialogDescription>
            Removes the worktree folder. Its branch{" "}
            {worktree?.branch ? (
              <>
                <span className="font-mono">{worktree.branch}</span> stays
              </>
            ) : (
              "and commits stay"
            )}{" "}
            — you can check it out again later.
          </DialogDescription>
        </DialogHeader>

        <PathText
          path={worktree?.path ?? ""}
          className="rounded bg-muted px-2 py-1.5 font-mono text-[11px] text-muted-foreground"
        />

        {stoppedTasks.map((run) => (
          <p key={run.token} className="text-xs text-warning break-words">
            “{run.task.name}” is still running in this worktree. Removing the
            worktree stops it.
          </p>
        ))}

        {/* While a removal that recorded an archive intent runs, keep showing
            the checkbox even if the branch is archived from another surface
            meanwhile — the dialog's job is then to show what the running
            removal will do. */}
        {archivableBranch &&
          (alreadyArchived && (!removing || !inFlightArchive) ? (
            <p className="text-xs text-muted-foreground">
              <span className="font-mono break-all">{archivableBranch}</span> is
              already archived.
            </p>
          ) : (
            <label
              className={cn(
                "flex items-start gap-2 text-xs text-muted-foreground",
                removing ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              )}
            >
              <Checkbox
                checked={removing ? inFlightArchive : archiveAfter}
                disabled={removing}
                onCheckedChange={(checked) => setArchiveAfter(checked === true)}
              />
              <span className="min-w-0">
                Archive{" "}
                <span className="font-mono break-all">{archivableBranch}</span>{" "}
                after the worktree is removed
              </span>
            </label>
          ))}

        {forceNeed && (
          <p className="text-xs text-warning">
            {FORCE_NOTE[forceNeed.kind](forceNeed.lockReason)}
          </p>
        )}
        {removing && (
          <p className="text-xs text-muted-foreground">
            Removing a worktree can take a few minutes. You can close this and
            keep working; it stays visible at the top of the repository until it
            finishes.
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {/* Never "Cancel" while a removal runs: closing this dialog is all
                it does — the removal itself can't be called off. */}
            {removing ? "Close" : "Cancel"}
          </Button>
          <Button
            variant="destructive"
            disabled={removing}
            onClick={() => doRemove(forceNeed !== null)}
          >
            {removing && <Spinner data-icon="inline-start" />}
            {forceNeed ? "Force remove" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
