import { WarningIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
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
  PROMOTION_BLOCKS_CHECKOUT,
  rowCheckoutCopy,
} from "@/features/repository/checkout-copy";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import { SwitchWithChangesDialog } from "@/features/repository/SwitchWithChangesDialog";
import {
  branchSessionNow,
  sessionSwitchHold,
} from "@/features/repository/session-branch";
import {
  reserveRepoOpenOrder,
  useOpenWorktree,
} from "@/features/repository/useOpenRepoByPath";
import { reportAutostashOutcome } from "@/features/repository/useStashReapplyRecovery";
import { refuseWhileLeaving } from "@/features/repository/WorktreesDialog";
import { announceApp } from "@/lib/app-announce";
import { clipTitleFromText } from "@/lib/clip-title";
import { isDirtyTreeRefusal, presentError } from "@/lib/error-summary";
import { focusIsLost, isRendered } from "@/lib/focus-lost";
import { gitFetchRemote, gitStatus } from "@/lib/git/api";
import {
  branchesOptions,
  cleanedUserWorktreesOptions,
  remoteBranchesOptions,
  repoKeys,
  repoStatusOptions,
  useCheckoutBranch,
  useCheckoutRemoteBranch,
  useSwitchAutostash,
  worktreeCleanupSettled,
} from "@/lib/git/queries";
import { isLocalRepoQuery } from "@/lib/git/queries/local-query-filter";
import type { RepoStatus } from "@/lib/git/types";
import type { UserWorktree } from "@/lib/git/worktree";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { remoteStillNames } from "@/lib/local-landing/resolve";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useSaveSettingsPatch, useSettings } from "@/lib/settings/queries";
import {
  landedIn,
  notifyRepoChanged,
  refuseIfSwitched,
} from "@/lib/stores/notifications";
import { discardsEndedIn } from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import {
  promotionBlocksCheckout,
  useWorktreeRemovalStore,
} from "@/lib/stores/worktree-removal";
import { toastComposedError } from "@/lib/toast";
import { useRetained } from "@/lib/use-retained";
import { cn } from "@/lib/utils";
import { isStrayOutsidePress, useEarlyPress } from "./early-press";
import { leaveTextField, selectedSidebarTab } from "./link-focus";
import { showLinkedFile } from "./link-follow-up";
import { linkMayApply } from "./link-landing";
import { showLinkDialogRefusal, takeTurn } from "./link-notices";
import {
  checkedOut,
  isWriting,
  type LinkQuestion,
  runWrite,
  useLinkQuestion,
} from "./link-question";

const NOTHING_CHECKED_OUT = "no branch was checked out";
const AMENDING = "Finish or stop amending to switch branches";

/** What the question's status line says: how far the press got, or why it stopped. From
 *  `writing` on, closing the question no longer keeps the branch. */
type Progress = {
  text: string;
  state: "idle" | "running" | "writing" | "failed";
};
const IDLE: Progress = { text: "", state: "idle" };
const SWITCHING: Progress = { text: "Switching…", state: "running" };
const CHECKING_OUT: Progress = { ...SWITCHING, state: "writing" };

type Target = { name: string; remote: string | null };

/** A local branch can be gone since it was listed, and git would make it from the one
 *  remote that has the name, a fork's too, without `isSameRemote` being asked. */
const NO_GUESS = { noGuess: true };

/**
 * Asks before a link's branch is checked out, then switches to it as the branch menu
 * does, uncommitted changes included. Mounted once, in App.
 */
export function LinkBranchQuestion() {
  const question = useLinkQuestion((s) => s.question);
  const asked = useLinkQuestion((s) => s.asked);
  // Kept past its end, so its dialogs can fade and a write still running can report.
  const shown = useRetained(question);
  return shown === null ? null : (
    <Asked key={asked} question={shown} isOpen={question === shown} />
  );
}

/** Both dialogs of one question. BranchSwitcher.tsx holds the original of the switch: its
 *  refusals, hint and stash strings change in both. */
function Asked({
  question,
  isOpen,
}: {
  question: LinkQuestion;
  isOpen: boolean;
}) {
  const { repoPath, repository, branch, side, filepath, current } = question;
  const remoteUnconfirmed = `Couldn't confirm that the ${side} remote is still ${repository}, so nothing was checked out. Check the remote's address, then try again.`;
  const stage = useLinkQuestion((s) => s.stage);
  const amending = useUiStore((s) => s.amendingHash !== null);
  const queryClient = useQueryClient();
  const settings = useSettings();
  const { mutateAsync: savePatch } = useSaveSettingsPatch();
  const { mutateAsync: checkOutLocal } = useCheckoutBranch(repoPath, NO_GUESS);
  const { mutateAsync: checkOutRemote } = useCheckoutRemoteBranch(repoPath);
  const { mutateAsync: switchAutostash } = useSwitchAutostash(
    repoPath,
    NO_GUESS,
  );
  const openWorktree = useOpenWorktree(repoPath);
  const isAsking = isOpen && stage === "asking";
  const isAskingAboutChanges = isOpen && stage === "changes";
  const isEarly = useEarlyPress(isAsking);
  // Its buttons come up near Switch, so a double click on that one would reach them.
  const isEarlyForChanges = useEarlyPress(isAskingAboutChanges);
  const { onOpenChangeComplete, waitClosed } = useCloseSettled(isAsking);
  const [progress, setProgress] = useState(IDLE);
  /** What the changes dialog asks about, and the checkout it would leave. */
  const [target, setTarget] = useState<Target | null>(null);
  const [leaving, setLeaving] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const [reapply, setReapply] = useState(false);
  const reapplyTouchedRef = useRef(false);
  /** Closed while its checkout ran: that checkout looks the file up once it settled. */
  const fileOwedRef = useRef(false);

  // The one check after every wait: the question can have been closed, or its repository
  // left, meanwhile.
  const isCurrent = () => useLinkQuestion.getState().question === question;
  // Read live: a dialog that fades out still takes presses, and one there would start a
  // second write or end the question under the first.
  const isChoosing = () =>
    isCurrent() && useLinkQuestion.getState().stage === "changes";
  const { toStage, end } = useLinkQuestion.getState();
  const over = () => {
    end(question);
    if (filepath !== null && landedIn(repoPath).live)
      void showLinkedFile(repoPath, filepath);
  };

  function stay() {
    if (!isCurrent()) return;
    if (isWriting(question)) {
      fileOwedRef.current = true;
      end(question);
    } else over();
  }

  /** Read again right before every write. A refusal keeps the dialog, except in another
   *  repository. */
  function mayWrite(): boolean {
    if (refuseIfSwitched(repoPath, NOTHING_CHECKED_OUT)) {
      end(question);
      return false;
    }
    // A checkout would strand the amend.
    if (useUiStore.getState().amendingHash !== null) {
      toast.info(AMENDING);
      return false;
    }
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      return false;
    }
    return true;
  }

  /** Whether `remote` is still the repository the question names. Asked right before a
   *  fetch or a checkout from it; `isCurrent` and `mayWrite` are then asked again, since
   *  this waits. A local branch has no remote. */
  const isSameRemote = async ({ remote }: Target): Promise<boolean> =>
    remote === null ||
    (await remoteStillNames(question.identity, repoPath, side));

  /** What `isSameRemote` found, for a choice in the changes dialog: that one is off the
   *  screen by then, so another remote ends the attempt and a refusal of `mayWrite` brings
   *  the dialog back. */
  function mayGoOn(isSame: boolean): boolean {
    if (!isCurrent()) return false;
    if (!isSame) {
      toastErrorFrom(repoPath, new Error(remoteUnconfirmed));
      over();
      return false;
    }
    if (mayWrite()) return true;
    if (isCurrent()) toStage(question, "changes");
    return false;
  }

  /** Asks git itself, since `fetchQuery` joins a read begun before the checkout. */
  async function isCheckedOut(name: string): Promise<boolean> {
    try {
      const { branch: head } = await gitStatus(repoPath);
      return !head.detached && head.name === name;
    } catch {
      return false;
    }
  }

  /** Resolves null, or what git reported although the checkout landed, as after a
   *  `post-checkout` hook that failed. The read is part of the write: until it answers,
   *  a second link has to wait. */
  const checkOut = ({ name, remote }: Target): Promise<unknown> =>
    runWrite(question, async () => {
      try {
        if (remote === null) await checkOutLocal(name);
        else await checkOutRemote({ remote, name });
        return null;
      } catch (e) {
        // Whatever it says: a hook's own git can print the refusal over local changes.
        if (await isCheckedOut(name)) return e;
        throw e;
      }
    });

  /** The header shows the new branch. Whoever left the repository, or closed the question
   *  while git ran, isn't looking there. */
  function saySwitched(reported: unknown = null) {
    const { live, away } = landedIn(repoPath);
    const text = `Switched to ${branch}${away}`;
    if (reported !== null)
      toastComposedError({
        title: `${text}, but git reported an error.`,
        errors: [reported],
      });
    else if (live && isCurrent()) announceApp(`${text}.`);
    else toast.success(`${text}.`);
  }

  const readStatus = () =>
    queryClient.fetchQuery({
      ...repoStatusOptions(repoPath),
      staleTime: 0,
      retry: false,
    });
  const readRemoteBranch = async () => {
    const rows = await queryClient.fetchQuery({
      ...remoteBranchesOptions(repoPath),
      staleTime: 0,
      retry: false,
    });
    return rows.some((r) => r.remote === side && r.name === branch);
  };

  /** Resolves why it failed, or null. */
  async function fetchBranches(): Promise<string | null> {
    try {
      await gitFetchRemote(repoPath, side);
      return null;
    } catch (e) {
      return `Couldn't fetch ${repository}. ${presentError(e).summary}`;
    } finally {
      void queryClient.invalidateQueries({
        queryKey: repoKeys.all(repoPath),
        predicate: isLocalRepoQuery,
      });
    }
  }

  async function openHolder({ path, isMain }: UserWorktree) {
    // Ended first: this switch is the question's own, not one that cancels it.
    end(question);
    // The switch applies later, and a newer link can begin to land before it does.
    const isNewest = takeTurn();
    const place = reserveRepoOpenOrder();
    await openWorktree(path, undefined, {
      place,
      stillValid: linkMayApply(place, isNewest),
      onApplied: () => {
        toast.success(rowCheckoutCopy(isMain).opened(path));
        // The question hands focus back as it closes, maybe to a text field.
        void waitClosed().then(leaveTextField);
        const opened = useUiStore.getState().repoPath;
        if (filepath !== null && opened !== null && isNewest())
          void showLinkedFile(opened, filepath);
      },
    });
  }

  async function askAboutChanges(to: Target, { branch: head }: RepoStatus) {
    const { label, detached } = checkedOut(head);
    toStage(question, "working");
    await waitClosed();
    if (!isCurrent()) return;
    if (anyOpenModal()) {
      end(question);
      showLinkDialogRefusal();
      return;
    }
    setTarget(to);
    setLeaving(detached ? `detached @ ${label}` : label);
    setHint(null);
    setReapply(settings.data?.reapplyStashOnSwitch ?? false);
    reapplyTouchedRef.current = false;
    toStage(question, "changes");
  }

  /** The whole of one press. What fails while the question is open stays in its status
   *  line, and the next press starts over. */
  async function runSwitch() {
    const fail = (text: string) => setProgress({ text, state: "failed" });
    setProgress(SWITCHING);
    let to: Target = { name: branch, remote: null };
    let status: RepoStatus;
    try {
      const [branches, worktrees, read] = await Promise.all([
        queryClient.fetchQuery({
          ...branchesOptions(repoPath),
          staleTime: 0,
          retry: false,
        }),
        // Its own cleanup: one from before the press can have skipped the prune. A
        // question that ended meanwhile forgets no worktree.
        worktreeCleanupSettled(queryClient, repoPath).then(() =>
          isCurrent()
            ? queryClient.fetchQuery({
                ...cleanedUserWorktreesOptions(repoPath),
                staleTime: 0,
              })
            : [],
        ),
        readStatus(),
      ]);
      if (!isCurrent()) return;
      status = read;
      if (!status.branch.detached && status.branch.name === branch) {
        saySwitched();
        over();
        return;
      }
      const row = branches.find((b) => b.name === branch);
      if (row !== undefined) {
        const sessionHold = sessionSwitchHold(branch, branchSessionNow(row));
        if (sessionHold !== null) {
          fail(sessionHold);
          return;
        }
        const holder = worktrees.find(
          (w) => w.branch === branch && !sameOpenCheckout(w.path, repoPath),
        );
        if (holder !== undefined) {
          const removing = Boolean(
            useWorktreeRemovalStore.getState().byRepo[repoPath]?.[holder.path],
          );
          if (refuseWhileLeaving(holder.path, removing)) setProgress(IDLE);
          else await openHolder(holder);
          return;
        }
      } else {
        to = { name: branch, remote: side };
        let isHere = await readRemoteBranch();
        if (!isCurrent()) return;
        if (!isHere) {
          const isSame = await isSameRemote(to);
          if (!isCurrent()) return;
          if (!isSame) {
            fail(remoteUnconfirmed);
            return;
          }
          if (!mayWrite()) {
            setProgress(IDLE);
            return;
          }
          setProgress({ text: `Fetching ${repository}…`, state: "running" });
          const failure = await fetchBranches();
          if (!isCurrent()) return;
          if (failure !== null) {
            fail(failure);
            return;
          }
          setProgress(SWITCHING);
          [isHere, status] = await Promise.all([
            readRemoteBranch(),
            readStatus(),
          ]);
          if (!isCurrent()) return;
        }
        if (!isHere) {
          fail(
            `GitDesktop fetched ${repository}, but this branch didn't come with it.`,
          );
          return;
        }
      }
    } catch (e) {
      if (isCurrent()) fail(presentError(e).summary);
      return;
    }
    if (status.entries.length > 0) {
      await askAboutChanges(to, status);
      return;
    }
    const isSame = await isSameRemote(to);
    if (!isCurrent()) return;
    if (!isSame) {
      fail(remoteUnconfirmed);
      return;
    }
    if (!mayWrite()) {
      setProgress(IDLE);
      return;
    }
    setProgress(CHECKING_OUT);
    try {
      saySwitched(await checkOut(to));
    } catch (e) {
      if (isCurrent()) {
        fail(presentError(e).summary);
        return;
      }
      toastErrorFrom(repoPath, e);
    }
    if (isCurrent() || fileOwedRef.current) over();
  }

  function pressSwitch() {
    if (!isEarly() && isCurrent() && mayWrite()) void runSwitch();
  }

  async function bringAndSwitch() {
    if (isEarlyForChanges()) return;
    if (target === null || !isChoosing() || !mayWrite()) return;
    const touched = reapplyTouchedRef.current;
    toStage(question, "working");
    if (!mayGoOn(await isSameRemote(target))) return;
    try {
      saySwitched(await checkOut(target));
    } catch (e) {
      if (isDirtyTreeRefusal(e)) {
        if (!isCurrent()) {
          notifyRepoChanged(
            repoPath,
            NOTHING_CHECKED_OUT,
            "before the checkout finished",
          );
          return;
        }
        // Git refused to carry the changes over. Reapply is ticked for this switch alone,
        // so they still come along, unless the user unticked it here.
        if (!touched) setReapply(true);
        setHint(
          "Bringing changes didn't work — git would overwrite them. Stash and switch instead.",
        );
        toStage(question, "changes");
        return;
      }
      toastErrorFrom(repoPath, e);
    }
    if (isCurrent()) over();
  }

  async function stashAndSwitch() {
    if (isEarlyForChanges()) return;
    if (target === null || !isChoosing() || !mayWrite()) return;
    toStage(question, "working");
    if (!mayGoOn(await isSameRemote(target))) return;
    if (
      reapplyTouchedRef.current &&
      settings.data &&
      settings.data.reapplyStashOnSwitch !== reapply
    ) {
      // Unawaited and silent: a preference that didn't persist must neither delay the
      // switch nor report over its outcome.
      void savePatch({ reapplyStashOnSwitch: reapply }).catch(() => undefined);
    }
    const endedBefore = discardsEndedIn(repoPath);
    try {
      const outcome = await runWrite(question, () =>
        switchAutostash({ ...target, reapply }),
      );
      const { name } = target;
      const { away } = landedIn(repoPath);
      reportAutostashOutcome(
        outcome,
        {
          namesRepository: true,
          operation: `Switch${away}`,
          reapplied: `Stashed, switched to ${name}${away}, and reapplied your changes.`,
          stashedOnly: `Stashed changes and switched to ${name}${away} — "Pop latest stash" restores them`,
          plain: `Switched to ${name}${away}.`,
          stashKept: `Couldn't switch to ${name}${away} — your changes are safely stashed; pop them when you're ready.`,
        },
        {
          repoPath,
          operationLabel: "switch",
          detail: name,
          detailPreposition: "to",
          endedBefore,
        },
      );
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
    if (isCurrent()) over();
  }

  return (
    <>
      <QuestionDialog
        isOpen={isAsking}
        onOpenChangeComplete={onOpenChangeComplete}
        isEarly={isEarly}
        branch={branch}
        repository={repository}
        current={current}
        progress={progress}
        heldReason={amending ? AMENDING : undefined}
        onStay={stay}
        onSwitch={pressSwitch}
      />
      <SwitchWithChangesDialog
        target={isAskingAboutChanges ? target : null}
        currentLabel={leaving}
        hint={hint}
        reapply={reapply}
        onReapplyChange={(v) => {
          reapplyTouchedRef.current = true;
          setReapply(v);
        }}
        onCancel={() => {
          if (isChoosing()) stay();
        }}
        onBringChanges={bringAndSwitch}
        onStashAndSwitch={stashAndSwitch}
      />
    </>
  );
}

function QuestionDialog({
  isOpen,
  onOpenChangeComplete,
  isEarly,
  branch,
  repository,
  current: { label, detached },
  progress,
  heldReason,
  onStay,
  onSwitch,
}: {
  isOpen: boolean;
  onOpenChangeComplete: (open: boolean) => void;
  isEarly: () => boolean;
  branch: string;
  repository: string;
  current: LinkQuestion["current"];
  progress: Progress;
  heldReason: string | undefined;
  onStay: () => void;
  onSwitch: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<Element | null>(null);
  // Base UI moves focus into the popup a frame later, so this still sees what had it.
  useLayoutEffect(() => {
    openerRef.current = focusIsLost() ? null : document.activeElement;
  }, []);
  // The repository switch before the question usually removed what had focus.
  const landing = () => {
    const opener = openerRef.current;
    if (opener?.isConnected && isRendered(opener)) return true;
    return selectedSidebarTab() ?? true;
  };
  const isWriting = progress.state === "writing";
  const isRunning = isWriting || progress.state === "running";
  const reason = isRunning ? progress.text : heldReason;

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(o, details) => {
        if (o) return;
        // A key held since before the question opened must not answer it. Cancelling skips
        // Base UI's own preventDefault.
        if (details.reason === "escape-key" && details.event.repeat) {
          details.cancel();
          details.event.preventDefault();
          return;
        }
        if (isStrayOutsidePress(details, isEarly)) {
          details.cancel();
          return;
        }
        onStay();
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      {/* It opens by itself, maybe under the user's typing, so focus rests on the popup,
          where a stray key presses nothing. */}
      <DialogContent
        ref={popupRef}
        className="flex max-h-[85vh] flex-col"
        initialFocus={() => popupRef.current}
        finalFocus={landing}
      >
        <DialogHeader className={cn(DIALOG_SCROLL, "relative min-h-0")}>
          <DialogTitle className="wrap-anywhere pr-8">
            Switch to {branch}?
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            A link asked for this branch of {repository}.{" "}
            {detached ? `HEAD is detached at ${label}.` : `You're on ${label}.`}{" "}
            GitDesktop fetches the branch first if it isn't here yet.
          </DialogDescription>
        </DialogHeader>
        {/* Mounted empty, so a screen reader hears each change, with a line's height kept
            free, so the buttons don't move. */}
        <div
          role="status"
          className="relative -my-2 flex max-h-20 min-h-5 shrink-0 items-start gap-1.5 overflow-y-auto wrap-anywhere text-muted-foreground"
        >
          {progress.state === "failed" ? (
            <WarningIcon
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-destructive"
            />
          ) : null}
          <span className="min-w-0">{progress.text}</span>
        </div>
        <DialogFooter className="shrink-0">
          <Button
            variant="outline"
            className="max-w-full min-w-0 shrink"
            onClick={onStay}
            onKeyDown={ignoreHeldEnter}
          >
            {isWriting ? (
              // The other label keeps the button's width.
              <span className="relative flex min-w-0">
                <span aria-hidden className="invisible truncate">
                  Stay on {label}
                </span>
                <span className="absolute inset-0 text-center">Close</span>
              </span>
            ) : (
              <span className="truncate" onMouseEnter={clipTitleFromText}>
                Stay on {label}
              </span>
            )}
          </Button>
          <DisabledReasonButton
            className="w-full"
            disabled={reason !== undefined}
            reason={reason}
            onClick={onSwitch}
            onKeyDown={ignoreHeldEnter}
          >
            Switch
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
