import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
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
import { keptLocalPromoteReason } from "@/features/repository/keep-local-copy";
import { refuseWhilePublishing } from "@/features/repository/PublishPendingBanner";
import { createdNumberOf } from "@/lib/attachments/references";
import {
  BRANCH_PUSHED_FAILED_LEAD,
  mayHaveLanded,
  presentError,
} from "@/lib/error-summary";
import { forgePrComment } from "@/lib/git/api";
import {
  branchesOptions,
  remotesOptions,
  repoStatusOptions,
  useBranches,
  useCreatePr,
  useForgeStatus,
} from "@/lib/git/queries";
import { type Branch, providerLabel, type RepoStatus } from "@/lib/git/types";
import {
  createFailedAtPush,
  createTimedOutAtPush,
  notifyPrCreateFailed,
  prCreateFailedSentence,
} from "@/lib/notifications/pr-create-failed";
import {
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastErrorFrom } from "@/lib/origin-toast";
import { withCrossNameGuidance } from "@/lib/pulls/cross-name-create";
import {
  LOCAL_PR_MERGED_REFUSAL,
  type LocalPr,
  type LocalPrActHold,
  localPrActHold,
  localPrActRefusal,
  UPDATE_UNFINISHED_REASON,
} from "@/lib/pulls/local";
import { prRef } from "@/lib/pulls/pr-state";
import { useUpdateLocalPr } from "@/lib/pulls/queries";
import { useSetRepoLens } from "@/lib/repo-lens/queries";
import { landedIn, repoNameFromPath } from "@/lib/stores/notifications";
import {
  LANE_BLOCKED_HINT,
  markPrCreated,
  prCreateStartedAt,
  settlePrCreate,
  startPrCreate,
  usePrCreatePhase,
} from "@/lib/stores/pr-create";
import { armPrCreateHandOff } from "@/lib/stores/pr-create-handoff";
import { useUiStore } from "@/lib/stores/ui";
import {
  toastComposedError,
  toastError,
  toastErrorWithNote,
} from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  heldButtonRender,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useRetained } from "@/lib/use-retained";
import { cn } from "@/lib/utils";

/** The toast title of a promote whose new pull request's number couldn't be
 *  read, naming the steps it skipped: they link to or comment on that number. */
function numberlessPromoteTitle(opened: string, hadComments: boolean) {
  const skipped = hadComments
    ? "Its comments weren't carried over and the local pull request isn't linked to it."
    : "The local pull request isn't linked to it.";
  return `${opened}, but its number couldn't be read. ${skipped}`;
}

/**
 * Publishes a local PR to the repo's provider (GitHub, GitLab, or Bitbucket):
 * closes the local PR FIRST, then pushes the head branch, opens a real PR/MR with
 * the same title/description, links the local PR to its successor and
 * **re-posts its comments** (so nothing is lost). Closing first means a dropped
 * connection can't leave both copies open; a create that fails reopens it. Fires
 * no automations — the local PR's creation was the pr-open trigger point (see
 * CreateLocalPrDialog), so promoting it would double-run them.
 */
export function PromoteLocalPrDialog({
  repoPath,
  pr,
  open,
  onOpenChange,
  finalFocus,
}: {
  repoPath: string;
  pr: LocalPr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus lands when the dialog closes (Base UI's `finalFocus`), given
   *  the dialog's popup; absent = the default return to the element that
   *  opened it. */
  finalFocus?: (popup: HTMLElement | null) => boolean;
}) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const createPr = useCreatePr(repoPath);
  const update = useUpdateLocalPr(repoPath);
  const queryClient = useQueryClient();
  const selectPrWithAlign = useUiStore((s) => s.selectPrWithAlign);
  const setLens = useSetRepoLens(repoPath);
  const forge = useForgeStatus(repoPath);
  const isGitLab = forge.data?.provider === "gitlab";
  // The label names the detected forge (all three); the noun stays two-way
  // because only GitLab calls it a merge request.
  const provider = forge.data?.provider;
  const remoteLabel = providerLabel(provider);
  // Both toasts' View, named only once the forge status has answered:
  // `providerLabel` defaults to GitHub, and nothing gates this flow on the status.
  const forgeViewLabel = forge.data ? `View on ${remoteLabel}` : undefined;
  const prNoun = isGitLab ? "merge request" : "pull request";
  const [draft, setDraft] = useState(false);
  // The publish in flight, set for its whole run (comment carry included): its
  // repo and local PR, since the host reuses this dialog across the local PRs of
  // one repository (a switch remounts it), and the comment count it carries, which
  // the dialog keeps showing while its back-link lands. Any other PR's dialog
  // holds only its Publish.
  const [pendingPub, setPendingPub] = useState<{
    repo: string;
    prId: string;
    count: number;
  } | null>(null);
  const ownPub =
    pendingPub !== null &&
    pendingPub.repo === repoPath &&
    pendingPub.prId === pr.id
      ? pendingPub
      : null;
  // One slot tracks one run, and a repository switch drops it with the dialog.
  const otherPublishing = pendingPub !== null && ownPub === null;
  // Shares the PR-create lane with CreatePrDialog: both push the same head and
  // open a PR for it, so either one holding the lane blocks the other (and
  // paints the same strip above the panels). The lane guards through the whole
  // catch-up window after the forge answers, not just while the call runs, so
  // the hint reads the PHASE — non-null exactly while the lane still blocks,
  // which a guard-released hold does not. `ownPub === null` narrows it to the
  // RE-ENTRY case: promote claims the lane synchronously, so a phase is also
  // present during this dialog's own run, where the own slot is what to show.
  // A repo switch remounts this dialog (the host keys it) and drops the slot, so a
  // return mid-publish is expected to land here: the lane holds Publish with
  // Cancel live and no own spinner, and the paused copy can't show (the run's
  // create belongs to the old instance).
  const lanePhase = usePrCreatePhase(repoPath, pr.head);
  const creatingElsewhere = lanePhase !== null && ownPub === null;
  const laneHint = creatingElsewhere
    ? LANE_BLOCKED_HINT[lanePhase](prNoun)
    : null;
  const shownPending = useRetained(ownPub !== null, open);
  const shownOtherPublishing = useRetained(otherPublishing, open);
  const shownCreatingElsewhere = useRetained(creatingElsewhere, open);
  const shownLaneHint = useRetained(laneHint, open);
  const creatingHintId = useId();
  // Publish pushes and opens a PR, so it holds offline rather than park — a
  // parked create would keep the run's slot set, locking Cancel until reconnect.
  const offlineHold = useOfflineHold();
  // A refused publish leaves the dialog open over a record that may never take another. This
  // dialog's own run closes the record itself, so it holds nothing until that run is over.
  const recordHold = (() => {
    switch (ownPub === null ? localPrActHold(pr, pr) : null) {
      case null:
        return undefined;
      case "not-open":
        return pr.status === "merged"
          ? LOCAL_PR_MERGED_REFUSAL.publish
          : localPrActRefusal("not-open", "publish");
      default:
        return UPDATE_UNFINISHED_REASON;
    }
  })();
  const shownRecordHold = useRetained(recordHold, open);
  // Why Cancel and Publish hold during this dialog's own run: a create that parks
  // anyway (the connection dropped after the press) says it is waiting, not running.
  const pendingReason =
    ownPub === null
      ? undefined
      : pendingWriteReason(createPr.isPaused, `Creating the ${prNoun}…`);
  const shownPendingReason = useRetained(pendingReason, open);
  // Publishing pushes the head, which Keep local refuses. The live value gates
  // the press; the retained one only keeps the look through the close fade.
  const branches = useBranches(repoPath);
  const headKeptLocal =
    branches.data?.some((b) => b.name === pr.head && b.keepLocal) === true;
  const shownHeadKeptLocal = useRetained(headKeptLocal, open);

  // Visible comments, in order — skip empty + hidden (collapsed) ones.
  const carried = pr.comments.filter((c) => c.body.trim() && !c.hidden);
  // While this PR's run is in flight, the count is the one it carries.
  const shownCarriedCount = useRetained(
    ownPub ? ownPub.count : carried.length,
    open,
  );

  /** Whether a settle may still close and navigate: its repo is the live one AND
   *  this local PR is still selected. The host keeps one `promoteOpen` state and
   *  blanks it when the selection moves, so a close landing on another pull
   *  request's confirm would shut a dialog the user opened for something else.
   *  Read after the await, from the store, never from render. */
  function stillOnThisPr(live: boolean): boolean {
    const { selectedPr } = useUiStore.getState();
    return live && selectedPr?.kind === "local" && selectedPr.id === pr.id;
  }

  // The local writes promotion makes, one per step. Each is a functional update,
  // so a concurrent MCP edit to the same record survives it.

  /** Rejects over a record that no longer takes this publish, or whose branches are not the
   *  ones it sends, and leaves it as it is. The answer is kept from inside the write: a
   *  record it closed would read as no longer open. */
  async function closeLocal(closedAt: string) {
    let hold = null as LocalPrActHold | null;
    const written = await update.mutateAsync({
      id: pr.id,
      mutate: (cur) => {
        hold = localPrActHold(cur, pr);
        return hold === null ? { ...cur, status: "closed", closedAt } : cur;
      },
      // The create that follows sends the branch out, so this write rests on the file, read in
      // the same step. The others lead to nothing outside, and may go by memory.
      fromFile: true,
    });
    if (written.status === "merged")
      throw new Error(LOCAL_PR_MERGED_REFUSAL.publish);
    if (hold !== null) throw new Error(localPrActRefusal(hold, "publish"));
  }

  function linkLocal(body: string) {
    return update.mutateAsync({
      id: pr.id,
      mutate: (cur) => ({
        ...cur,
        comments: [
          ...cur.comments,
          {
            id: crypto.randomUUID(),
            body,
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
  }

  /** Undoes {@link closeLocal} after a create call that rejected, with no remote
   *  pull request known to exist. It
   *  touches only status/closedAt, and only while the record still carries this
   *  flow's close: anything else changed it since, and that change wins. */
  function reopenLocal(
    closedAt: string,
    prior: Pick<LocalPr, "status" | "closedAt">,
  ) {
    return update.mutateAsync({
      id: pr.id,
      mutate: (cur) =>
        cur.status === "closed" && cur.closedAt === closedAt
          ? { ...cur, status: prior.status, closedAt: prior.closedAt }
          : cur,
    });
  }

  async function promote() {
    // The look is retained through the close fade; these live gates add `open`
    // and one run at a time, since `pendingPub` holds a single run.
    if (!open || pendingPub !== null) return;
    // Ahead of the local close, so a kept-local head never closes the local PR.
    if (headKeptLocal) {
      toast.info(keptLocalPromoteReason(pr.head));
      return;
    }
    if (refuseWhileOffline()) return;
    // The create pushes its head, which a running repository publish holds.
    if (refuseWhilePublishing(queryClient, repoPath)) return;
    // Fire-time admission, claimed before the first await: the push plus the
    // forge call outlives this dialog, and a second create for the same head
    // would queue on the repo lock and then open a duplicate PR.
    const refusal = startPrCreate(repoPath, pr.head, pr.base, {
      title: pr.title,
      draft,
      // Promotion always publishes to the fork's own remote.
      lens: "origin",
      noun: prNoun,
    });
    if (refusal) {
      toast.error(refusal);
      return;
    }
    // Captured before any await, so the `finally` arms exactly this claim.
    const claimedAt = prCreateStartedAt(repoPath, pr.head);
    // "release", not "error": a failed promote produced no draft, so it frees
    // the lane without latching over a real create failure for this branch.
    let outcome: "success" | "release" = "release";
    // The host offers Publish only on an open PR; this is what a failed create
    // restores, and `closedAt` stays null until the local close has landed.
    const prior = { status: pr.status, closedAt: pr.closedAt };
    let closedAt: string | null = null;
    // Once the remote PR exists, later steps (the back-link, comment carry-over)
    // failing must NOT re-arm the submit — retrying would open a duplicate.
    // Track it so the catch can disclose instead of re-running.
    let created: { number: number; url: string } | null = null;
    let failedStep = "linking the local pull request";
    setPendingPub({ repo: repoPath, prId: pr.id, count: carried.length });
    try {
      // Closed before the create: the local close lands even offline, so a
      // connection lost mid-flow can't leave this PR open beside its successor.
      const stamp = new Date().toISOString();
      await closeLocal(stamp);
      closedAt = stamp;
      // A publish can start during the close; refused, the PR reopens through
      // its own try, so a reopen failure never reaches the create's catch.
      if (refuseWhilePublishing(queryClient, repoPath)) {
        try {
          await reopenLocal(closedAt, prior);
        } catch (e) {
          toastError(e);
        }
        return;
      }
      const createdRef = await createPr.mutateAsync({
        base: pr.base,
        head: pr.head,
        title: pr.title,
        body: pr.body,
        draft,
      });
      const { url } = createdRef;
      outcome = "success";
      // The PR exists but its number couldn't be read: the local close already
      // records the promote, and nothing may link to, comment on or select PR 0.
      const number = createdNumberOf(createdRef);
      if (number === null) {
        const { live, away } = landedIn(repoPath);
        const title = numberlessPromoteTitle(
          `Opened ${prNoun}${away}`,
          carried.length > 0,
        );
        toast.warning(title, {
          description: url || undefined,
          action: url
            ? {
                label: forgeViewLabel ?? "View",
                onClick: () => openExternalUrl(url),
              }
            : undefined,
        });
        if (stillOnThisPr(live)) flushSync(() => onOpenChange(false));
        return;
      }
      created = { number, url };
      // Flip the lane HERE, not in the finally: the comment carry-over below can
      // run long, and the strip would sit on "creating" with the number already
      // known. The watcher itself arms in the finally, once those steps are done.
      markPrCreated(repoPath, pr.head, { number, url });
      // The back-link before the carry, so a carry failure still leaves it.
      await linkLocal(
        `Promoted to ${remoteLabel} ${prNoun} [${prRef(provider, number)}](${url}).`,
      );
      // Carry the local comments over, in order, so none are lost.
      failedStep = "carrying over comments";
      for (const c of carried) {
        await forgePrComment(repoPath, number, c.body, undefined, "origin");
      }
      // One read for both halves: the toast is unconditional and names the repo
      // when it isn't the one on screen, while the navigation below only lands
      // while this repo and this local PR still are. That navigation is the lens
      // flip plus the selection plus the close, and this continuation outlives
      // both a repo switch and a move to another pull request: landed elsewhere
      // they would close a dialog the user reopened there and pull them back.
      const { live, away } = landedIn(repoPath);
      toast.success(`Opened ${prNoun} ${prRef(provider, number)}${away}`, {
        description: url,
        action: {
          label: forgeViewLabel ?? "View",
          onClick: () => openExternalUrl(url),
        },
      });
      // The promoted PR lives on the fork (origin) — force the origin lens so the
      // Pulls tab shows it (clearing any stale remote selection) before selecting.
      if (stillOnThisPr(live)) {
        // A settle's close must commit before the finally's `setPendingPub(null)`
        // renders while open, or the twins retain the re-entry hint through the
        // fade.
        flushSync(() => onOpenChange(false));
        setLens("origin");
        selectPrWithAlign({ kind: "remote", id: String(number) });
      }
    } catch (e) {
      if (created === null) {
        // A renamed copy's refusal names the control this head's routing
        // offers. Every toast form and the notification carry this one sentence.
        // Status and remotes come from the cache at the refusal, and branches
        // from the cache, else the render's list; no read adds an observer, and
        // an unread entry words the terminal remedy.
        const guided = withCrossNameGuidance(e, {
          head: queryClient.getQueryData<RepoStatus>(
            repoStatusOptions(repoPath).queryKey,
          )?.branch,
          branches:
            queryClient.getQueryData<Branch[]>(
              branchesOptions(repoPath).queryKey,
            ) ?? branches.data,
          remoteNames: queryClient.getQueryData<string[]>(
            remotesOptions(repoPath).queryKey,
          ),
        });
        // The create call rejected and no remote PR is known to exist: keep the
        // dialog open either way (a may-have-landed error says to check before
        // retrying). A failed local close attempted no create: nothing to undo.
        if (closedAt === null) {
          toastErrorFrom(repoPath, guided);
          return;
        }
        // Reopened BEFORE the toast, so the retry-capable dialog sits over a
        // record that reads open again.
        let reopenError: unknown = null;
        try {
          await reopenLocal(closedAt, prior);
        } catch (err) {
          reopenError = err;
        }
        if (reopenError === null) {
          // New pull request's note: the branch named, the push failure said,
          // and the repo named when the settle lands elsewhere. No note when the
          // write may have landed (the error says to check).
          const awayRepo = landedIn(repoPath).live
            ? null
            : repoNameFromPath(repoPath);
          if (mayHaveLanded(guided)) {
            if (awayRepo) toastErrorWithNote(guided, `In ${awayRepo}`);
            else toastError(guided);
          } else {
            const sentence = prCreateFailedSentence(prNoun, pr.head, guided);
            toastErrorWithNote(
              guided,
              awayRepo
                ? `In ${awayRepo}, ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}.`
                : `${sentence}.`,
            );
          }
        } else {
          // A pushed-branch line already says the create failed; a push failure
          // leads with the notification's sentence, since the description is
          // taken by the reopen instruction.
          const { summary } = presentError(guided);
          let title = `Couldn't create the ${prNoun}: ${summary}`;
          if (
            mayHaveLanded(guided) ||
            summary.startsWith(BRANCH_PUSHED_FAILED_LEAD)
          )
            title = summary;
          else if (createFailedAtPush(guided) || createTimedOutAtPush(guided))
            title = `${prCreateFailedSentence(prNoun, pr.head, guided)}: ${summary}`;
          toastComposedError({
            title,
            description:
              "The local PR couldn't be reopened — reopen it from its view.",
            errors: [guided, reopenError],
            headings: [`Creating the ${prNoun}`, "Reopening the local PR"],
          });
        }
        // The toast fades in seconds; this outlives it for a user who moved on.
        notifyPrCreateFailed({
          repoPath,
          head: pr.head,
          noun: prNoun,
          error: guided,
        });
        return;
      }
      // The remote PR already exists and the local PR is already closed. Close
      // the dialog anyway (a retry from it would open a duplicate) and disclose
      // what was created and what failed; a missing back-link or comment is left
      // for the user to reconcile. The close names its subject as well as its
      // repo, while the toast names only the REPO, since that is the part the
      // user can't see for themselves.
      const { number, url } = created;
      const { live, away } = landedIn(repoPath);
      if (stillOnThisPr(live)) flushSync(() => onOpenChange(false));
      toastComposedError({
        title: `Created ${prNoun} ${prRef(provider, number)}${away}, but ${failedStep} failed: ${presentError(e).summary}`,
        errors: [e],
        view: { url, label: forgeViewLabel, open: openExternalUrl },
        duration: 10000,
      });
    } finally {
      setPendingPub(null);
      // The lane is also the duplicate-create admission guard, so the watcher
      // arms only once this flow's last step is done — armed at the forge's
      // answer, a fast list refetch could settle it mid-carry-over and a
      // remounted dialog would re-arm Publish over a PR that already exists.
      // Armed with the stamp captured at claim time: a stale one only yields a
      // watcher that no-ops and reaps itself, which is the designed outcome.
      if (outcome === "release") {
        settlePrCreate(repoPath, pr.head, "release");
      } else if (created && claimedAt !== null) {
        armPrCreateHandOff(queryClient, {
          repoPath,
          head: pr.head,
          lens: "origin",
          number: created.number,
          startedAt: claimedAt,
        });
      } else if (created === null) {
        // Created without a readable number: no row can ever match a hand-off.
        settlePrCreate(repoPath, pr.head, "success");
      }
    }
  }

  const publishReason = (() => {
    switch (true) {
      case shownPending:
        return shownPendingReason;
      case shownRecordHold !== undefined:
        return shownRecordHold;
      case shownHeadKeptLocal:
        return keptLocalPromoteReason(pr.head);
      // The lane hint describes its own hold (aria-describedby below), and
      // outranks offline.
      case shownCreatingElsewhere:
        return undefined;
      case !!offlineHold:
        return offlineHold;
      case shownOtherPublishing:
        return "Another local pull request is still being published.";
      default:
        return undefined;
    }
  })();
  const publishBlocked =
    shownPending ||
    shownRecordHold !== undefined ||
    shownHeadKeptLocal ||
    shownOtherPublishing ||
    shownCreatingElsewhere ||
    !!offlineHold;
  const publishHeld = useDisabledReason({
    disabled: publishBlocked,
    reason: publishReason,
    describedBy: shownLaneHint ? creatingHintId : undefined,
  });
  // A kept-local head is a hold the user must act on, so its reason is visible
  // text (and the button's description) rather than a hover title alone.
  const keptLocalLine =
    shownHeadKeptLocal && !shownPending && shownRecordHold === undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={popupRef}
        finalFocus={finalFocus && (() => finalFocus(popupRef.current))}
      >
        <DialogHeader>
          <DialogTitle className="pr-8">
            Publish this pull request to {remoteLabel}?
          </DialogTitle>
          <DialogDescription>
            Pushes <span className="font-mono">{pr.head}</span> to origin and
            opens a {prNoun} into <span className="font-mono">{pr.base}</span>{" "}
            with this title and description
            {shownCarriedCount > 0
              ? `, and re-posts its ${shownCarriedCount} comment${
                  shownCarriedCount === 1 ? "" : "s"
                }`
              : ""}
            . The local PR is closed first, then linked to the new {prNoun}. If
            GitDesktop can't read the new {prNoun}'s number, it skips the link
            and any re-posting.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:items-center">
          {shownLaneHint && (
            <p id={creatingHintId} className="basis-full text-xs text-warning">
              {shownLaneHint}
            </p>
          )}
          {keptLocalLine && (
            <p
              id={publishHeld.reasonId}
              className="basis-full text-xs text-warning"
            >
              {keptLocalPromoteReason(pr.head)}
            </p>
          )}
          <label className="mr-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={draft}
              onCheckedChange={(checked) => setDraft(checked === true)}
            />
            Create as draft
          </label>
          <DisabledReasonButton
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={shownPending}
            reason={shownPendingReason}
          >
            Cancel
          </DisabledReasonButton>
          {/* DisabledReasonButton's own sr-only copy would repeat the visible
              kept-local line, so the reason contract is spelled out here. */}
          <span
            className={cn(
              "inline-flex shrink-0",
              publishHeld.blockedReason && "cursor-not-allowed",
            )}
            title={publishHeld.wrapperTitle}
          >
            <Button
              onClick={promote}
              focusableWhenDisabled={!!publishHeld.blockedReason}
              disabled={publishBlocked}
              aria-describedby={publishHeld.describedBy}
              className={ARIA_DISABLED_CLASS}
              render={heldButtonRender(!!publishHeld.blockedReason)}
            >
              {shownPending && <Spinner data-icon="inline-start" />}
              {draft ? "Publish as draft" : `Publish to ${remoteLabel}`}
            </Button>
            {publishHeld.blockedReason && !keptLocalLine ? (
              <span id={publishHeld.reasonId} className="sr-only">
                {publishHeld.blockedReason}
              </span>
            ) : null}
          </span>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
