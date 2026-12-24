import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { track } from "@/lib/analytics";
import { triggerAutomations } from "@/lib/automations/runner";
import { requiresPullRequest } from "@/lib/branch-rules/match";
import {
  useEffectiveBranchRules,
  useEffectiveBranchRulesSettling,
} from "@/lib/branch-rules/queries";
import { headBranchPin } from "@/lib/git/api";
import { coAuthorTrailers } from "@/lib/git/co-authors";
import {
  commitRunningNow,
  pendingRemoteRenamesNow,
  refuseWhilePinnedBranchPushes,
  repoKeys,
  useCommit,
  useCommitRunning,
  useRepoStatus,
} from "@/lib/git/queries";
import type { AmendRace, ChangeKind, FileEntry } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useAiConfigured, useAiEnabled } from "@/lib/settings/queries";
import { originNoteFor } from "@/lib/stores/notifications";
import { commitDraftKey, isEmptyDraft, useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { useGenerateCommitMessage } from "./useGenerateCommitMessage";

/** Points the live commit fields at `branchName`'s saved draft. While a remote
 *  rename of the shown branch runs, the status poll reports HEAD under the new
 *  name before the rename settles: the old name's draft moves with it then, once
 *  (the settle's own move does nothing after that), unless a draft is saved under
 *  the new name, which stays until the settle (the act can still fail). What the
 *  new name held is recorded then, so the settle can tell text typed since from it.
 *  Exported for the rename tests. */
export function useBranchCommitDraft(
  repoPath: string,
  branchName: string | null,
) {
  const queryClient = useQueryClient();
  const loadCommitDraft = useUiStore((s) => s.loadCommitDraft);
  const migrateCommitDraftEarly = useUiStore((s) => s.migrateCommitDraftEarly);
  const noteDraftMetByRename = useUiStore((s) => s.noteDraftMetByRename);
  useEffect(() => {
    if (!branchName) return;
    // Read at run time: the other commit surface may have moved it already.
    const { activeDraftKey: active, commitDrafts } = useUiStore.getState();
    const newKey = commitDraftKey(repoPath, branchName);
    const renames = pendingRemoteRenamesNow(queryClient, repoPath).filter(
      (p) => p.newName === branchName,
    );
    const renaming = renames.find((p) => {
      const oldKey = commitDraftKey(repoPath, p.oldName);
      return (
        commitDrafts[newKey] === undefined &&
        // The fields show the old name's draft, or another key's (a
        // repository round trip) while the old name's draft is saved.
        (active === oldKey ||
          (active !== newKey && commitDrafts[oldKey] !== undefined))
      );
    });
    if (renaming)
      migrateCommitDraftEarly(repoPath, renaming.oldName, branchName);
    else if (renames.length > 0 && active !== newKey)
      noteDraftMetByRename(newKey);
    loadCommitDraft(newKey);
  }, [
    repoPath,
    branchName,
    queryClient,
    loadCommitDraft,
    migrateCommitDraftEarly,
    noteDraftMetByRename,
  ]);
}

/** Why an amend holds, for the surfaces' banner: the commit moved, then the branch;
 *  `"none"` while it can run, or when not amending. */
export type AmendHold = "none" | "commit" | "branch";

/** The report for an amend that landed after another Git process moved HEAD: where
 *  it landed (another branch, then a detached HEAD) outranks the commit it rewrote,
 *  and a commit the reflog couldn't name, or a pin that was never read, takes the
 *  generic form. */
function racedAmendMessage(
  raced: AmendRace,
  expectedHead: string | null,
): string {
  if (raced.branch !== null) {
    return `The branch switched to ${raced.branch} before the amend ran, so the amend landed there. The commit it replaced is in the reflog.`;
  }
  if (raced.detached) {
    return "HEAD was detached before the amend ran, so the amend landed there. The commit it replaced is in the reflog.";
  }
  if (raced.rewrote !== null && expectedHead !== null) {
    return `Another Git process committed first, so the amend rewrote ${raced.rewrote.slice(0, 7)} instead of ${expectedHead.slice(0, 7)}. The original ${raced.rewrote.slice(0, 7)} is in the reflog.`;
  }
  return "Another Git process committed first, so the amend rewrote a different commit than the one shown. The original is in the reflog.";
}

/** Whether the commit dialog is still the opening a commit was pressed in, with
 *  nothing in it now: a commit that lands may close only that one. */
function dialogStillEmpty(session: number): boolean {
  const s = useUiStore.getState();
  return (
    s.commitDialogSession === session &&
    !s.generating &&
    isEmptyDraft({
      title: s.commitTitle,
      body: s.commitBody,
      coAuthors: s.commitCoAuthors,
      aiGenerated: s.commitAiGenerated,
      amendingHash: s.amendingHash,
      amendingBranch: s.amendingBranch,
    })
  );
}

/** Whether the running generation writes the draft pending commit `id` was pressed
 *  under. Repositories with no named branch loaded share the null key, so there the
 *  one on screen decides. */
function generationWritesDraftOf(id: number): boolean {
  const s = useUiStore.getState();
  const pending = s.pendingCommits[id];
  return (
    s.generating &&
    pending !== undefined &&
    pending.key === s.generatingDraftKey &&
    (pending.key !== null || pending.repoPath === s.repoPath)
  );
}

/**
 * The commit machinery behind both composing surfaces — the inline CommitBox and
 * the pop-out CommitDialog. Every field it exposes reads the shared ui-store
 * draft rather than local state, so the two stay in sync by construction and a
 * generation streams into whichever is on screen.
 *
 * The inline box registers the `commit` / `generate-commit-message` actions while
 * `active`. The dialog (`inDialog`) registers its open-state pair inside its
 * own content, where the modal scope makes them its own; here it keeps both
 * registered at page level, `commit` enabled only for the closed-state fallback
 * and `generate-commit-message` never, so the chords stay consumed on every
 * tab.
 */
export function useCommitSubmit(
  repoPath: string,
  {
    active = true,
    commitHotkeyFallback = false,
    inDialog = false,
    onCommitted,
  }: {
    /** Whether this surface is on screen: the inline box for as long as it's
     *  mounted, the dialog while open. For the dialog it only decides the
     *  closed-state fallback below. */
    active?: boolean;
    /** Keeps the `commit` chord alone live while this surface is closed, for
     *  the state where NO commit surface is mounted to hold it. Commit-only by
     *  design: a generation streams into a field, so it needs one on screen. */
    commitHotkeyFallback?: boolean;
    /** The dialog's instance: its open-state registrations live in its content
     *  (a page-level entry is inert under the dialog's own modal). */
    inDialog?: boolean;
    /** Runs when a commit lands, unless the dialog was reopened since the press or
     *  holds a new message: the dialog closes itself on it. */
    onCommitted?: () => void;
  } = {},
) {
  const queryClient = useQueryClient();
  const status = useRepoStatus(repoPath);
  const commit = useCommit(repoPath);
  const committing = useCommitRunning(repoPath);
  const title = useUiStore((s) => s.commitTitle);
  const body = useUiStore((s) => s.commitBody);
  const amendingHash = useUiStore((s) => s.amendingHash);
  const amendingBranch = useUiStore((s) => s.amendingBranch);
  const coAuthors = useUiStore((s) => s.commitCoAuthors);
  const setCommitTitle = useUiStore((s) => s.setCommitTitle);
  const setCommitBody = useUiStore((s) => s.setCommitBody);
  const setCoAuthors = useUiStore((s) => s.setCommitCoAuthors);
  const clearCommitDraft = useUiStore((s) => s.clearCommitDraft);
  const clearAmending = useUiStore((s) => s.clearAmending);
  const filePendingCommit = useUiStore((s) => s.filePendingCommit);
  const dropPendingCommit = useUiStore((s) => s.dropPendingCommit);
  const restoreCommitDraft = useUiStore((s) => s.restoreCommitDraft);
  const activeDraftKey = useUiStore((s) => s.activeDraftKey);
  const commitAiGenerated = useUiStore((s) => s.commitAiGenerated);
  const { generate, cancel, generating } = useGenerateCommitMessage(repoPath);
  const aiEnabled = useAiEnabled();
  const aiConfigured = useAiConfigured();
  const rulesConfig = useEffectiveBranchRules(repoPath);
  // While either rules scope is on its FIRST read the effective config stands in
  // as empty, so `locked` is vacuously false — commit holds on this instead.
  const rulesSettling = useEffectiveBranchRulesSettling(repoPath);

  const amending = amendingHash !== null;
  const branchName = status.data?.branch?.name ?? null;
  // The amend target is no longer HEAD; a null oid (unborn) holds too. Off while
  // status is unread, where the backend's expected-HEAD check is the backstop.
  // Cached status right after a repo switch can read "not moved" until the mount
  // refetch lands; that same check covers the window.
  const headMoved =
    amending &&
    status.data !== undefined &&
    status.data.branch?.oid !== amendingHash;
  // A switch between named branches loads the other branch's draft, but detaching
  // or reattaching HEAD keeps this one (no branch name to key by), so the branch
  // pin holds that flip here. A null pin (status unread at amend start) never does.
  const shownHead = status.data?.branch;
  const branchMoved =
    amending &&
    amendingBranch !== null &&
    shownHead != null &&
    headBranchPin(shownHead) !== amendingBranch;
  const amendHeld = headMoved || branchMoved;
  const amendHold = ((): AmendHold => {
    switch (true) {
      case headMoved:
        return "commit";
      case branchMoved:
        return "branch";
      default:
        return "none";
    }
  })();

  // Point the commit surfaces at this repo+branch's saved draft. Drafts are kept
  // per repo+branch, so switching repos/branches preserves each in-progress
  // message instead of clearing it. Idempotent (loadCommitDraft no-ops on the
  // active key), so the two surfaces running it together costs nothing — and the
  // dialog's copy keeps the key current while the box is Activity-hidden.
  useBranchCommitDraft(repoPath, branchName);
  // A "require pull request" rule locks the branch against direct commits.
  const locked = branchName
    ? requiresPullRequest(rulesConfig, branchName)
    : false;
  // Narrowed at the filter, so consumers read `staged` as a plain ChangeKind and
  // can't paper over a mis-typed entry with a fallback kind.
  const stagedEntries: (FileEntry & { staged: ChangeKind })[] =
    status.data?.entries.filter(
      (e): e is FileEntry & { staged: ChangeKind } => e.staged !== null,
    ) ?? [];
  const stagedCount = stagedEntries.length;
  // amending without staged changes is valid (message-only edit)
  const canCommit =
    title.trim().length > 0 &&
    (stagedCount > 0 || amending) &&
    !committing &&
    !locked &&
    !amendHeld &&
    !rulesSettling;
  const canGenerate = aiEnabled && aiConfigured && stagedCount > 0;
  // Why Commit is refused, most-blocking first: a commit still running, whose
  // press also emptied the title, then the still-unread rules, then a branch rule
  // or a moved amend target nothing the user types can lift, then the missing
  // title, then the empty stage.
  const commitDisabledReason = ((): string | null => {
    switch (true) {
      case committing:
        return "A commit is running";
      case rulesSettling:
        return "Checking branch protection rules…";
      case locked:
        return "This branch requires changes via a pull request";
      case headMoved:
        return "The latest commit changed since you started amending";
      case branchMoved:
        return "The checked-out branch changed since you started amending";
      case title.trim().length === 0:
        return "Enter a commit title first";
      case stagedCount === 0 && !amending:
        return "Stage changes to commit";
      default:
        return null;
    }
  })();
  const commitLabel = amending
    ? "Amend last commit"
    : `Commit${stagedCount > 0 ? ` (${stagedCount})` : ""}${
        branchName ? ` to ${branchName}` : ""
      }`;

  // The commit hotkey (Ctrl+Enter by default) fires through the global
  // dispatcher even from the title/body fields — modifier combos are
  // allowed in text fields — so rebinding it in Settings works everywhere.
  const commitSurfaceLive = inDialog
    ? !active && commitHotkeyFallback
    : active || commitHotkeyFallback;
  useHotkeyAction(
    "commit",
    doCommit,
    commitSurfaceLive && canCommit && !generating,
  );
  useHotkeyAction(
    "generate-commit-message",
    generate,
    !inDialog && active && canGenerate && !generating,
  );

  // Held, HEAD moved or switched without the user choosing to stop, so only amend
  // mode ends and the box keeps whatever it holds; unheld, stopping is the user's
  // choice and clears the draft.
  function stopAmending() {
    if (amendHeld) clearAmending();
    else clearCommitDraft();
  }

  // Awaited rather than per-call callbacks: both hosts can go while the commit
  // is in flight (the dialog closes itself, the inline box rides an
  // <Activity>-hidden tab), and react-query drops per-call callbacks once the
  // observer has no listeners.
  async function doCommit() {
    // The other surface's press can be newer than the render behind this one.
    if (commitRunningNow(queryClient, repoPath)) return;
    // Belt for a gate that flipped under an open surface: `canCommit` disables
    // the button and hotkey, but between the render that enabled them and the
    // press the rules can settle to "locked", or a status read can move HEAD
    // off the amend target.
    if (rulesSettling || locked || amendHeld) return;
    const commitTitle = title.trim();
    // Trailers must be the final paragraph of the message.
    const fullBody = [body.trim(), coAuthorTrailers(coAuthors)]
      .filter(Boolean)
      .join("\n\n");
    // Snapshot everything the in-flight commit (and its analytics) needs, since
    // we clear the draft *before* the async commit resolves. `draftKey` is
    // captured too so an error restores to this branch's draft even if the user
    // switched branches while the commit was in flight.
    const snapshot = { title, body, coAuthors, aiGenerated: commitAiGenerated };
    const draftKey = activeDraftKey;
    const wasAmending = amendingHash !== null;
    const expectedHead = amendingHash;
    const expectedBranch = amendingBranch;
    const fileCount = stagedCount;
    // An amend rewrites the branch's tip, so it waits for a push of that branch;
    // refused, the draft and amend mode stay. A plain commit only adds one.
    if (
      wasAmending &&
      refuseWhilePinnedBranchPushes(
        queryClient,
        repoPath,
        amendingBranch ?? (shownHead != null ? headBranchPin(shownHead) : null),
      )
    )
      return;
    // Clear optimistically so the fields empty the instant you commit (GitHub
    // Desktop feel) instead of snapping empty once the commit resolves. Also
    // flips canCommit false, which blocks an accidental double-submit.
    clearCommitDraft();
    const pending = filePendingCommit(repoPath, draftKey);
    const dialogSession = useUiStore.getState().commitDialogSession;
    try {
      const result = await commit.mutateAsync({
        title: commitTitle,
        body: fullBody || undefined,
        amend: wasAmending,
        // The backend refuses the amend unless HEAD is still this commit, on the
        // branch HEAD was on when the amend started.
        expectedHead: wasAmending ? expectedHead : undefined,
        expectedBranch: wasAmending ? expectedBranch : undefined,
      });
      // First, so the pop-out closes the instant the commit lands rather
      // than behind the reporting work below.
      if (dialogStillEmpty(dialogSession)) onCommitted?.();
      dropPendingCommit(pending);
      if (!wasAmending) {
        track({
          name: "commit_created",
          properties: {
            file_count: fileCount,
            has_ai_message: snapshot.aiGenerated,
            has_co_authors: snapshot.coAuthors.length > 0,
          },
        });
      }
      // A raced amend still landed, so it closes and clears like any other; only the
      // report differs, a warning since the commit itself succeeded.
      if (result.raced) {
        toast.warning(racedAmendMessage(result.raced, expectedHead));
      } else {
        toast.success(
          `${wasAmending ? "Amended" : "Committed"} ${result.hash.slice(0, 7)}`,
        );
      }
      // Amending rewrites an existing commit; only new commits fire
      // on-commit automations.
      if (!wasAmending) {
        triggerAutomations({
          kind: "commit",
          repoPath,
          hash: result.hash,
          title: commitTitle,
          branch: branchName ?? "",
        });
      }
    } catch (e) {
      // The commit failed — put the message back so it isn't lost (restores
      // amending mode too).
      const restore = () =>
        restoreCommitDraft(
          { ...snapshot, amendingHash, amendingBranch },
          pending,
        );
      // Each chunk of a generation replaces its draft's whole message, so the
      // restore waits for a run on this draft to end.
      if (generationWritesDraftOf(pending)) {
        const unsubscribe = useUiStore.subscribe((s) => {
          if (s.generating) return;
          unsubscribe();
          restore();
        });
      } else restore();
      const originNote = originNoteFor(repoPath);
      if (originNote) toastErrorWithNote(e, originNote);
      else toastError(e);
      // A failed commit doesn't refresh status, so a moved HEAD would otherwise
      // stay unheld until the next poll.
      void queryClient.invalidateQueries({
        queryKey: repoKeys.status(repoPath),
      });
    }
  }

  return {
    title,
    body,
    coAuthors,
    setCommitTitle,
    setCommitBody,
    setCoAuthors,
    stopAmending,
    amending,
    amendingHash,
    /** Amending, but HEAD is no longer `amendingHash` (`"commit"`) or no longer on
     *  the branch the amend started on (`"branch"`): the commit holds. `"none"`
     *  otherwise. */
    amendHold,
    branchName,
    locked,
    stagedEntries,
    stagedCount,
    canCommit,
    /** AI is on, a provider is set up, and there's something to describe. */
    canGenerate,
    commitDisabledReason,
    /** "Commit (3) to main" / "Amend last commit" — one label for both surfaces. */
    commitLabel,
    committing,
    aiEnabled,
    aiConfigured,
    generate,
    cancel,
    generating,
    doCommit,
  };
}
