import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  PUBLISH_HOLD_ITEM_REASON,
  refuseWhilePublishing,
} from "@/features/repository/PublishPendingBanner";
import { statusReadFailed } from "@/features/repository/StatusReadError";
import { track } from "@/lib/analytics";
import { triggerAutomations } from "@/lib/automations/runner";
import { requiresPullRequest } from "@/lib/branch-rules/match";
import {
  useEffectiveBranchRules,
  useEffectiveBranchRulesSettling,
} from "@/lib/branch-rules/queries";
import { commitOptionOwed } from "@/lib/commit-options/queries";
import { loadCommitOptions } from "@/lib/commit-options/store";
import { presentError } from "@/lib/error-summary";
import { headBranchPin } from "@/lib/git/api";
import { withCoAuthorTrailers } from "@/lib/git/co-authors";
import {
  amendRunningNow,
  branchPushesSettled,
  branchPushRunningNow,
  commitRunningNow,
  pendingRemoteRenamesNow,
  refreshAfterFailedCommit,
  refuseWhileBranchPushes,
  refuseWhilePinnedBranchPushes,
  refuseWhilePushRuns,
  repoStatusOptions,
  undoRunningNow,
  useCommit,
  useCommitRunning,
  usePush,
  useRepoStatus,
} from "@/lib/git/queries";
import type {
  AmendRace,
  ChangeKind,
  CommitResult,
  FileEntry,
} from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  isOfflineNow,
  OFFLINE_ITEM_REASON,
  refuseWhileOffline,
} from "@/lib/offline-writes";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useAiConfigured, useAiEnabled } from "@/lib/settings/queries";
import { landedIn, originNoteFor } from "@/lib/stores/notifications";
import { commitDraftKey, isEmptyDraft, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastComposedError } from "@/lib/toast";
import { useCommitOptionsControl } from "./commit-options";
import {
  attemptsPush,
  BRANCH_UNREAD,
  headMovedClause,
  type PushPlan,
  pushAddressesLine,
  pushAfterCommitPlan,
  pushMayHaveLanded,
  pushSkipClause,
  retargetedClause,
} from "./push-after-commit";
import { readPushFacts } from "./push-facts";
import { useGenerateCommitMessage } from "./useGenerateCommitMessage";

/** Points the live commit fields at `branchName`'s saved draft. While a remote
 *  rename of the shown branch runs, the status poll reports HEAD under the new
 *  name before the rename settles: the old name's draft moves with it then, once
 *  (the settle's own move does nothing after that), unless a draft is saved under
 *  the new name, which stays until the settle (the act can still fail). What the
 *  new name held is recorded then, so the settle can tell text typed since from it.
 *  `detached` says the status confirmed there is no branch, rather than not having
 *  answered yet. Exported for the rename tests. */
export function useBranchCommitDraft(
  repoPath: string,
  branchName: string | null,
  detached = false,
) {
  const queryClient = useQueryClient();
  const loadCommitDraft = useUiStore((s) => s.loadCommitDraft);
  const noteDetachedHead = useUiStore((s) => s.noteDetachedHead);
  const migrateCommitDraftEarly = useUiStore((s) => s.migrateCommitDraftEarly);
  const noteDraftMetByRename = useUiStore((s) => s.noteDraftMetByRename);
  useEffect(() => {
    if (!branchName) {
      if (detached) noteDetachedHead(repoPath);
      return;
    }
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
    detached,
    queryClient,
    loadCommitDraft,
    noteDetachedHead,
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
      skipHooks: s.commitSkipHooks,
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

/** One branch's pushes after commits, in one checkout. */
interface PushQueue {
  /** The newest landed commit's attempt, while it runs. */
  newest: object | null;
  /** Presses that will push, whose commit hasn't returned. */
  presses: number;
  waiting: (() => void)[];
}

// Module level: the box and the dialog are different mounts, and either can go
// meanwhile. A queue leaves with its last attempt or press.
const pushQueues = new Map<string, PushQueue>();

function pushQueueOf(repoPath: string, branch: string | null) {
  // No branch name is empty, so an unread one shares no other's key.
  const key = commitDraftKey(repoPath, branch ?? "");
  const queue = pushQueues.get(key) ?? {
    newest: null,
    presses: 0,
    waiting: [],
  };
  pushQueues.set(key, queue);
  const prune = () => {
    if (queue.newest === null && queue.presses === 0) pushQueues.delete(key);
  };
  return { queue, prune };
}

/** Files a press whose commit will be pushed; returns its release, called once. */
function filePushPress(repoPath: string, branch: string | null): () => void {
  const { queue, prune } = pushQueueOf(repoPath, branch);
  queue.presses++;
  return () => {
    queue.presses--;
    if (queue.presses > 0) return;
    for (const go of queue.waiting.splice(0)) go();
    prune();
  };
}

/** Files the push of a commit that just landed as its branch's newest. A newer commit
 *  contains it, so the attempt filed then sends and reports for both. */
function beginPushAttempt(repoPath: string, branch: string | null) {
  const { queue, prune } = pushQueueOf(repoPath, branch);
  const attempt = {};
  queue.newest = attempt;
  const isNewest = () => queue.newest === attempt;
  return {
    /** False once a newer attempt is filed, and still after that one ended. */
    isNewest,
    /** Resolves once no press is filed (each has filed its attempt or failed) to
     *  whether one was. */
    pressesOver: () =>
      queue.presses === 0
        ? Promise.resolve(false)
        : new Promise<boolean>((resolve) => {
            queue.waiting.push(() => resolve(true));
          }),
    end: () => {
      if (!isNewest()) return;
      queue.newest = null;
      prune();
    },
  };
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
  const push = usePush(repoPath);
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
  const options = useCommitOptionsControl(
    {
      repo: repoPath,
      head: status.data?.branch,
      statusFailed: statusReadFailed(status),
      amending,
    },
    committing,
  );
  // Unread, a remembered sign-off would silently be left off the commit. A FAILED
  // read doesn't hold: the options act as off, and the surface says so.
  const optionsUnread = options.read === "pending";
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
  useBranchCommitDraft(repoPath, branchName, status.data?.branch?.detached);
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
    !rulesSettling &&
    !optionsUnread;
  const canGenerate = aiEnabled && aiConfigured && stagedCount > 0;
  // Why Commit is refused, most-blocking first: a commit still running, whose
  // press also emptied the title, then the still-unread rules, then the
  // still-unread commit options, then a branch rule or a moved amend target
  // nothing the user types can lift, then the missing title, then the empty stage.
  const commitDisabledReason = ((): string | null => {
    switch (true) {
      case committing:
        return "A commit is running";
      case rulesSettling:
        return "Checking branch protection rules…";
      case optionsUnread:
        return "Reading this repository's commit options…";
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
    if (optionsUnread) return;
    const commitTitle = title.trim();
    const fullBody = withCoAuthorTrailers(body, coAuthors);
    // Snapshot everything the in-flight commit (and its analytics) needs, since
    // we clear the draft *before* the async commit resolves. `draftKey` is
    // captured too so an error restores to this branch's draft even if the user
    // switched branches while the commit was in flight.
    const snapshot = {
      title,
      body,
      coAuthors,
      aiGenerated: commitAiGenerated,
      skipHooks: options.skipHooks,
    };
    const draftKey = activeDraftKey;
    const wasAmending = amendingHash !== null;
    const expectedHead = amendingHash;
    const expectedBranch = amendingBranch;
    const fileCount = stagedCount;
    const { pushPlan } = options;
    const thenPush = pushPlan !== null && attemptsPush(pushPlan);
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
    const releasePress = thenPush ? filePushPress(repoPath, branchName) : null;
    try {
      const result = await commit.mutateAsync({
        title: commitTitle,
        body: fullBody || undefined,
        amend: wasAmending,
        // The backend refuses the amend unless HEAD is still this commit, on the
        // branch HEAD was on when the amend started.
        expectedHead: wasAmending ? expectedHead : undefined,
        expectedBranch: wasAmending ? expectedBranch : undefined,
        noVerify: snapshot.skipHooks,
        signoff: options.signoff,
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
        toast.warning(racedAmendMessage(result.raced, expectedHead), {
          description: originNoteFor(repoPath),
        });
      } else {
        toast.success(
          `${wasAmending ? "Amended" : "Committed"} ${result.hash.slice(0, 7)}${landedIn(repoPath).away}`,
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
      // Last and unawaited: the commit is already reported, and nothing about its
      // push may reach the failure arm below.
      if (thenPush) void pushLanded(branchName, result, pushPlan);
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
      toastErrorFrom(repoPath, e);
      refreshAfterFailedCommit(queryClient, repoPath);
    } finally {
      // Here, where `pushLanded` has filed the attempt: an older one waiting on this
      // press must find it.
      releasePress?.();
    }
  }

  // The push after a commit: only the branch it landed on, at the commit it left there,
  // for `repoPath` whatever is on screen. Never rejects, and ends without a word only
  // when a newer commit's attempt reports or the option was turned off meanwhile.
  // `promised` is the plan the line above Commit showed at the press.
  async function pushLanded(
    branch: string | null,
    landed: CommitResult,
    promised: PushPlan | null,
  ) {
    const { hash, unconfirmed } = landed;
    const attempt = beginPushAttempt(repoPath, branch);
    const committed = () =>
      `Committed ${hash.slice(0, 7)}${landedIn(repoPath).away}`;
    const skipped = (clause: string) =>
      `${committed()}, but its push was skipped: ${clause}`;
    try {
      // Another round only follows a wait: for a press, which is over then, or for a
      // push that started meanwhile, which the round begins by waiting out.
      while (attempt.isNewest()) {
        // Offline, the refusal below answers without a wait.
        if (branch !== null && !isOfflineNow())
          await branchPushesSettled(queryClient, repoPath, branch);
        // Read after the wait, since it and the commit's hooks can take minutes. The
        // remotes and the branch list may come from the cache: the backend refuses a
        // Keep local mark or a removed remote they missed.
        const facts = await readPushFacts(queryClient, repoPath);
        // Last, so nothing is waited for between its answer and the send: turned off
        // in that time, the option would still push.
        const saved = await loadCommitOptions(repoPath).then(
          (o) => o.pushAfterCommit,
          () => null,
        );
        // A save that hasn't settled is behind that read, so what it asks for counts.
        // Never the cached value alone: another window may have saved since.
        const stillOn = commitOptionOwed(repoPath, "pushAfterCommit") ?? saved;
        if (!attempt.isNewest() || stillOn === false) return;
        // The branch alone here: what is in flight is said by the checks below.
        const plan = pushAfterCommitPlan({
          ...facts,
          amending: false,
          offline: false,
          publishing: false,
        });
        const moved =
          branch === null || facts.head === undefined
            ? null
            : headMovedClause(facts.head, branch, hash);
        const stopped = ((): string | null => {
          switch (true) {
            case stillOn === null:
              return "couldn't read the commit options";
            case unconfirmed:
              return "couldn't confirm it's the commit you made";
            // Both rewrite the branch this would send, and the undo has checked that
            // its commit is on no remote.
            case amendRunningNow(queryClient, repoPath):
              return "an amend is running";
            case undoRunningNow(queryClient, repoPath):
              return "an undo is running";
            case branch === null || facts.head === undefined:
              return BRANCH_UNREAD;
            default:
              return (
                moved ??
                pushSkipClause(plan) ??
                retargetedClause(plan, branch, promised)
              );
          }
        })();
        // What moved it can be a commit whose call hasn't returned: that one reports
        // once it lands, and one that failed leaves this one to send, or to say why not.
        const byCommit = moved !== null && (unconfirmed || stopped === moved);
        if (byCommit && (await attempt.pressesOver())) continue;
        if (stopped !== null || branch === null || plan.kind !== "push") {
          toast.warning(skipped(stopped ?? BRANCH_UNREAD));
          return;
        }
        // Nothing is awaited from the amend and undo checks to the send.
        if (
          !isOfflineNow() &&
          branchPushRunningNow(queryClient, repoPath, branch)
        )
          continue;
        const pushParked = skipped("another push is running");
        if (
          refuseWhileOffline(skipped(OFFLINE_ITEM_REASON)) ||
          refuseWhilePushRuns(queryClient, repoPath, pushParked) ||
          refuseWhilePublishing(
            queryClient,
            repoPath,
            skipped(PUBLISH_HOLD_ITEM_REASON),
          ) ||
          refuseWhileBranchPushes(queryClient, repoPath, branch, branch, {
            message: pushParked,
          })
        )
          return;
        const pin = { branch, hash };
        const sent = push.mutateAsync({
          setUpstream: false,
          branch: pin.branch,
          remote: plan.remote,
          remoteBranch: plan.branch,
          startedOn: pin.branch,
          expectedBranch: pin.branch,
          expectedHead: pin.hash,
          updateOnly: true,
        });
        try {
          await sent;
        } catch (e) {
          const movedSince = await pushMovedClause(e, branch, hash);
          if (movedSince !== null && (await attempt.pressesOver())) continue;
          if (!attempt.isNewest()) return;
          if (movedSince !== null) {
            toast.warning(skipped(movedSince));
            return;
          }
          toastComposedError({
            title: pushMayHaveLanded(e)
              ? `${committed()}. The push may not have gone through`
              : `${committed()}, but it wasn't pushed`,
            errors: [e],
            description: pushAddressesLine(e) ?? presentError(e).summary,
          });
          return;
        }
        if (attempt.isNewest())
          toast.success(
            `Pushed ${branch} to ${plan.target}${landedIn(repoPath).away}`,
          );
        return;
      }
    } finally {
      attempt.end();
    }
  }

  // The backend's pin refusals speak of a confirm nobody saw here, and a moved
  // HEAD's doesn't say where it went. Null for any other failure.
  async function pushMovedClause(
    e: unknown,
    branch: string,
    hash: string,
  ): Promise<string | null> {
    if (!isAppError(e)) return null;
    if (e.kind === "pushTipMoved")
      return `${branch} is no longer at that commit`;
    if (e.kind !== "pushHeadMoved") return null;
    try {
      const { branch: head } = await repoStatusOptions(repoPath).queryFn();
      // HEAD is back by now, and whether it was detached or on another branch is
      // gone with it.
      return (
        headMovedClause(head, branch, hash) ??
        `${branch} wasn't checked out at that moment`
      );
    } catch {
      return BRANCH_UNREAD;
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
    options,
    aiEnabled,
    aiConfigured,
    generate,
    cancel,
    generating,
    doCommit,
  };
}
