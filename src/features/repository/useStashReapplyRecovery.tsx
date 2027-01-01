import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { isDirtyTreeRefusal, presentError } from "@/lib/error-summary";
import type {
  AutostashOutcome,
  PullDecisionShas,
  PullMode,
} from "@/lib/git/api";
import {
  refuseWhileBranchPushes,
  refuseWhilePushRuns,
  repoKeys,
  useMergeAutostash,
  usePullAutostash,
  usePullRebaseDecidedAutostash,
  useRebaseAutostash,
  useRebaseOntoAutostash,
} from "@/lib/git/queries";
import type { Branch, RebasePin } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { refuseWhileOffline } from "@/lib/offline-writes";
import { noteWithOrigin, toastErrorFrom } from "@/lib/origin-toast";
import { useSaveSettings, useSettings } from "@/lib/settings/queries";
import {
  landedIn,
  notifyRepoChanged,
  repoNameFromPath,
} from "@/lib/stores/notifications";
import {
  discardsEndedIn,
  useStashReapplyMarker,
} from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { errorToastAction, toastErrorWithNote } from "@/lib/toast";
import { PROMOTION_BLOCKS_CHECKOUT } from "./checkout-copy";
import {
  StashReapplyDialog,
  type StashReapplyTarget,
} from "./StashReapplyDialog";
import { stashLost } from "./stash-drop-copy";

/** Sentence-initial form of an operation word ("pull" → "Pull"). */
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Per-surface copy for the outcomes a compound can land on. The conflict and
 *  failure lines are shared templates — only the messages that name a branch or
 *  a ref are supplied per call site. */
export interface AutostashCopy {
  /** Capitalized operation word leading the shared templates ("Pull", "Update"). */
  operation: string;
  /** stash → run → pop, all clean. */
  reapplied: string;
  /** Nothing needed stashing and the operation just ran. Required: a recovery
   *  the user asked for explicitly must never end in silence, even on the
   *  surfaces whose ordinary success path shows no toast. */
  plain: string;
  /** Stash kept on purpose (switch with reapply off). */
  stashedOnly?: string;
  /** Replaces the stash-kept line for a failure that left NO in-progress state,
   *  when the surface can say something more specific than the generic default
   *  (e.g. naming the branch a switch failed to reach). */
  stashKept?: string;
  /** Every text here, `operation` included, says which repository it is about once
   *  the user has left it, so no toast names it again. */
  namesRepository?: true;
}

/** Where the compound ran and how to name it — the marker's raw material. */
export interface AutostashContext {
  repoPath: string;
  /** Lower-case, as StashReapplyRequest spells it. */
  operationLabel: string;
  detail?: string;
  detailPreposition?: string;
  /** `discardsEndedIn(repoPath)`, read right before the compound started. */
  endedBefore: number;
}

/** The affordance `toastError` gives a thrown error, for stderr that arrives as
 *  an outcome payload instead — every failure variant keeps the raw git output
 *  one click away. */
function stderrAction(stderr: string) {
  return errorToastAction(presentError(stderr));
}

function openLostWork() {
  dispatchAction("recover-lost-work");
}

/** The error toast for a stash that left `repoPath`'s list and couldn't be stored
 *  back. It can outlast the visit there, and `recover` only reaches the repository
 *  on screen, so away from it Recover says where the stash is and stays. */
export function toastLostStash(
  message: string,
  repoPath: string,
  recover: () => void = openLostWork,
) {
  toast.error(noteWithOrigin(repoPath, message), {
    // The only place the lost entry's sha appears: it stays until closed.
    duration: Infinity,
    action: {
      label: "Recover",
      onClick: (event) => {
        // Blur first so sonner's focus restore runs before the dialog opens,
        // not after (it would pull focus back out of it).
        event.currentTarget.blur();
        if (landedIn(repoPath).live) {
          recover();
          return;
        }
        event.preventDefault();
        toast.info(
          `Waiting in ${repoNameFromPath(repoPath)} — switch back to see it.`,
        );
      },
    },
  });
}

/** Shows the entry `outcome` lost, if any, after the outcome's own toast. */
function reportLostStash(outcome: AutostashOutcome, repoPath: string) {
  if (outcome.kind === "nothingStashed" || !outcome.lostStash) return;
  toastLostStash(stashLost(outcome.lostStash), repoPath);
}

/** How a failure line says that the stash is kept. A caller's own `stashKept` ends
 *  in it too, so that it can be left out when the entry is lost or unidentified. */
const POP_ADVICE =
  " — your changes are safely stashed; pop them when you're ready.";
/** Only for an entry known to be the user's own: "the stash" reads as the one on top. */
const KEPT_IN_STASH = " They're kept in the stash.";
/** What follows "your" when the entry on top may be somebody else's: no line then
 *  tells the user to pop. */
const UNIDENTIFIED =
  "changes are in the stash list, but GitDesktop couldn't tell which stash is yours. Check the list before you pop one.";

/** The line for an operation that landed and a put-back that didn't. */
function reapplyConflictedText(
  outcome: Extract<AutostashOutcome, { kind: "reapplyConflicted" }>,
  operation: string,
): string {
  const lost = Boolean(outcome.lostStash);
  if (outcome.unidentified && !lost)
    return `${operation} finished — your ${UNIDENTIFIED}`;
  if (!outcome.conflicted)
    return `${operation} finished — your changes couldn't all be put back.${lost ? "" : KEPT_IN_STASH}`;
  const conflicts = `${operation} finished — reapplying your changes hit conflicts. Fix them in the changes list`;
  if (lost) return `${conflicts}.`;
  // Without a sha the stash can hold the only copy of a file, and "as a backup"
  // would invite the user to drop it.
  const backup = outcome.stashSha === null ? "" : " as a backup";
  return `${conflicts}; your stash is kept${backup}${outcome.holdsStaged ? " and still holds what you had staged" : ""}.`;
}

/** The line for an operation that failed with the stash kept. An entry that left
 *  the list can't be popped, so nothing then says that it is kept. */
function stashKeptText(
  outcome: Extract<AutostashOutcome, { kind: "opFailedStashKept" }>,
  { operation, stashKept }: AutostashCopy,
): string {
  const lost = Boolean(outcome.lostStash);
  if (outcome.restored)
    return `${operation} didn't finish — your changes are back, but their staged versions couldn't be restored.${lost ? "" : KEPT_IN_STASH}`;
  const staged = outcome.holdsStaged
    ? " Popping them doesn't bring back what you had staged."
    : "";
  if (outcome.inProgress) {
    const paused = `${operation} hit conflicts — continue or abort in the banner.`;
    if (lost) return paused;
    return outcome.unidentified
      ? `${paused} Your ${UNIDENTIFIED}`
      : `${paused} Your changes are safely stashed; pop them after.${staged}`;
  }
  const generic = `${operation} didn't finish${POP_ADVICE}`;
  const text = stashKept ?? generic;
  if (!lost && !outcome.unidentified) return `${text}${staged}`;
  const known = text.endsWith(POP_ADVICE) ? text : generic;
  const lead = known.slice(0, -POP_ADVICE.length);
  return lost ? `${lead}.` : `${lead} — your ${UNIDENTIFIED}`;
}

/**
 * Terminal feedback for a stash → run → reapply compound. Toasts only: the
 * durable state (conflicted entries, the conflict banner, the stash box) shows
 * itself once the invalidation lands. A lost entry gets a toast of its own after
 * the usual one, whoever's it was.
 */
export function reportAutostashOutcome(
  outcome: AutostashOutcome,
  copy: AutostashCopy,
  context: AutostashContext,
) {
  toastOutcome(outcome, copy, context);
  reportLostStash(outcome, context.repoPath);
}

function toastOutcome(
  outcome: AutostashOutcome,
  copy: AutostashCopy,
  context: AutostashContext,
) {
  // Every text but `opFailedRestored`'s note is the caller's copy or holds its
  // operation, so only that note always needs the name from here.
  const say = (text: string) =>
    copy.namesRepository ? text : noteWithOrigin(context.repoPath, text);
  switch (outcome.kind) {
    case "reapplied":
      toast.success(say(copy.reapplied));
      return;
    case "nothingStashed":
      toast.success(say(copy.plain));
      return;
    case "stashedOnly":
      // A new stash sits on top of any earlier backup, so its offer is stale.
      useStashReapplyMarker.getState().clearFor(context.repoPath);
      // `stashedOnly` says how to get the stash back, which a lost one can't be.
      if (outcome.lostStash) toast.success(say(copy.plain));
      else if (outcome.unidentified)
        toast(say(`${copy.plain} Your ${UNIDENTIFIED}`), { duration: 8000 });
      else if (copy.stashedOnly) toast.success(say(copy.stashedOnly));
      return;
    case "reappliedWithoutStaging":
      // The kept stash sits on top of any earlier backup, as above.
      useStashReapplyMarker.getState().clearFor(context.repoPath);
      toast(
        say(
          `${copy.operation} finished — your changes are back, but their staged versions couldn't be restored.${outcome.lostStash ? "" : KEPT_IN_STASH}`,
        ),
        { duration: 8000, action: stderrAction(outcome.stderr) },
      );
      return;
    case "reapplyConflicted":
      // The banner names the cause and later offers the backup. Only a conflicted
      // put-back leaves files to resolve, and only a measured sha still in the list
      // can target the drop; otherwise an earlier marker would describe this
      // reapply, so it retires.
      if (
        outcome.conflicted &&
        outcome.stashSha !== null &&
        !outcome.lostStash &&
        useUiStore.getState().repoPath === context.repoPath
      ) {
        useStashReapplyMarker.getState().record(
          {
            repoPath: context.repoPath,
            stashSha: outcome.stashSha,
            holdsStaged: outcome.holdsStaged,
            operationLabel: context.operationLabel,
            detail: context.detail,
            detailPreposition: context.detailPreposition,
            recordedAt: Date.now(),
          },
          context.endedBefore,
        );
      } else {
        useStashReapplyMarker.getState().clearFor(context.repoPath);
      }
      // Not success-styled: the operation landed, but the changes did not come
      // back on their own. Only a conflicted put-back leaves anything to resolve.
      toast(say(reapplyConflictedText(outcome, copy.operation)), {
        duration: 8000,
        action: stderrAction(outcome.stderr),
      });
      return;
    case "opFailedStashKept":
      useStashReapplyMarker.getState().clearFor(context.repoPath);
      toast(say(stashKeptText(outcome, copy)), {
        duration: 8000,
        action: stderrAction(outcome.stderr),
      });
      return;
    case "opFailedRestored":
      toastErrorWithNote(
        outcome.stderr,
        noteWithOrigin(
          context.repoPath,
          "Your changes are back where they were.",
        ),
      );
      return;
  }
}

/** Which compound to run once the user confirms. */
export type StashReapplyRun =
  | { op: "pull"; mode: PullMode }
  // `into`, when given, is the branch the backend requires checked out.
  | { op: "merge"; ref: string; into?: string }
  // `pin` is the confirmed Rebase's, re-checked by the backend when the
  // compound starts, before its stash.
  | { op: "rebase"; ref: string; pin?: RebasePin }
  | { op: "rebaseOnto"; newBase: string; oldBase: string }
  // Carries the SHAs verbatim from the guard that asked the question: the
  // dirty-tree retry has to answer about the same state the user decided on.
  | ({ op: "pullRebaseDecided" } & PullDecisionShas);

/** One surface's pending recovery: what to say, and what to run. */
export interface StashReapplyRequest {
  /** Lower-case operation word — the dialog title and, capitalized, the toasts. */
  operationLabel: string;
  /** Optional phrase naming the operation's target, e.g. `upstream/main`. */
  detail?: string;
  /** Preposition joining `detail` to the operation word in the prompt.
   *  Defaults to "from"; a rebase runs *onto* its target. */
  detailPreposition?: string;
  /** Toast for a clean stash → run → reapply. */
  reappliedMessage: string;
  /** Toast when nothing needed stashing. Required — the user confirmed this
   *  run, so it must confirm back even where the ordinary path stays silent. */
  plainMessage: string;
  run: StashReapplyRun;
  /** Asked once the run is wanted and before anything is stashed: whether it may still go
   *  on, since a prompt can stay open while what it rests on changes. False means the owner
   *  has already said why; a rejection is shown as the error it is. */
  mayStillRun?: () => Promise<boolean>;
  /** Last look at an error this recovery's own run threw, before it becomes a
   *  plain toast. Returning true means the caller took it and will present it
   *  itself — the retried command can raise its own structured refusals (a
   *  rebase pull's fork-point guard runs on the compound too), and those deserve
   *  their dialog rather than a dead-end toast. */
  onUnhandledError?: (e: unknown) => boolean;
}

/** Refuses (and says why) while a push holds what `run` touches: pull and merge
 *  queue on the network lock behind ANY push; the rebases rewrite one branch,
 *  so only its push holds them (any own push while no branch is known). */
function refuseWhileRunPushes(
  queryClient: QueryClient,
  repoPath: string,
  run: StashReapplyRun,
): boolean {
  if (run.op === "pull" || run.op === "merge")
    return refuseWhilePushRuns(queryClient, repoPath);
  const currentName =
    queryClient
      .getQueryData<Branch[]>(repoKeys.branches(repoPath))
      ?.find((b) => b.isCurrent)?.name ?? null;
  const branch = run.op === "pullRebaseDecided" ? run.branch : currentName;
  if (branch === null) return refuseWhilePushRuns(queryClient, repoPath);
  return refuseWhileBranchPushes(queryClient, repoPath, branch, currentName);
}

/** One mounted recovery, as another hook on the same surface consumes it — the
 *  guard that fires BEFORE a dirty-tree refusal hands its own retry back here
 *  rather than mounting a second recovery (and a second dialog). */
export type StashReapplyRecovery = ReturnType<typeof useStashReapplyRecovery>;

/**
 * The classify → prompt → retry → report choreography shared by every surface
 * that can hit a dirty-tree refusal (pull, update from upstream, update branch
 * from, rebase). Owns the prompt's state and the compound mutations, so a call
 * site only says what it was doing and how to redo it.
 *
 * `begin` is also the proactive entry point: a surface that already knows the
 * tree is dirty (the rebase-onto dialog) offers the compound instead of letting
 * git refuse first.
 *
 * With "Always stash and reapply" saved, the prompt is skipped and the compound
 * runs straight away.
 */
export function useStashReapplyRecovery(repoPath: string) {
  const queryClient = useQueryClient();
  const settings = useSettings();
  const saveSettings = useSaveSettings();
  const pullAutostash = usePullAutostash(repoPath);
  const mergeAutostash = useMergeAutostash(repoPath);
  const rebaseAutostash = useRebaseAutostash(repoPath);
  const rebaseOntoAutostash = useRebaseOntoAutostash(repoPath);
  const pullDecidedAutostash = usePullRebaseDecidedAutostash(repoPath);
  // The open prompt carries the repo it was raised for: the compounds run
  // through hooks bound to the LIVE repo, so a prompt confirmed after a repo
  // switch would stash and re-run in the wrong repository.
  const [prompt, setPrompt] = useState<{
    request: StashReapplyRequest;
    repo: string;
  } | null>(null);

  /** True, after telling the user nothing ran, when `repo` is no longer live. */
  function refuseOutsideRepo(repo: string, req: StashReapplyRequest) {
    if (useUiStore.getState().repoPath === repo) return false;
    toast.info(
      `Didn't ${req.operationLabel} — it was for another repository. Switch back to it and try again.`,
    );
    return true;
  }

  /** The same for a repository that is live again but was left since `visit`: the hooks may
   *  have taken the other one's options last, and keep them once this surface is gone. */
  function refuseLaterVisit(visit: number, req: StashReapplyRequest) {
    if (useUiStore.getState().repoVisit === visit) return false;
    const when = `before the ${req.operationLabel} started`;
    notifyRepoChanged(repoPath, "nothing was changed", when);
    return true;
  }

  /** A settled run clears only its own prompt: another may have been raised
   *  while it ran. */
  const clearOwnPrompt = (req: StashReapplyRequest) =>
    setPrompt((cur) => (cur?.request === req ? null : cur));

  // Each request whose own check is being asked, or whose run follows it, with its
  // repository: held to the end of that run, so `pending` has no gap between the two and a
  // run left behind holds only the repository it is in.
  const [checking, setChecking] = useState<
    readonly { request: StashReapplyRequest; repo: string }[]
  >([]);
  // The same requests for a press that comes before the render. A Cancel takes its own out:
  // it stops a run that hasn't started, while one that has goes on.
  const checkingRef = useRef(new Map<StashReapplyRequest, string>());
  const checkingIn = (repo: string) => checking.some((c) => c.repo === repo);

  const running =
    pullAutostash.isPending ||
    mergeAutostash.isPending ||
    rebaseAutostash.isPending ||
    rebaseOntoAutostash.isPending ||
    pullDecidedAutostash.isPending;
  const pending = checkingIn(repoPath) || running;

  function runCompound(run: StashReapplyRun): Promise<AutostashOutcome> {
    switch (run.op) {
      case "pull":
        return pullAutostash.mutateAsync(run.mode);
      case "merge":
        return mergeAutostash.mutateAsync({ branch: run.ref, into: run.into });
      case "rebase":
        return rebaseAutostash.mutateAsync({ branch: run.ref, pin: run.pin });
      case "rebaseOnto":
        return rebaseOntoAutostash.mutateAsync({
          newBase: run.newBase,
          oldBase: run.oldBase,
        });
      case "pullRebaseDecided":
        return pullDecidedAutostash.mutateAsync(run);
    }
  }

  /** Whether `req`'s own check lets it run. A Cancel during the check answers no. */
  async function passesOwnCheck(
    req: StashReapplyRequest,
    mayStillRun: () => Promise<boolean>,
  ) {
    try {
      if ((await mayStillRun()) && checkingRef.current.has(req)) return true;
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
    clearOwnPrompt(req);
    return false;
  }

  // Awaited, not per-call callbacks: a host can lose its effects mid-compound
  // (the pull-request selection or the repo tab changes), and react-query drops
  // per-call callbacks once the observer has no listeners — the report of a
  // recovery the user explicitly asked for would never arrive, stash included.
  async function runRecovery(req: StashReapplyRequest) {
    const visit = useUiStore.getState().repoVisit;
    // Ahead of every check below, so none of them answers from before the wait.
    if (req.mayStillRun && !(await passesOwnCheck(req, req.mayStillRun)))
      return;
    // Every compound funnels through here, whether confirmed or auto-run, so the
    // repo check sits here too: the compounds run through hooks bound to the
    // LIVE repo, and this closure's repo is the one the request was raised in.
    if (refuseOutsideRepo(repoPath, req) || refuseLaterVisit(visit, req)) {
      clearOwnPrompt(req);
      return;
    }
    if (promotionBlocksCheckout(repoPath)) {
      toast.info(PROMOTION_BLOCKS_CHECKOUT);
      clearOwnPrompt(req);
      return;
    }
    // The one network compound: a pull holds offline like the sync controls'
    // own, and an open prompt stays up to confirm again once reconnected. The
    // others replay local refs and run offline.
    if (req.run.op === "pull" && refuseWhileOffline()) return;
    // A push started after the prompt opened: an open prompt stays up, as
    // offline; an auto-run is dropped with the push toast.
    if (refuseWhileRunPushes(queryClient, repoPath, req.run)) return;
    const copy: AutostashCopy = {
      operation: capitalize(req.operationLabel),
      reapplied: req.reappliedMessage,
      plain: req.plainMessage,
    };
    const endedBefore = discardsEndedIn(repoPath);
    try {
      reportAutostashOutcome(await runCompound(req.run), copy, {
        repoPath,
        operationLabel: req.operationLabel,
        detail: req.detail,
        detailPreposition: req.detailPreposition,
        endedBefore,
      });
    } catch (e) {
      if (!req.onUnhandledError?.(e)) toastErrorFrom(repoPath, e);
    } finally {
      clearOwnPrompt(req);
    }
  }

  function startRecovery(req: StashReapplyRequest) {
    if (!req.mayStillRun) {
      void runRecovery(req);
      return;
    }
    checkingRef.current.set(req, repoPath);
    setChecking((cur) => [...cur, { request: req, repo: repoPath }]);
    // Two requests can overlap, so a settled one ends its own hold alone.
    void runRecovery(req).finally(() => {
      checkingRef.current.delete(req);
      setChecking((cur) => cur.filter((c) => c.request !== req));
    });
  }

  /** Start the recovery for an already-classified refusal. */
  function begin(req: StashReapplyRequest) {
    // A caller reaching here after an await may have outlived its repo: no
    // prompt and no auto-run for a repo the user has left.
    if (refuseOutsideRepo(repoPath, req)) return;
    // Fire-and-forget: `handleError` is a synchronous guard expression for its
    // callers, so the compound can't be awaited from here.
    if (settings.data?.autoStashOnPull) startRecovery(req);
    else setPrompt({ request: req, repo: repoPath });
  }

  /** Take `e` if it's a dirty-tree refusal; `false` means the caller still owns
   *  the error and should present it normally. */
  function handleError(e: unknown, req: StashReapplyRequest): boolean {
    if (!isDirtyTreeRefusal(e)) return false;
    // A refusal settling after a repo switch is the caller's to report: neither
    // the prompt nor an auto-run may act on the repo the user moved to.
    if (useUiStore.getState().repoPath !== repoPath) return false;
    begin(req);
    return true;
  }

  function confirm(always: boolean) {
    if (!prompt) return;
    const { request, repo } = prompt;
    if ([...checkingRef.current.values()].includes(repo)) return;
    if (refuseOutsideRepo(repo, request)) {
      setPrompt(null);
      return;
    }
    // Write only on change (AmendForcePush precedent) — the prompt never shows
    // while the preference is already on.
    if (always && settings.data && !settings.data.autoStashOnPull) {
      void saveSettings
        .mutateAsync({ ...settings.data, autoStashOnPull: true })
        .catch(() => undefined);
    }
    startRecovery(request);
  }

  return {
    handleError,
    begin,
    /** A run, or the check in front of it, is under way: the surface holds its acts. */
    pending,
    /** The compound itself is under way, so the working tree and a branch may move. */
    running,
    dialog: (
      <StashReapplyDialog
        target={
          prompt
            ? ({
                operationLabel: prompt.request.operationLabel,
                detail: prompt.request.detail,
                detailPreposition: prompt.request.detailPreposition,
              } satisfies StashReapplyTarget)
            : null
        }
        onCancel={() => {
          if (prompt) checkingRef.current.delete(prompt.request);
          setPrompt(null);
        }}
        onConfirm={confirm}
        // A prompt left open by a repository switch reads as its own repository's.
        pending={
          prompt === null || prompt.repo === repoPath
            ? pending
            : checkingIn(prompt.repo)
        }
      />
    ),
  };
}
