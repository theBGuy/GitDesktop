import {
  ArrowSquareOutIcon,
  SparkleIcon,
  TagIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { SelectControl } from "@/components/form/fields";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useExpandableEditor } from "@/components/use-expandable-editor";
import { LabelPicker } from "@/features/conversations/LabelPicker";
import {
  fromLabelPicker,
  splitSelectedLabels,
  unlistedLabelsLine,
  unloadedLabelsLine,
} from "@/features/conversations/label-picker-model";
import { failedSinceLastSuccess } from "@/features/conversations/remote-section-state";
import { LabelChip } from "@/features/conversations/Thread";
import {
  CREATE_PENDING_GENERATE_REASON,
  useFinishAndSurface,
} from "@/features/conversations/useAiStream";
import { AssigneesPopover } from "@/features/issues/IssueMetaPickers";
import { createsOwnName } from "@/features/repository/branch-sync-state";
import { keptLocalPrReason } from "@/features/repository/keep-local-copy";
import { refuseWhilePublishing } from "@/features/repository/PublishPendingBanner";
import { REVIEWER_NOTES_MARKER } from "@/lib/ai/notes-context";
import { droppedLabelResolves } from "@/lib/ai/prompt";
import { track } from "@/lib/analytics";
import {
  createdWarning,
  type SkippedFollowup,
} from "@/lib/attachments/comment-post";
import { toastCreatedWarning } from "@/lib/attachments/created-warning";
import {
  ATTACHING_REASON,
  createdNumberOf,
  failedAttachmentsOf,
  followupErrorOf,
  uploadingReason,
} from "@/lib/attachments/references";
import {
  beginAttachmentPost,
  draftKeyFor,
  endDraftAttachments,
  settleAttachmentPost,
} from "@/lib/attachments/store";
import { useAttachmentSupport } from "@/lib/attachments/use-attachment-support";
import {
  useAttachmentOwner,
  useDraftAttachments,
} from "@/lib/attachments/use-draft-attachments";
import { triggerAutomations } from "@/lib/automations/runner";
import { mayHaveLanded, presentError } from "@/lib/error-summary";
import { required, useAppForm } from "@/lib/form";
import * as api from "@/lib/git/api";
import { useForgeGhHost } from "@/lib/git/host";
import {
  branchesOptions,
  forgeFeatureReady,
  repoLabelsOptions,
  useBranchAhead,
  useBranches,
  useCreatePr,
  useDefaultBranch,
  useForgeStatus,
  usePrsForBranch,
  useRemoteBranches,
  useRemotes,
  useRepoLabels,
  useRepoStatus,
  useRepoWriteAccess,
} from "@/lib/git/queries";
import {
  type Branch,
  type ForgeUserRef,
  type PrInfo,
  providerLabel,
  type RemoteLens,
} from "@/lib/git/types";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { useJiraLink } from "@/lib/jira/queries";
import {
  notifyPrCreateFailed,
  prCreateFailedSentence,
} from "@/lib/notifications/pr-create-failed";
import {
  ACT_PENDING_REASON,
  AI_DRAFT_PENDING_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { withCrossNameGuidance } from "@/lib/pulls/cross-name-create";
import { prRefForNoun } from "@/lib/pulls/pr-state";
import {
  applyRepoLens,
  useLensGate,
  useRemoteSlug,
} from "@/lib/repo-lens/queries";
import {
  consumeReviewNote,
  hasCachedReviewNote,
  reviewNoteOptions,
} from "@/lib/review-notes/queries";
import { useAiEnabled, useSettings } from "@/lib/settings/queries";
import {
  landedIn,
  originNoteFor,
  repoNameFromPath,
} from "@/lib/stores/notifications";
import {
  consumeLastFailed,
  hasLastFailed,
  laneBlocks,
  markPrCreated,
  type PrCreate,
  prCreatePhase,
  prCreateStartedAt,
  settlePrCreate,
  startPrCreate,
  usePrCreates,
} from "@/lib/stores/pr-create";
import { armPrCreateHandOff } from "@/lib/stores/pr-create-handoff";
import { type ForgePrSeed, useUiStore } from "@/lib/stores/ui";
import {
  toastComposedError,
  toastError,
  toastErrorWithNote,
} from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useRetained } from "@/lib/use-retained";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import { AddUpstreamOfferCard, useAddUpstreamOffer } from "./AddUpstreamOffer";
import {
  type CreateMount,
  isAskedNow,
  useCreateMounts,
  useLeaveWhenSpent,
} from "./create-mounts";
import {
  type BaseProposal,
  type CreatePrIdentity,
  createPrBaseRef,
  createPrIdentity,
  createPrParentBranchesOptions,
  isSameBranchRef,
  parentSideOf,
  presetBaseFor,
  sameCreatePrIdentity,
} from "./create-pr-parent";
import { LinkedIssuesField } from "./LinkedIssuesField";
import {
  BRANCH_PLACEHOLDER,
  COUNT_FAILED_COPY,
  COUNTING_COPY,
  defaultBaseFor,
  defaultPrPair,
  forgeStatusArm,
  forgeUnchosenSide,
  PARENT_FETCHING_COPY,
  PARENT_RETRYING_REASON,
  parentReadFailedCopy,
  UNCHOSEN_COPY,
  unchosenSide,
} from "./pr-branch-defaults";
import {
  type CreatePrDialogState,
  cachedCreatePrIdentity,
  createPrRunInputs,
} from "./pr-generate-inputs";
import {
  type AiLabelProposal,
  applyAiProposal,
  deriveSelectedLabels,
  type LabelTargetSig,
  namesForTarget,
  type StampedLabels,
  toggleLabelSets,
} from "./pr-label-selection";
import { ReviewerNotesField } from "./ReviewerNotesField";
import { ReviewersPopover } from "./ReviewersPopover";
import { useCreatePrReturn } from "./use-create-pr-return";
import { useLandStrandedFocus } from "./use-land-stranded-focus";
import {
  BRANCH_PICKER_CLASS,
  useBranchPickerOptions,
} from "./useBranchPickerOptions";
import { useGeneratePrDescription } from "./useGeneratePrDescription";
import {
  composeBodyWithJiraRefs,
  composeBodyWithRefs,
  useJiraMentionChips,
  useLinkedIssueChips,
} from "./useLinkedIssueChips";

/** No picks, no removals. Shared safely: `toggleLabelSets` never mutates. */
const NO_LABEL_EDITS: {
  added: ReadonlySet<string>;
  removed: ReadonlySet<string>;
} = { added: new Set(), removed: new Set() };

/** The hint for label names the model proposed that the repo doesn't have:
 *  `Suggested label "x" isn't a repo label.`, plural `"a", "b" and "c"`.
 *  Callers pass at least one name. */
function droppedLabelsHint(names: string[]): string {
  const quoted = names.map((n) => `"${n}"`);
  if (quoted.length === 1)
    return `Suggested label ${quoted[0]} isn't a repo label.`;
  const list = `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
  return `Suggested labels ${list} aren't repo labels.`;
}

/** A run that couldn't read its target's range in time described the pressed
 *  range instead, so it lands nothing while the dialog shows that target. */
const FELL_BACK_COPY: Record<RemoteLens, string> = {
  upstream:
    "The parent's changes couldn't be read in time. Press Generate again.",
  origin: "The fork's changes couldn't be read in time. Press Generate again.",
};

/** A run ended because the base moved by itself, such as a host's late answer. */
const BASE_MOVED_COPY =
  "The base branch changed in the meantime. Press Generate again.";

/** The dialog state a generation's identity reads that no cache holds. */
interface IdentityState {
  repoPath: string;
  target: RemoteLens;
  forkNames: readonly string[];
  defaultBase: string | undefined;
  defaultBranch: string | null | undefined;
  wantedOnParent: string | undefined;
  preset: CreatePrPreset | undefined;
}

/** Why the submit is held, per lane phase: the lane now survives the forge's
 *  answer for the seconds the list takes to catch up, and a reopen in that
 *  window must read as "it's done" rather than "still going". */
const LANE_HINT: {
  [P in PrCreate["phase"]]: (lane: Extract<PrCreate, { phase: P }>) => string;
} = {
  creating: (lane) =>
    `A ${lane.noun} for this branch is already being created.`,
  created: (lane) =>
    `A ${lane.noun} for this branch was just created — ${prRefForNoun(lane.noun, lane.number)}.`,
};

function laneHintFor(lane: PrCreate): string {
  return lane.phase === "created"
    ? LANE_HINT.created(lane)
    : LANE_HINT.creating(lane);
}

/** The open PR a create into `base` would duplicate. The probe already keys on the
 *  head, so only the base and the lens rule remain: the origin path skips
 *  cross-repository rows, which an origin-pinned probe reaches only through a
 *  contributor's same-named fork branch, while on the upstream lens your own
 *  fork→parent duplicate IS cross-repository (that arm reports the flag false
 *  for every row today, so the qualifier guards the future). */
export function duplicateOf(
  prs: PrInfo[] | undefined,
  base: string,
  lens: RemoteLens,
): PrInfo | undefined {
  return (prs ?? []).find(
    (p) =>
      p.baseRefName === base && (lens === "upstream" || !p.crossRepository),
  );
}

/** Which mount a dialog instance is; all can be mounted at once. */
export type CreatePrHost = "compare" | "pull-requests" | "agent";

/** An opener's fixed target and base, applied on every open (a kept draft
 *  included, which keeps only its other fields). */
export interface CreatePrPreset {
  /** Seeds the "Create in" picker; inert while the lens gate is off. */
  target: RemoteLens;
  /** The BARE branch name seeded as the base. */
  base: string;
  /** The full remote-tracking ref the base's reads use, only while the dialog
   *  is on `target` with `base` selected; leaving either restores that
   *  target's own ref. */
  baseRef?: string;
}

export function CreatePrDialog({
  repoPath,
  defaultBase,
  defaultHead,
  preset,
  seed,
  open,
  onOpenChange,
  host,
  replaced = false,
  mount,
}: {
  repoPath: string;
  /** Seeds the base ("into") branch; defaults to the repo's default branch. */
  defaultBase?: string;
  /** Seeds the head ("merge") branch; defaults to the current branch,
   *  unchosen on a detached HEAD, and on the own repository's default branch
   *  when no base is handed in either. */
  defaultHead?: string;
  preset?: CreatePrPreset;
  /** What a fresh draft starts with. With it, a kept draft stays whole.
   *  `creates`: refuse the push when the remote has a branch named
   *  `defaultHead` at another commit. `parentBase`: the base on the parent,
   *  where it has that branch; `defaultBase` is the fork's. */
  seed?: Pick<ForgePrSeed, "title" | "body" | "creates" | "parentBase">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A new mount ends the staged images an earlier instance of this same host
   *  left behind (its draft text went with it), never another host's. */
  host: CreatePrHost;
  /** Another dialog of the same host took this one's place: a close that the user
   *  didn't ask for, so the typed text waits for the next open. */
  replaced?: boolean;
  /** Given by a host that keeps one dialog per branch; the others keep one
   *  dialog for good. */
  mount?: CreateMount;
}) {
  const status = useRepoStatus(repoPath);
  const defaultBranch = useDefaultBranch(repoPath);
  const createPr = useCreatePr(repoPath);
  const forge = useForgeStatus(repoPath);
  const queryClient = useQueryClient();

  // Fork PR-create: on a GitHub fork (upstream remote present) the dialog offers an
  // explicit "Create in" target — the parent (lens "upstream") or the fork
  // ("origin"); hidden entirely otherwise. Default = parent, matching what gh's
  // implicit auto-resolution used to pick for the common contribution flow.
  const lensGate = useLensGate(repoPath);
  // The gate a running create captured, null while none runs. The dialog shows
  // it in place of the live gate, so an upstream added or removed meanwhile
  // can't show a target the request isn't using. Only in the create's own repo:
  // the mount outlives a repo switch, and another repo shows its own gate.
  const [submittedGate, setSubmittedGate] = useState<{
    repo: string;
    gate: boolean;
  } | null>(null);
  const shownGate =
    submittedGate?.repo === repoPath ? submittedGate.gate : lensGate;
  const [target, setTarget] = useState<RemoteLens>("upstream");
  // Resolved slugs label the two target buttons and the success toast; only
  // fetched while the picker is shown.
  const forkSlug = useRemoteSlug(repoPath, "origin", shownGate && open);
  const upstreamSlug = useRemoteSlug(repoPath, "upstream", shownGate && open);
  const targetIsParent = shownGate && target === "upstream";
  // The effective lens for this create — always "origin" when the gate is off.
  const createLens: RemoteLens = targetIsParent ? "upstream" : "origin";
  const targetSlug = targetIsParent ? upstreamSlug : forkSlug;
  // A preset's remote-tracking base, while the dialog is on the preset's target
  // and that target is the EFFECTIVE one: offered there even when no local
  // branch has its name, and kept by the reconcile. Selected, its ref drives the
  // base's reads (`activeBaseRef`). It holds until the gate's reads settle,
  // success or failure; a gate settled off drops it, so the fork reconcile
  // reseeds and the base's reads never describe a target the create won't use.
  // It reads the preset the dialog last APPLIED, not the prop: a reopen over
  // this mount's running create skips the opener's preset, which must not
  // retract the submitted base then or after that create fails.
  const remotes = useRemotes(repoPath);
  const gateAnswered = !forge.isPending && !remotes.isPending;
  const [appliedPreset, setAppliedPreset] = useState(preset);
  const presetBase = presetBaseFor(
    appliedPreset,
    target,
    createLens,
    gateAnswered,
  );

  // Fork without an `upstream` remote (plain `git clone`): offer to add it, so the
  // parent-target path returns — the "Create in" picker then appears (default
  // Parent, unless a preset names the target).
  const settings = useSettings();
  const upstreamOffer = useAddUpstreamOffer(repoPath);

  // Create-TIME reviewers stay Bitbucket-only: `forge_pr_create` rejects a reviewer
  // list for GitHub/GitLab. The `mrReviewers` capability covers all three but only
  // for EDITING reviewers on an existing PR, so scope the create dialog explicitly.
  // Targeting the parent rejects reviewers/labels/assignees backend-side, so those
  // pickers are hidden on that path (never offered as dead controls).
  const canPickReviewers =
    !targetIsParent &&
    forge.data?.provider === "bitbucket" &&
    forgeFeatureReady(forge.data, "mrReviewers");
  // Labels + assignees are GitHub/GitLab; a repo is exactly one provider, so
  // these and the Bitbucket create-time reviewers picker are mutually exclusive.
  const canPickLabels =
    !targetIsParent && forgeFeatureReady(forge.data, "mrLabels");
  const canPickAssignees =
    !targetIsParent && forgeFeatureReady(forge.data, "mrAssignees");
  const [reviewers, setReviewers] = useState<ForgeUserRef[]>([]);
  // The label selection is DERIVED (see `selectedLabels`): the AI's proposal
  // stamped with the target it was validated against, the user's own picks,
  // and the user's removals, which stay tombstoned until the next seed so no
  // later chunk, pick, or run can bring a removed name back.
  const [aiProposal, setAiProposal] = useState<AiLabelProposal>(null);
  // Picks and removals share one state so a toggle updates both from the same
  // previous value, however many toggles React batches.
  const [labelEdits, setLabelEdits] = useState(NO_LABEL_EDITS);
  const [assignees, setAssignees] = useState<ForgeUserRef[]>([]);
  // Label names a FINISHED generation proposed that the repo doesn't have — only
  // ever set from the resolved draft, since a mid-stream chunk can hold a
  // half-streamed name that would flash as a mismatch. Stamped with the run's
  // target like the proposal: the names were checked against that target's
  // labels, so the hint shows only while the dialog is on it.
  const [droppedLabels, setDroppedLabels] = useState<StampedLabels>(null);

  // Linked issues: repo issues referenced on create (extraction-seeded, AI-proposed
  // or manual). They become `Closes #N`/`Relates to #N` body LINES, not create-
  // mutation params — so unlike labels they work on the PARENT path too. Gated only
  // on a usable tracker, not `aiEnabled` (Hide-AI still shows the cluster).
  const canLinkIssues = !!forge.data && forgeFeatureReady(forge.data, "issues");
  // Bitbucket repos have no native tracker (`canLinkIssues` is false), so a
  // LINKED Jira project drives a mention-only cluster instead. Mutually exclusive
  // with the native cluster — only ever one in the dialog.
  const jiraLink = useJiraLink(repoPath);
  const canJiraMention =
    !canLinkIssues && forge.data?.provider === "bitbucket" && !!jiraLink.data;
  // Create pushes the head and opens the PR, so it holds offline rather than park.
  const offlineHold = useOfflineHold();
  // Group-label ids: these fields wrap trigger-style widgets (segmented buttons
  // and popover triggers) that carry their own aria-label, so the visible field
  // label names the surrounding group via aria-labelledby rather than htmlFor.
  const createInGroupId = useId();
  const creatingHintId = useId();
  const reviewersGroupId = useId();
  const assigneesGroupId = useId();
  const titleId = useId();
  // Per instance: two hosts mount this dialog, each holding its own form.
  const attachDraftKey = draftKeyFor("pr-create", useId());
  // Labels come from whichever repo the PR targets (parent's own labels when
  // creating upstream). The picker is hidden on the parent path anyway, but the
  // AI-description prompt still reads this list, so keep it lens-correct.
  const repoLabels = useRepoLabels(repoPath, open, createLens);
  const isGitLab = forge.data?.provider === "gitlab";
  const remoteLabel = providerLabel(forge.data?.provider);
  const prNoun = isGitLab ? "merge request" : "pull request";
  const { generate, cancel, generating, streaming, pickingLabels } =
    useGeneratePrDescription(repoPath);
  const aiEnabled = useAiEnabled();
  // Closing mid-generation never cancels the run (a confirmed discard does):
  // it finishes into the retained form state, and this surfaces the result
  // while the dialog is away. Every host's `onOpenChange(true)` reopens.
  const surface = useFinishAndSurface(repoPath, open, {
    cancel,
    generating,
    close: () => onOpenChange(false),
    readyTitle: isGitLab
      ? "Merge request description ready"
      : "Pull request description ready",
    readyDescription: "It's waiting in the dialog.",
    reopen: () => onOpenChange(true),
  });
  const aiDescriptionRef = useRef(false);
  // Whether THIS mount has seeded, so the skip below can tell a reopen (form
  // state may hold a draft the user typed) from a fresh mount (it cannot).
  const seededRef = useRef(false);
  // Set by a confirmed discard, spent by the next seed: that seed resets the
  // form whatever keep arm is armed by then.
  const discardedRef = useRef(false);
  // Which repo the retained draft belongs to — the repo whose seed last wrote
  // the form. The dialog is retained across a repo switch (the host re-renders
  // it with a new `repoPath`), so this is what tells a reopen here from a
  // reopen holding the previous repo's draft. Both sides are the ui store's own
  // string, so `===` is the identity test.
  const draftRepoRef = useRef<string | null>(null);
  // Counts drafts, not opens: bumped only where the seed actually resets the
  // form, so a reopen that skips the seed keeps the number its submit captured.
  const seedGenRef = useRef(0);
  // The live `open` for a submit's refusals, whose closure holds the submit-time one.
  const openRef = useRef(open);
  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);
  // The draft generation of this mount's own submit whose PR the forge created;
  // its follow-ups may still run.
  const createdGenRef = useRef<number | null>(null);
  // The next seed keeps the draft, and spends this: a submit of this mount ended
  // without creating while the dialog was closed, or typed text was taken off the
  // screen by another dialog of the host or, in a branch's own dialog, by a switch
  // of repository.
  const keepNextRef = useRef(false);
  // A generation was running as the dialog closed. It latches whenever it ends,
  // so this stands for the latch, which only a seed may spend.
  const ranAtCloseRef = useRef(false);
  // The text the open seeded; a user close asks only when it changed.
  const baseline = useTextBaseline<"title" | "body">();
  // ReviewerNotesField's answer to whether the user owns the notes' value;
  // reset with the draft's notes.
  const notesOwnedRef = useRef(false);

  // The repository of the latest opening, held through the fade: a switch closes the
  // dialog only after one render over the new one, whose reviewer note would go into a
  // draft that waits.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) setWasOpen(open);
  const openedIn = useRetained(repoPath, open && !wasOpen);

  const currentName = status.data?.branch?.name ?? null;
  // The picker's own list read (one shared query): the create catch asks it
  // whether the head is checked out.
  const branches = useBranches(repoPath);
  // Branch options with per-branch worktree chips; drops the app-internal
  // `gd/session/*` branches (submitting one would even PUSH it) and archived
  // branches, the same rules as BranchSwitcher. `keep` retains the seeded
  // defaults even if archived, so the head/base defaults stay selectable.
  const { names, items, annotations, keptLocal } = useBranchPickerOptions(
    repoPath,
    open,
    [currentName, defaultHead, defaultBase, defaultBranch.data],
  );

  // Base options for the parent target (`createPrParentBranchesOptions`); a
  // failed fetch still yields the upstream refs already local.
  const parentBranches = useQuery({
    ...createPrParentBranchesOptions(repoPath),
    enabled: open && targetIsParent,
  });
  const parentNames = parentBranches.data?.names ?? [];
  const parentItems = Object.fromEntries(parentNames.map((n) => [n, n]));
  const parentFetchError = parentBranches.data?.fetchError ?? null;
  const wantedOnParent = seed?.parentBase;
  const { base: parentBase, wanted: wantedRead } = parentSideOf(
    parentBranches.data,
    parentBranches.isPending,
    wantedOnParent,
  );
  // The proposal Base holds, for an opener that hands in one for each target;
  // null while it is the user's pick, which a switch keeps where it fits.
  const proposal = useRef<BaseProposal | null>(null);
  // A create was sent with the base that stands, or a draft written for it.
  const isBaseUsed = useRef(false);
  // The user's latest pick of a base: a new object each time.
  const lastPick = useRef<{ base: string } | null>(null);

  const targetItems = targetIsParent ? parentItems : items;
  // A seed can name a base that origin has and no branch here does.
  const addedBase =
    presetBase?.name ??
    (seed !== undefined && !targetIsParent ? defaultBase : undefined);
  const baseItems =
    addedBase === undefined
      ? targetItems
      : { ...targetItems, [addedBase]: addedBase };
  // The preset's row reads the remote ref, so a same-named local branch's
  // worktree or archived chip there would describe a different branch.
  const baseAnnotations = (() => {
    if (targetIsParent) return undefined;
    if (presetBase === null) return annotations;
    const { [presetBase.name]: _local, ...rest } = annotations;
    return rest;
  })();
  const baseLoading = targetIsParent && parentBranches.isPending;
  // A refetch puts a dataless errored read back to pending (error null), and
  // the failed state holds through it, Retry's or not. Not while its automatic
  // retry is paused on a hidden window: that reads as loading, Retry leaves.
  const parentReadFailed =
    targetIsParent &&
    parentBranches.data === undefined &&
    failedSinceLastSuccess(parentBranches);
  const parentReadSummary = parentBranches.error
    ? presentError(parentBranches.error).summary
    : "";
  const parentReadLine = parentBranches.isFetching
    ? PARENT_FETCHING_COPY
    : parentReadFailedCopy(parentReadSummary);

  // Whether a create of `h` may say that it makes the branch on the remote. Only
  // the seeded head carries the opener's word, and only until the branch has an
  // upstream of its own name: a retry after its push and a newer commit would be
  // refused by its own claim. A row or a list that isn't there counts as
  // unpublished, which costs a refusal at most.
  const claimsNewBranch = (h: string) => {
    if (seed?.creates !== true || h !== defaultHead) return false;
    const row = queryClient
      .getQueryData<Branch[]>(branchesOptions(repoPath).queryKey)
      ?.find((b) => b.name === h);
    return row === undefined || createsOwnName(row);
  };

  const form = useAppForm({
    defaultValues: {
      head: "",
      base: "",
      title: "",
      body: "",
      // Seed from the setting so a user who defaults new PRs to draft opens
      // pre-ticked; undefined-safe. The reset() on open re-applies it.
      draft: settings.data?.createPrsAsDraft ?? false,
      notes: "",
    },
    validators: {
      // Same branch on both sides proposes nothing — gate the submit. On the
      // parent target the base is an `upstream/<name>` ref, so a local head that
      // merely shares the parent branch's *name* is still a distinct ref and is
      // allowed; the real ref-identity check lives in `sameBranch` below.
      onChange: ({ value }) =>
        !targetIsParent && value.head === value.base
          ? "Pick two different branches."
          : undefined,
    },
    onSubmit: async ({ value }) => {
      const run = createHold.begin();
      try {
        setSubmittedGate({ repo: repoPath, gate: lensGate });
        // The push and create would park offline; the button holds on the same
        // verdict, and this refuses a submit that lands before it repaints.
        if (refuseWhileOffline()) return;
        // This submit belongs to the repo it fired in: the form's options are
        // re-applied every render, so `repoPath` here is pinned to that repo while
        // the retained dialog goes on serving whichever one is on screen. Every
        // write to GLOBAL state past an await asks this first.
        const stillHere = () => useUiStore.getState().repoPath === repoPath;
        const submitGen = seedGenRef.current;
        // Read now: another draft can take the form before this create settles.
        const hasAiDescription = aiDescriptionRef.current;
        // An end without a create can land with the dialog closed, a close this
        // running submit kept silent: while the form still holds its draft, the
        // next open of this repo keeps it.
        const keepEndedSend = () => {
          if (
            !openRef.current &&
            draftRepoRef.current === repoPath &&
            form.state.values.head === value.head &&
            seedGenRef.current === submitGen &&
            createdGenRef.current !== submitGen
          )
            keepNextRef.current = true;
        };
        // Decided before the first await, so a read landing or evicted mid-create
        // can't change whether the create consumes the head's note.
        const noteCached = hasCachedReviewNote(
          queryClient,
          repoPath,
          value.head,
        );
        // The probe speaks only for duplicates it has FRESHLY seen: a submit during
        // its first fetch, or on a page cached before the PR was opened on the forge,
        // would push a head the forge then refuses. An awaited re-check, asked again
        // if its read is cancelled, closes that window and lands in the probe's own
        // cache, so the View offer appears with the refusal. Freezing the identity
        // controls for the submit is what keeps the await from moving the target;
        // the guards below are the backstop.
        if (!probeFresh) {
          const { dataUpdatedAt, errorUpdatedAt } = branchPrs;
          // `cancelRefetch: false` joins an in-flight fetch instead of restarting it.
          let recheck = await branchPrs.refetch({ cancelRefetch: false });
          // A cancelled read settles on nothing, or on the rows or error from
          // before it, and nothing replaces it once a dismissal has disabled the
          // observer. None of those is a verdict, so ask again while this submit
          // still has its repo and head.
          while (
            (recheck.isPending ||
              (recheck.dataUpdatedAt === dataUpdatedAt &&
                recheck.errorUpdatedAt === errorUpdatedAt)) &&
            stillHere() &&
            form.state.values.head === value.head
          )
            recheck = await branchPrs.refetch({ cancelRefetch: false });
          // This await is the flow's only pre-create window, and the hosts feed
          // this dialog the store's repoPath in place: a repo switch across it
          // retargets both observers, so the verdict below would describe the new
          // repo and the create would open there. Abort before the lane claim, so
          // an aborted submit owns nothing. Silent — the user navigated away.
          if (useUiStore.getState().repoPath !== repoPath) {
            keepEndedSend();
            return;
          }
          // The head select stays live across the await and is a probe KEY axis, so
          // changing it retargets the observer and `recheck` then describes a head
          // this submit isn't creating. `form.state` is a live getter on the stable
          // form, unlike the render-snapshot `head`. Like a probe error, a moved
          // head drops the verdict rather than refusing: the forge is the duplicate
          // authority and the lane guard below still covers in-app attempts.
          const sameHead = form.state.values.head === value.head;
          const duplicate =
            recheck.isError || !sameHead
              ? undefined
              : duplicateOf(recheck.data, value.base, createLens);
          if (duplicate) {
            toast.error(
              `A ${prNoun} for this branch already exists — ${prRefForNoun(prNoun, duplicate.number)}.`,
              {
                description: duplicate.url,
                action: {
                  label: "View",
                  onClick: () => openExternalUrl(duplicate.url),
                },
              },
            );
            keepEndedSend();
            return;
          }
        }
        // Again below the duplicate re-check, which is an await the connection can
        // drop during; ahead of the lane claim, so a refusal owns nothing.
        if (refuseWhileOffline()) {
          keepEndedSend();
          return;
        }
        // The create pushes its head, which a running repository publish holds.
        if (refuseWhilePublishing(queryClient, repoPath)) {
          keepEndedSend();
          return;
        }
        // Fire-time admission, claimed before the create's first await: the push
        // plus the forge call runs for minutes and the user can dismiss the dialog
        // the moment it starts, so a second attempt on the same head would queue
        // on the repo lock and then open a duplicate PR.
        const refusal = startPrCreate(repoPath, value.head, value.base, {
          // The trimmed spelling is what the mutation sends below, so the strip
          // shows the title the PR will actually carry.
          title: value.title.trim(),
          draft: value.draft,
          lens: createLens,
          noun: prNoun,
        });
        if (refusal) {
          toast.error(refusal);
          keepEndedSend();
          return;
        }
        // Captured before any await, so the `finally` arms exactly this claim.
        const claimedAt = prCreateStartedAt(repoPath, value.head);
        let outcome: "success" | "error" = "error";
        // Hoisted so the `finally` can arm the hand-off for a PR that exists even
        // when a step after it threw.
        let created: { number: number; url: string } | null = null;
        try {
          // Append the linked-issue chips as their exact keyword lines via the shared
          // composer (the single ref-block composition used by every create/edit save
          // path) — the forge does the real linking/auto-closing on merge. On a
          // Bitbucket repo with a Jira link the mention chips compose `Relates to KEY`
          // lines instead (the two clusters are mutually exclusive).
          const finalBody =
            canJiraMention && jiraChips.length > 0
              ? composeBodyWithJiraRefs(value.body, jiraChips)
              : composeBodyWithRefs(value.body, linkedIssues);
          // The submit's own picks (this closure's), filtered by the list as it
          // reads after the last await: a labels refetch during the duplicate
          // re-check can drop a name the dialog then shows as left off, while a
          // pick made after the submit started belongs to a later draft.
          const sentLabels = splitSelectedLabels(
            queryClient.getQueryData(
              repoLabelsOptions(repoPath, createLens).queryKey,
            ),
            selectedLabels,
          ).listed;
          // Begun after every early return, so a refusal leaves the chips as they were.
          const ticket = beginAttachmentPost(attachDraftKey, finalBody, false);
          let createdRef: Awaited<ReturnType<typeof createPr.mutateAsync>>;
          isBaseUsed.current = true;
          try {
            createdRef = await createPr.mutateAsync({
              base: value.base,
              // Head stays a bare LOCAL branch name either way: the backend pushes it
              // to origin and composes the `owner:branch` head ref itself on the
              // upstream path. Org-owned forks aren't supported by `gh pr create`
              // ("Using an organization as the <user> is currently not supported",
              // cli/cli#10093) — we don't pre-gate; gh's own error surfaces via
              // toastError below.
              head: value.head,
              title: value.title.trim(),
              body: finalBody,
              draft: value.draft,
              // Targets the fork ("origin") or its parent ("upstream"); the parent path
              // rejects reviewers/labels/assignees backend-side, so those keys are
              // omitted there.
              lens: createLens,
              // Bitbucket-only; omit the key otherwise (GitHub/GitLab byte-identical).
              // An empty selection also omits it, preserving server-side default reviewers.
              ...(canPickReviewers && reviewers.length > 0
                ? { reviewers: reviewers.map((r) => r.id) }
                : {}),
              // GitHub/GitLab only; omit the key (and for empty selections) so the
              // backend leaves create behavior untouched. The displayed chips, not
              // the raw selection: a name the target doesn't carry fails the
              // forge's whole post-create label edit.
              ...(canPickLabels && sentLabels.length > 0
                ? { labels: sentLabels.map((l) => l.name) }
                : {}),
              ...(canPickAssignees && assignees.length > 0
                ? { assignees: assignees.map((a) => a.id) }
                : {}),
              ...(ticket ? { attachments: ticket.refs } : {}),
              ...(claimsNewBranch(value.head) ? { creates: true } : {}),
            });
          } catch (e) {
            // Rust keeps every staged file on any Err, so the chips still hold.
            if (ticket)
              settleAttachmentPost(ticket, { posted: false, failed: [] });
            throw e;
          }
          // The PR exists: a reopen during the steps below starts a fresh draft.
          // Only ever forward: an older create settling after a newer one keeps the
          // newer draft marked created.
          createdGenRef.current = Math.max(
            createdGenRef.current ?? submitGen,
            submitGen,
          );
          const { url } = createdRef;
          // Null when the PR exists but its number couldn't be read: nothing below
          // may print, link, watch for or comment on PR 0.
          const number = createdNumberOf(createdRef);
          const failedImages = failedAttachmentsOf(createdRef);
          // The PR exists, so a failed labels/assignees step only warns.
          const followupError = followupErrorOf(createdRef);
          // Failed images can't follow the PR: the toast names the one image, or
          // counts several, and the whole session goes with the draft. Without a
          // ticket a reseed may already own the key, so only this submit's draft ends.
          if (ticket)
            settleAttachmentPost(ticket, {
              posted: true,
              failed: failedImages,
              discardFailed: true,
            });
          else if (
            draftRepoRef.current === repoPath &&
            seedGenRef.current === submitGen
          )
            endDraftAttachments(attachDraftKey);
          outcome = "success";
          if (number !== null) {
            created = { number, url };
            // Flip here, arm in the `finally`: the lane outlives the forge's answer,
            // so the strip needs the number now, while the steps below still run.
            markPrCreated(repoPath, value.head, { number, url });
          }
          const notes = value.notes.trim();
          track({
            name: "pull_request_created",
            properties: {
              is_draft: value.draft,
              has_ai_description: hasAiDescription,
              has_review_notes: notes.length > 0,
            },
          });
          // Reviewer notes are an AI-only surface (the field renders only when AI
          // is enabled), so the whole post + consume is gated on `aiEnabled` —
          // Hide-AI must post nothing and consume no deposit (no behavior change).
          // Without a number there is no PR to post on, so the notes stay deposited.
          if (aiEnabled && number !== null) {
            // Post the author's reviewer notes as the FIRST comment, BEFORE the review
            // fires — the automated review reads the conversation, so ordering is the
            // whole point. `asBot: false` (the user's own content). Its own try/catch:
            // a failed post must not abort the create — the review still gets the notes
            // via the `reviewNotes` event below.
            if (notes) {
              try {
                await api.forgePrComment(
                  repoPath,
                  number,
                  `${REVIEWER_NOTES_MARKER}\n\n${notes}`,
                  false,
                  createLens,
                );
                // Narrow to this PR's own key family under its lens: the
                // create's whole-repo settle refreshes the list, and a new PR
                // has no review of the viewer's for its review state to move.
                await queryClient.invalidateQueries({
                  queryKey: ["repo", repoPath, "pr", createLens, number],
                });
              } catch (e) {
                // Fires wherever the user is by then, so it names the repo it
                // belongs to when that isn't the one on screen.
                toastComposedError({
                  title: "PR created — posting reviewer notes failed.",
                  errors: [e],
                  description: originNoteFor(repoPath),
                });
              }
            }
            // Consume the deposit regardless of whether the comment posted, but
            // only when the cache held this head's note at submit.
            if (noteCached)
              consumeReviewNote(queryClient, repoPath, value.head);
          }
          // Creating on the parent means the PR lives under the upstream lens — flip
          // the persisted lens so the PRs tab shows it (no-op when already "upstream").
          // The disk write and the cache write are this repo's own and land whatever
          // is on screen; the interaction epoch and the selection clears are GLOBAL,
          // so off-screen they would cancel the live repo's in-flight navigation and
          // drop its selected pull request instead. Noted before the apply, as
          // `useSetRepoLens` does: a settling navigation would otherwise land its
          // lens over this one.
          if (createLens === "upstream") {
            const live = stillHere();
            if (live) useUiStore.getState().noteUserInteraction();
            applyRepoLens(queryClient, repoPath, "upstream", {
              clearSelections: live,
              persist: true,
            });
          }
          // Where it landed: the target slug for a fork contribution, else the
          // repository itself once this settles somewhere the user no longer is.
          // The slug arm is the narrow one — both remote reads behind it are gated
          // on the fork lens, so a plain repo never resolves one.
          const where = targetSlug
            ? ` in ${targetSlug}`
            : landedIn(repoPath).away;
          const view = url
            ? { label: "View", url, onClick: () => openExternalUrl(url) }
            : undefined;
          // Typed notes a missing number left unposted, named in the warning.
          const skipped: SkippedFollowup[] =
            aiEnabled && number === null && notes ? ["reviewer-notes"] : [];
          const warning = createdWarning("pr", failedImages, followupError, {
            skipped,
            noun: prNoun,
          });
          if (warning !== null)
            toastCreatedWarning({
              kind: "pr",
              title: warning,
              followupError,
              // The warning's title has no `where`, so a settle elsewhere names
              // the origin repo here.
              description:
                [originNoteFor(repoPath), url].filter(Boolean).join(" · ") ||
                undefined,
              view,
            });
          else
            toast.success(
              `Opened ${prNoun}${number === null ? "" : ` ${prRefForNoun(prNoun, number)}`}${where}`,
              {
                description: url || undefined,
                action: view && { label: view.label, onClick: view.onClick },
              },
            );
          // Close only: under <Activity>, setRepoTab/selectPr here would defer the close and
          // unmount until the panel is next shown (hoist navigation to RepositoryView, like
          // CreateLocalPrDialog). `open` is one host state across repos, so stillHere() and
          // the seed generation keep a late close off another repo's or a reseeded dialog.
          // flushSync: the close must commit before the create's hold ends, or the
          // retained twins hold the re-entry hint through the fade.
          if (stillHere() && seedGenRef.current === submitGen)
            flushSync(() => onOpenChange(false));
          // Draft gate: a draft PR fires no review unless the user opted into reviewing
          // drafts. A gated-out draft is NOT a lost review — an in-app Mark-ready fires
          // pr-open directly, and an EXTERNAL ready flip rides the catch-up poller's
          // 14-day window. Don't "fix" this by dropping the gate.
          const reviewDraftPrs = settings.data?.reviewDraftPrs ?? false;
          if (number !== null && (!value.draft || reviewDraftPrs)) {
            triggerAutomations({
              kind: "pr-open",
              repoPath,
              base: value.base,
              head: value.head,
              // `ahead` (git log) is newest-first, so the head is the first entry.
              headSha: ahead[0]?.hash,
              title: value.title.trim(),
              body: finalBody,
              commitSubjects: ahead.map((c) => c.subject),
              target: { type: "remote", number },
              reviewNotes: notes || undefined,
            });
          }
        } catch (e) {
          // Name the branch when the CREATE is what failed: two creates can be
          // stacked, and a bare forge error doesn't say which one died. No note when
          // the write may have landed (the error says to check), nor for a throw
          // from a step after the PR exists — that PR was created, whatever
          // followed it. Unconditional, guard or no guard: the
          // failure happened, so a landing in another repo names the one it
          // belongs to rather than going unsaid.
          const awayRepo = landedIn(repoPath).live
            ? null
            : repoNameFromPath(repoPath);
          // A renamed copy's refusal names the control this head's routing
          // offers. Every toast form and the notification carry this one sentence.
          const guided = withCrossNameGuidance(e, {
            head: status.data?.branch,
            branches: branches.data,
            remoteNames: remotes.data,
          });
          if (outcome === "error") {
            keepEndedSend();
            if (mayHaveLanded(guided)) {
              if (awayRepo) toastErrorWithNote(guided, `In ${awayRepo}`);
              else toastError(guided);
            } else {
              // A failed push says so; the notification's title is the same
              // sentence.
              const sentence = prCreateFailedSentence(
                prNoun,
                value.head,
                guided,
              );
              toastErrorWithNote(
                guided,
                awayRepo
                  ? `In ${awayRepo}, ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}.`
                  : `${sentence}.`,
              );
            }
            // The toast fades in seconds; this outlives it for a user who moved on.
            notifyPrCreateFailed({
              repoPath,
              head: value.head,
              noun: prNoun,
              error: guided,
            });
          } else if (awayRepo) toastErrorWithNote(guided, `In ${awayRepo}`);
          else toastError(guided);
        } finally {
          // The lane is also the duplicate-create admission guard, so the watcher
          // arms only once this flow's last step is done — armed at the forge's
          // answer, a fast list refetch could settle it mid-continuation and a
          // remounted dialog would re-arm Create over a PR that already exists.
          // Armed with the stamp captured at claim time: a stale one only yields a
          // watcher that no-ops and reaps itself, which is the designed outcome.
          if (outcome === "error") {
            // "error" latches to protect the retained draft, so it has to still
            // have one: a seed for another repo, a reseed after a return here,
            // or this mount moving on to another head already destroyed it, and
            // latching over that strands an entry the next open for this pair
            // would spend on nothing, or spends it keeping a newer draft.
            // "release" frees the lane and leaves other mounts' latches standing.
            const draftAlive =
              draftRepoRef.current === repoPath &&
              seedGenRef.current === submitGen &&
              form.state.values.head === value.head;
            settlePrCreate(
              repoPath,
              value.head,
              draftAlive ? "error" : "release",
            );
          } else if (created && claimedAt !== null) {
            armPrCreateHandOff(queryClient, {
              repoPath,
              head: value.head,
              lens: createLens,
              number: created.number,
              startedAt: claimedAt,
            });
          } else if (created === null) {
            // Created without a readable number: no row can ever match a hand-off,
            // so the lane frees now ("success" also clears a stale failed latch).
            settlePrCreate(repoPath, value.head, "success");
          }
        }
      } finally {
        run.end();
      }
    },
  });
  // Whether the draft on screen has its own create running: form-core's one
  // `isSubmitting` is cleared by a reseed, and again by the settle of a create
  // from the repo just left while this repo's draft sends.
  const createHold = useDraftCreateHold(form);

  // Each open lands on Title only while it is empty, since Enter there submits
  // the whole create: a kept draft (an AI draft still streaming or settled, a
  // create in flight, a failed create) whose Title is filled keeps the dialog's
  // default first focus, and one still empty lands on Title. The seed decides
  // once it knows what the title holds; the popup usually mounts after it, so
  // the Title input takes a pending focus as it attaches, ahead of Base UI's
  // initial focus, which defers to a focus already inside the popup. A close
  // drops a pending focus the input never took.
  const titleFocusPending = useRef(false);
  // An unchosen picker takes the open's focus instead, by the same pending
  // route: its wrapper's ref callback consumes the mark once, so a later
  // re-attach (an `<Activity>` show) never pulls focus back to it.
  const pickerFocusPending = useRef<"head" | "base" | null>(null);
  const pickerNodes = useRef<Record<"head" | "base", HTMLDivElement | null>>({
    head: null,
    base: null,
  });
  useEffect(() => {
    if (!open) {
      titleFocusPending.current = false;
      pickerFocusPending.current = null;
    }
  }, [open]);
  const focusTitleIfEmpty = () => {
    const input =
      form.state.values.title === "" ? document.getElementById(titleId) : null;
    titleFocusPending.current = form.state.values.title === "" && !input;
    input?.focus();
  };
  const attachTitle = (node: HTMLDivElement | null) => {
    if (node === null || !titleFocusPending.current) return;
    titleFocusPending.current = false;
    node.querySelector("input")?.focus();
  };
  const pickerTrigger = (node: HTMLDivElement | null) =>
    node?.querySelector<HTMLElement>('[role="combobox"]') ?? null;
  const focusPicker = (side: "head" | "base") => {
    const trigger = pickerTrigger(pickerNodes.current[side]);
    pickerFocusPending.current = trigger === null ? side : null;
    trigger?.focus();
  };
  const attachPicker = (side: "head" | "base", node: HTMLDivElement | null) => {
    pickerNodes.current[side] = node;
    if (node === null || pickerFocusPending.current !== side) return;
    pickerFocusPending.current = null;
    pickerTrigger(node)?.focus();
  };
  const retryParentRead = () => {
    if (parentBranches.isFetching) return;
    void parentBranches.refetch();
  };
  const attachHeadPicker = (node: HTMLDivElement | null) =>
    attachPicker("head", node);
  const attachBasePicker = (node: HTMLDivElement | null) =>
    attachPicker("base", node);

  // Seed branches each time the dialog opens from `defaultPrPair`: a side it
  // can't name stays unchosen and focused, except a Base the parent fills.
  // keepDefaultValues: otherwise the per-render options sync clobbers the
  // seeded values back to empty on an untouched form.
  // The pair an open seeds, from the opener's inputs as they are now; the
  // target as it is now too, so nothing refills Merge if it turns parent later.
  const seedPair = () => {
    const parentTarget =
      lensGate && (preset?.target ?? "upstream") === "upstream";
    // Empty until the parent's branches say whether it has the wanted one.
    const asksParent = parentTarget && wantedOnParent !== undefined;
    const seeded = defaultPrPair({
      handedHead: defaultHead,
      handedBase: preset?.base ?? (asksParent ? "" : defaultBase),
      current: currentName,
      defaultBranch: defaultBranch.data,
      parentTarget,
    });
    return { parentTarget, seeded };
  };
  // The head a kept draft is keyed on: the form's, or while the form holds
  // none, the head an open would seed.
  const retainedHead = () => form.state.values.head || seedPair().seeded.head;
  // This mount's own submit still running, before its lane claim too, until
  // the forge created its PR.
  const ownSendKeeps = () =>
    createHold.isRunning() && createdGenRef.current !== seedGenRef.current;
  // Whether an open keeps the draft the form holds: the seed's skip, and the
  // close-edge image discard, which predicts it for the images' lifetime. The
  // discard guard never reads it: a kept draft that no send still carries is
  // lost by a close, so that close asks. The seed passes its consuming reads;
  // the close passes `generating` and `hasLastFailed`, which spend nothing.
  //
  // A generation still streaming (or settled while closed), this repo's own
  // send (`ownSendKeeps`), the mark for the next open (`keepNextRef`), a
  // create on the retained head in the background, or a failed create's latch
  // (whichever mount set it) all keep. A `created` lane does not: the PR
  // shipped. The lane arms read the retained head, not this open's default,
  // and are gated on the draft being THIS repo's, or a head retained from the
  // repo just left would read and spend this repo's same-named lane. The
  // generation arm stays ungated: it owns its repo check, and a foreign open
  // must reach it to retire the AI draft the seed is about to destroy. The
  // `||` order is deliberate: a create in flight leaves the failed latch
  // unspent for a later reopen.
  const keepsDraft = (
    generation: boolean,
    failed: (repo: string, head: string) => boolean,
    keepNext: boolean,
    repo: string | null = repoPath,
  ) => {
    if (generation) return true;
    if (repo === null || draftRepoRef.current !== repo) return false;
    const retained = retainedHead();
    return (
      ownSendKeeps() ||
      keepNext ||
      prCreatePhase(repo, retained) === "creating" ||
      failed(repo, retained)
    );
  };
  const seedOnOpen = useEffectEvent(() => {
    // Spent by this seed whatever it decides.
    const keepNext = keepNextRef.current;
    keepNextRef.current = false;
    const discarded = discardedRef.current;
    discardedRef.current = false;
    const { parentTarget, seeded } = seedPair();
    const h = seeded.head;
    // A latch armed after the discard (its run settling before this open) goes
    // with the draft the user threw away.
    if (discarded) surface.consumeSkipSeed();
    else if (seededRef.current) {
      if (
        keepsDraft(
          surface.shouldSkipSeed(generating),
          consumeLastFailed,
          keepNext,
        )
      ) {
        // A kept draft still takes the opener's target and base, which its
        // label promised, as a fresh open seeds them; everything else stays the
        // draft's. This mount's own running create keeps its pair: its identity
        // controls are frozen. An opener with neither a preset nor a default
        // base (the pull requests list) leaves the draft's pair alone, and so
        // does one with a seed, whose draft was its own to begin with.
        if (seed === undefined && !createHold.isRunning()) {
          setAppliedPreset(preset);
          if (preset) {
            setTarget(preset.target);
            form.setFieldValue("base", preset.base);
          } else if (defaultBase !== undefined) {
            setTarget("upstream");
            form.setFieldValue("base", defaultBase);
          }
        }
        focusTitleIfEmpty();
        return;
      }
    }
    // The reset below destroys the draft this mount was holding, so the latch
    // waiting on it goes with it — keyed to that draft's OWN repo, which is how
    // a latch stops outliving a repo switch. Keyed rather than blanket so the
    // Compare tab's mount keeps its own waiting latch, which holds while its
    // head differs from this one; on a shared head the two are one key and this
    // spends it, as they always have.
    consumeLastFailed(draftRepoRef.current ?? repoPath, retainedHead());
    seededRef.current = true;
    draftRepoRef.current = repoPath;
    // The hold's draft moves in step: both count from zero and only this reset
    // bumps either, so a submit's `seedGenRef` capture names its run's draft.
    seedGenRef.current += 1;
    createHold.nextDraft();
    aiDescriptionRef.current = false;
    setReviewers([]);
    setAiProposal(null);
    setLabelEdits(NO_LABEL_EDITS);
    setDroppedLabels(null);
    setAssignees([]);
    // Reset the linked-issue chips (and their dismissed/probed refs) — the create
    // dialog opens with no seeded body refs; extraction/AI seeding repopulates.
    // This seeds the PRE-flip target's bucket, before `setTarget` below: harmless
    // only because the seed is empty and the reset clears every target anyway.
    resetLinkedIssues([]);
    // Same for the Jira mention cluster (Bitbucket + linked project).
    resetJiraChips([]);
    // Reset the target to the default (parent, or the preset's) every open, so a
    // prior fork/parent choice doesn't leak into the next PR.
    setAppliedPreset(preset);
    setTarget(preset?.target ?? "upstream");
    const seededFor: RemoteLens = parentTarget ? "upstream" : "origin";
    proposal.current =
      wantedOnParent === undefined
        ? null
        : { lens: seededFor, isFallback: false };
    isBaseUsed.current = false;
    endDraftAttachments(attachDraftKey);
    notesOwnedRef.current = false;
    const text = { title: seed?.title ?? "", body: seed?.body ?? "" };
    form.reset(
      {
        head: h,
        // Seed the LOCAL (fork) base first; the base-reconcile effect below
        // swaps in the parent's default branch when the parent target is active
        // (and its branches have loaded). A ComparePanel-seeded `defaultBase` is
        // a local branch, so it only applies to the fork target; a preset's base
        // is already its own target's.
        base: seeded.base,
        ...text,
        // Seed each open from the setting so the draft default reflects the current
        // preference, not a prior open's toggle.
        draft: settings.data?.createPrsAsDraft ?? false,
        // Cleared on open; ReviewerNotesField re-seeds from the head branch's
        // deposit (if any) once its query resolves.
        notes: "",
      },
      { keepDefaultValues: true },
    );
    baseline.mark(text);
    // On the parent target an empty Base is the reconcile's transient, filled
    // once the parent's branches load, so only Merge takes focus there.
    const side = unchosenSide(seeded.head, seeded.base);
    if (side === "head" || (side === "base" && !parentTarget))
      focusPicker(side);
    else focusTitleIfEmpty();
  });
  useSeedOnOpen(open, seedOnOpen);

  // Owned notes that differ from the head's cached deposit, emptied ones
  // included: the deposit is what a reopen on that head seeds again, and the
  // field's Clear empties it too.
  const notesTyped = (notes: string, notesHead: string) => {
    const deposit = notesHead
      ? queryClient.getQueryData(
          reviewNoteOptions(openedIn, notesHead).queryKey,
        )
      : undefined;
    return notes.trim() !== (deposit?.body ?? "").trim();
  };
  // A close whose draft the next open's seed will reset ends its staged images
  // now; a kept draft holds them. Read at close time, spending no latch: a
  // running generation stands in for the settled-while-closed latch it sets
  // when it ends. A confirmed discard keeps nothing. Edge only, so an
  // `<Activity>` re-show's replay ends nothing.
  const wasOpenRef = useRef(open);
  const endDiscardedAttachments = useEffectEvent(() => {
    if (
      !discardedRef.current &&
      keepsDraft(
        generating,
        hasLastFailed,
        keepNextRef.current,
        draftRepoRef.current,
      )
    )
      return;
    endDraftAttachments(attachDraftKey);
  });
  useEffect(() => {
    const closed = wasOpenRef.current && !open;
    wasOpenRef.current = open;
    if (closed) endDiscardedAttachments();
  }, [open]);
  // Whether the draft holds typed text that a close would lose.
  const isDirty = () => {
    if (createHold.isRunning()) return false;
    const v = form.state.values;
    return (
      baseline.changed({ title: v.title, body: v.body }) ||
      (notesOwnedRef.current && notesTyped(v.notes, v.head))
    );
  };
  // Both marks of a close, on its edge only and ahead of the passive clean-up
  // above, which reads them.
  const wasShownRef = useRef(open);
  const markClose = useEffectEvent(() => {
    if (discardedRef.current) return;
    const wasLeft = mount !== undefined && openedIn !== repoPath;
    if ((replaced || wasLeft) && isDirty()) keepNextRef.current = true;
    ranAtCloseRef.current = generating && draftRepoRef.current === repoPath;
  });
  useLayoutEffect(() => {
    const closed = wasShownRef.current && !open;
    wasShownRef.current = open;
    if (open) ranAtCloseRef.current = false;
    else if (closed) markClose();
  }, [open]);

  // Live head/base drive the "N commits" hint, AI generation, and submit gate.
  const head = useSelector(form.store, (s) => s.values.head);
  const base = useSelector(form.store, (s) => s.values.base);
  // Live notes feed the AI-description prompt (so a generated description can
  // reflect the reviewer notes) and the ReviewerNotesField's seeding provenance.
  const notes = useSelector(form.store, (s) => s.values.notes);
  const isSubmitting = createHold.running;
  const shownSubmitting = useRetained(isSubmitting, open);
  const attachOwner = useAttachmentOwner("pr-create", true, host, mount);
  const createAccess = useRepoWriteAccess(repoPath, createLens, open);
  const descHostedImages = hostedImagesFor(repoPath, useForgeGhHost(repoPath));
  const attachGate = useAttachmentSupport({
    forge: forge.data,
    access: createAccess.data,
    enabled: open,
  });
  const draftAttachments = useDraftAttachments({
    draftKey: attachDraftKey,
    owner: attachOwner,
    gateReason: attachGate,
    holdReason: null,
    writeDraft: (_key, update) =>
      form.setFieldValue("body", (prev) => update(prev)),
  });
  // Generate rewrites the body and a running create already sent it, so both
  // hold Attach and chip Remove. The posting arm also covers a reopen over a
  // create still uploading, where a stage would be dropped silently.
  const descAttachments = draftAttachments.withHold(
    (() => {
      switch (true) {
        case generating:
          return AI_DRAFT_PENDING_REASON;
        case draftAttachments.posting > 0:
          return uploadingReason(draftAttachments.posting, "creating");
        case shownSubmitting:
          return ACT_PENDING_REASON;
        default:
          return null;
      }
    })(),
  );
  // Released with the retained flag: a successful create closes the dialog
  // before its hold ends, and the fade keeps the submitted pair.
  if (!shownSubmitting && submittedGate !== null) setSubmittedGate(null);
  // Why the identity controls freeze: they pick what the create targets, and the
  // push plus the forge call can run for minutes, so the picker reads as dead
  // without a reason. Null when idle, which is what re-enables the controls.
  const identityLockReason = shownSubmitting
    ? `Creating the ${prNoun} — the target is locked until it finishes.`
    : null;
  // Survives this dialog closing, unlike `isSubmitting` — a create dismissed
  // mid-flight still owns the head branch through the catch-up window after the
  // forge answers. Filtered to BLOCKING lanes: an entry whose guard has been
  // released refuses nothing and only holds the list's spot. The entry, not
  // just a boolean, so the hint below can name the number it already has.
  const lane = usePrCreates(repoPath).find(
    (c) => c.head === head && laneBlocks(c),
  );
  // The RE-ENTRY case only. This submit claims the lane synchronously, so the
  // flag is also true during the user's own create — which `isSubmitting`
  // already covers, and where a "someone else is creating this" refusal would
  // be nonsense under a spinning button.
  const creatingElsewhere = lane !== undefined && !isSubmitting;
  const laneHint = lane && !isSubmitting ? laneHintFor(lane) : null;
  const shownLaneHint = useRetained(laneHint, open);

  // Fork-side base when reconciling back from the parent target: the seed's
  // rule, so an unknown default leaves Base unchosen.
  const forkFallbackBase = useEffectEvent(() =>
    defaultBaseFor(form.state.values.head, defaultBranch.data),
  );
  // The preset's ref, exactly while its base is selected on its target.
  const activeBaseRef =
    presetBase !== null && base === presetBase.name ? presetBase.ref : null;
  // Reconcile the base when the target changes (or the parent's branches arrive):
  // re-seed ONLY when the current base isn't a valid option for the active target, so
  // a user-picked base survives a target toggle where it still fits — this never
  // fights the user's own edit. Held while submitting: the create already sent
  // its base, which stays on screen until the submit settles.
  // The rule is `createPrIdentity`'s, which generation runs and their
  // deliveries also read. On the parent it waits for the parent refs (else it
  // would clear the seed mid-fetch); on the fork it re-seeds only a base that
  // no longer fits (e.g. a parent branch that isn't a local one).
  useEffect(() => {
    if (!open || isSubmitting) return;
    const { reseed } = createPrIdentity({
      lens: createLens,
      base,
      head: form.state.values.head,
      draft: seedGenRef.current,
      parent: {
        pending: parentBranches.isPending,
        names: parentNames,
        base: parentBase,
        wanted: wantedRead,
      },
      proposal: proposal.current,
      isBaseHeld: generating || isBaseUsed.current,
      forkNames: names,
      forkBase: () => defaultBase ?? forkFallbackBase(),
      // The rule reads only the selected preset's ref.
      presetBase:
        activeBaseRef === null ? null : { name: base, ref: activeBaseRef },
    });
    // Set whenever the rule fires, an equal value included: the set re-runs
    // the form validator, which clears a stale fork-side error.
    if (reseed === null) return;
    form.setFieldValue("base", reseed);
    if (wantedOnParent !== undefined)
      proposal.current = {
        lens: createLens,
        isFallback: createLens === "upstream" && wantedRead === "missed",
      };
  }, [
    open,
    isSubmitting,
    createLens,
    parentBranches.isPending,
    parentBase,
    wantedRead,
    generating,
    base,
    parentNames,
    names,
    activeBaseRef,
    defaultBase,
    wantedOnParent,
    form,
  ]);
  // The refs to compare, both spelled in full: a bare name resolves to a same-named
  // tag first. On the parent target the picked base is an upstream branch name, so
  // it is `refs/remotes/upstream/<base>` — a local `main` would be a stale proxy for
  // the parent's branch; on the fork target both pickers offer local branches, and
  // Base also a seeded one that only origin has.
  // While the parent fetch is in flight `base` is still the fork-seeded local name
  // and the upstream ref may not exist yet → yield null so the compare query stays
  // idle rather than erroring. A selected preset base reads its own ref instead.
  // This is the base's IDENTITY ref, the one "same branch" compares.
  const identityBaseRef = createPrBaseRef({
    lens: createLens,
    base,
    parentPending: parentBranches.isPending,
    activeRef: activeBaseRef,
  });
  const compareHeadRef = head ? `refs/heads/${head}` : null;
  const sameBranch = isSameBranchRef(identityBaseRef, head);
  // The ref the count, the commit list and the AI diff read. On the own target
  // with no preset ref it is origin's copy of the base when the local
  // remote-branch read lists one, since the forge opens the pull request
  // against that; the local branch once the read answered without it or
  // failed, and undecided (null) until then so nothing is counted against a
  // guessed ref before the read answers.
  const remoteBranches = useRemoteBranches(repoPath, open);
  const countBaseRef = (() => {
    if (identityBaseRef === null) return null;
    if (activeBaseRef !== null || targetIsParent) return identityBaseRef;
    if (remoteBranches.data) {
      return remoteBranches.data.some(
        (b) => b.remote === "origin" && b.name === base,
      )
        ? `refs/remotes/origin/${base}`
        : identityBaseRef;
    }
    return remoteBranches.isError ? identityBaseRef : null;
  })();
  // Null on the same branch explicitly: the hook's own `base !== compare` gate
  // no longer catches it once the count reads origin's ref.
  const comparison = useBranchAhead(
    repoPath,
    sameBranch ? null : countBaseRef,
    compareHeadRef,
  );
  const ahead = comparison.data ?? [];
  const nothingToMerge = sameBranch || ahead.length === 0;
  // Status line only: the ref read or the count for this exact pair has no
  // answer yet. Create stays held plainly through it by `nothingToMerge`.
  const counting =
    compareHeadRef !== null &&
    identityBaseRef !== null &&
    !sameBranch &&
    (countBaseRef === null || comparison.isPending);

  // Duplicate probe: an open PR from this head against the chosen target already
  // exists. Probe with the target's lens ("upstream" composes owner:branch
  // Rust-side; pass the BARE head).
  const branchPrs = usePrsForBranch(repoPath, head || null, open, createLens);
  const existingPr = duplicateOf(branchPrs.data, base, createLens);
  // Read here rather than in the submit handler, so the staleness that decides
  // whether submit re-checks is a tracked render input and refreshes on the
  // observer's own stale timer.
  const probeFresh = branchPrs.isSuccess && !branchPrs.isStale;

  // The one submit gate, shared by the button, the mod+enter chord, and the
  // form's native submit: Enter must submit exactly when the button would.
  // The `existingPr` arm blocks on whatever rows the probe last RESOLVED — stale
  // rows included, until their refetch clears them; a probe still awaiting its
  // first result never holds submit, and the handler re-checks the head
  // before claiming the lane when freshness has lapsed. The gate itself stays
  // zero-latency.
  // Creating the PR pushes its head, which Keep local refuses; a local pull
  // request (no push) stays the way out, so the head stays pickable.
  const headKeptLocal = keptLocal.has(head);
  // The side the user still has to choose, Merge first.
  const unchosen = forgeUnchosenSide({
    head,
    base,
    baseLoading,
    readFailed: parentReadFailed,
    targetIsParent,
    parentBase,
  });
  // Holds Create and Generate apart from the count: an empty side has no pair,
  // whatever the cache holds for the half-empty key.
  const sideEmpty = head === "" || base === "";
  // Nothing to pick from; a Base that survived the reconcile (a preset's ref)
  // stays shown and usable.
  const baseUnreadable = parentReadFailed && base === "";
  const submitBlocked =
    headKeptLocal ||
    unchosen !== null ||
    sideEmpty ||
    generating ||
    nothingToMerge ||
    baseLoading ||
    isSubmitting ||
    creatingElsewhere ||
    Boolean(existingPr) ||
    !!offlineHold ||
    draftAttachments.attaching;
  const shownSubmitBlocked = useRetained(submitBlocked, open);
  // Holds no reason sentence outranks: each explains itself in the dialog.
  const plainHold =
    nothingToMerge || baseLoading || creatingElsewhere || Boolean(existingPr);
  // A kept-local head, an unchosen side, the running draft, the running
  // create, an image still attaching, and offline carry a reason, ranked in
  // that order, so a flip between them never drops focus. The attaching reason
  // shows only while no plain disable (the lane hint, the duplicate notice,
  // nothing-to-merge, the base-branch load) is on, so its settle never takes
  // the reason from a still-held button.
  const offlineSubmit = useDisabledReason({
    disabled: shownSubmitBlocked,
    reason: (() => {
      switch (true) {
        case headKeptLocal:
          return keptLocalPrReason(head);
        case baseUnreadable:
          return parentReadLine;
        case unchosen !== null:
          return UNCHOSEN_COPY[unchosen];
        case generating:
          return AI_DRAFT_PENDING_REASON;
        case shownSubmitting:
          return ACT_PENDING_REASON;
        case draftAttachments.attaching && !plainHold:
          return ATTACHING_REASON;
        default:
          return offlineHold;
      }
    })(),
    title: SUBMIT_HINT,
    describedBy: shownLaneHint ? creatingHintId : undefined,
  });
  // The one line under the pickers, decided once: the render reads it, and so
  // does which element carries Create's reason id.
  const statusArm = forgeStatusArm({
    parentReadFailed,
    baseLoading,
    fetchError: Boolean(parentFetchError),
    unchosen,
    sideEmpty,
    sameBranch,
    counting,
    // A failed refresh over a loaded count keeps the count.
    countFailed: comparison.isLoadingError,
  });
  // The unchosen line is Create's description while it is both the shown arm
  // and the reason; the footer's copy then stays out, so it is announced once.
  const unchosenAnnounced =
    statusArm === "unchosen" &&
    unchosen !== null &&
    offlineSubmit.blockedReason === UNCHOSEN_COPY[unchosen];
  // The same carrier for the failed parent read's line.
  const readFailedAnnounced =
    statusArm === "parentReadFailed" &&
    offlineSubmit.blockedReason === parentReadLine;
  // Generate's hold. The shared states reuse Create's sentences in Create's
  // relative order; a running create comes first, with Generate's own
  // sentence. Nothing to merge and an empty side the parent is about to fill
  // stay plain disables the status line explains.
  const generateHeld =
    unchosen !== null || sideEmpty || nothingToMerge || shownSubmitting;
  const generateReason = (() => {
    switch (true) {
      case shownSubmitting:
        return CREATE_PENDING_GENERATE_REASON;
      case baseUnreadable:
        return parentReadLine;
      case unchosen !== null:
        return UNCHOSEN_COPY[unchosen];
      default:
        return undefined;
    }
  })();
  // Any focused control that goes natively disabled hands focus to Title (the
  // hook). The one body landing is a removed Retry: it leaves focus on body at
  // this commit (Base UI moves it to the popup in a later microtask), so only
  // on the failed line leaving, still on the parent with no create running,
  // does Title take it; focus the user moved elsewhere stays there.
  useLandStrandedFocus(titleId);
  const landReadRecovered = useEffectEvent(() => {
    if (!open || !targetIsParent || createHold.isRunning()) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    document.getElementById(titleId)?.focus();
  });
  const readFailedBefore = useRef(parentReadFailed);
  useLayoutEffect(() => {
    const left = readFailedBefore.current && !parentReadFailed;
    readFailedBefore.current = parentReadFailed;
    if (left) landReadRecovered();
  }, [parentReadFailed]);

  // Linked-issue chip cluster — extraction seeding, AI union, candidate ranking and
  // the chip mutations live in the shared hook. Gated on a usable tracker AND the
  // dialog being open; the parent target reads the parent's issues (createLens).
  const {
    chips: linkedIssues,
    resetWith: resetLinkedIssues,
    toggleKeyword: toggleIssueKeyword,
    remove: removeIssue,
    pick: pickIssue,
    pinCandidates: pinIssueCandidates,
    upsertFromDraft: upsertAiIssues,
  } = useLinkedIssueChips({
    repoPath,
    lens: createLens,
    enabled: open && canLinkIssues,
    headBranch: head || null,
    commitSubjects: ahead.map((c) => c.subject),
  });

  // Jira mention chips — the Bitbucket-only sibling cluster; composes
  // `Relates to KEY` lines, no keyword toggle.
  const {
    chips: jiraChips,
    resetWith: resetJiraChips,
    remove: removeJiraChip,
    pick: pickJiraChip,
    pinCandidates: pinJiraCandidates,
    upsertFromDraft: upsertAiJira,
  } = useJiraMentionChips({
    repoPath,
    enabled: open && canJiraMention,
    headBranch: head || null,
    commitSubjects: ahead.map((c) => c.subject),
    link: jiraLink.data ?? null,
  });

  // The DERIVED lens, never raw `target`: adding the upstream remote moves
  // `createLens` without touching `target`.
  const labelTarget: LabelTargetSig = { repoPath, lens: createLens };
  // The dialog side of a delivery's live identity, read by a run that settles
  // long after the render that started it.
  const identityStateRef = useRef<IdentityState>({
    repoPath,
    target,
    forkNames: names,
    defaultBase,
    defaultBranch: defaultBranch.data,
    wantedOnParent,
    preset: appliedPreset,
  });
  useLayoutEffect(() => {
    identityStateRef.current = {
      repoPath,
      target,
      forkNames: names,
      defaultBase,
      defaultBranch: defaultBranch.data,
      wantedOnParent,
      preset: appliedPreset,
    };
  }, [
    repoPath,
    target,
    names,
    defaultBase,
    defaultBranch.data,
    wantedOnParent,
    appliedPreset,
  ]);

  function toggleLabel(name: string, on: boolean) {
    setLabelEdits((prev) =>
      toggleLabelSets(prev.added, prev.removed, name, on),
    );
  }

  const selectedLabels = deriveSelectedLabels({
    ai: aiProposal,
    added: labelEdits.added,
    removed: labelEdits.removed,
    current: labelTarget,
  });
  // What renders is exactly what submits: names the current target doesn't
  // carry (another target's proposal, a pick made there, a label its loaded
  // list no longer holds) stay out of both, and with no list data nothing is
  // sent. A held name the loaded list lacks, or every held name while no list
  // is loaded, is named under the row.
  const labelSplit = splitSelectedLabels(repoLabels.data, selectedLabels);
  const selectedChips = labelSplit.listed;
  const unloadedPicks = labelSplit.loaded ? [] : [...selectedLabels];
  // A suggested name the loaded list now holds (created in the picker, or
  // brought by a refetch) is no longer reported, judged as the parse judges it.
  // With no list, a name held as a pick is left to the unloaded line.
  const labelNames = repoLabels.data?.map((l) => l.name);
  const shownDroppedLabels = namesForTarget(droppedLabels, labelTarget).filter(
    (name) =>
      labelNames === undefined
        ? !selectedLabels.has(name)
        : !droppedLabelResolves(labelNames, name),
  );

  // AI title+description generation — shared by the Generate button and the
  // dialog-local generate chord.
  function runGenerate() {
    setDroppedLabels(null);
    // Every query-backed input is read inside the run, for the target it
    // resolves, except a cached reviewer note, which is pinned at the press.
    // Proposals are stamped with `run.target()`; each delivery and the label
    // pick compare `run.identity()` with the dialog's.
    const stateOf = (
      values: { base: string; head: string },
      s: IdentityState,
    ): CreatePrDialogState => ({
      target: s.target,
      base: values.base,
      head: values.head,
      draft: seedGenRef.current,
      forkNames: s.forkNames,
      forkBase: () =>
        s.defaultBase ?? defaultBaseFor(values.head, s.defaultBranch),
      wantedOnParent: s.wantedOnParent,
      proposal: proposal.current,
      preset: s.preset,
    });
    const pressed = { draft: seedGenRef.current, pick: lastPick.current };
    const run = createPrRunInputs(
      queryClient,
      {
        repoPath,
        state: stateOf(
          { base, head },
          {
            repoPath,
            target,
            forkNames: names,
            defaultBase,
            defaultBranch: defaultBranch.data,
            wantedOnParent,
            preset: appliedPreset,
          },
        ),
        identity: {
          lens: createLens,
          baseRef: identityBaseRef,
          head,
          draft: seedGenRef.current,
        },
        notes,
        notesOwned: notesOwnedRef.current,
      },
      // Pinned here, in the handler: a reseed landing before the run's first
      // read must not pair one cycle's chips with another's generation.
      { issues: pinIssueCandidates(), jira: pinJiraCandidates() },
    );
    // A result lands only while the dialog's identity equals the run's. The
    // dialog's is read over the caches its reconcile settles on, so a gate or
    // parent read the run already saw counts before the dialog renders it.
    // Any other identity cancels the run and writes nothing, and says why, once,
    // unless the user's own change moved it.
    let isTold = false;
    const movedByUser = (live: CreatePrIdentity, liveBase: string) => {
      const now = identityStateRef.current;
      if (
        now.repoPath !== repoPath ||
        now.target !== target ||
        live.head !== head ||
        live.draft !== pressed.draft
      )
        return true;
      const pick = lastPick.current;
      return (
        live.lens === run.identity().lens &&
        pick !== pressed.pick &&
        pick?.base === liveBase
      );
    };
    const identityMoved = () => {
      const { identity: live, base: liveBase } = cachedCreatePrIdentity(
        queryClient,
        repoPath,
        stateOf(form.state.values, identityStateRef.current),
      );
      if (sameCreatePrIdentity(live, run.identity())) return false;
      cancel();
      const hasFallenBack = run.fellBackFrom() === live.lens;
      if (!isTold && (hasFallenBack || !movedByUser(live, liveBase))) {
        isTold = true;
        toast.error(
          hasFallenBack ? FELL_BACK_COPY[live.lens] : BASE_MOVED_COPY,
        );
      }
      return true;
    };
    // The returned promise resolves with the COMPLETE draft (null on bail/abort/
    // error), which is what keeps the dropped-label hint off mid-stream partials.
    generate(
      base,
      head,
      ahead.map((c) => c.subject),
      (d) => {
        if (identityMoved()) return;
        isBaseUsed.current = true;
        form.setFieldValue("title", d.title);
        form.setFieldValue("body", d.body);
        // Flagged on delivery, not on start: a run that writes nothing (bailed,
        // failed, aborted before the first chunk) leaves a hand-typed
        // description, and the reopen may skip the seed that would reset this.
        if (d.body.trim()) aiDescriptionRef.current = true;
        // Each chunk's parse supersedes the last; the user's own picks and
        // removals live beside it, untouched.
        setAiProposal(applyAiProposal(d.labels, run.target()));
        // Union the model's proposed issue links into the chip cluster of the
        // run's target: its numbers were grounded in that target's issues, so a
        // chunk arriving after a flip must not land in the other one.
        upsertAiIssues({ closes: d.closes, relates: d.relates }, run.target());
        // Union the model's proposed Jira mentions into the mention cluster.
        upsertAiJira({ jiraMentions: d.jiraMentions });
      },
      // Carries the author's reviewer notes, pinned at the press.
      run.inputs,
      undefined,
      // Skipped once the dialog has moved off the run's target. The identity
      // carries the target's lens over the caches, which a render's lens lags
      // after a gate change. A repo switch aborts the run from an effect, so a
      // pick that starts before it runs is aborted with nothing landing.
      { stillCurrent: () => !identityMoved() },
      // Diffs the remote-tracking base the count reads (a preset's, origin's
      // copy, or the parent's); the prompt still names the bare base.
      {
        baseDiffRef: countBaseRef?.startsWith("refs/remotes/")
          ? countBaseRef
          : undefined,
        range: run.range,
      },
    ).then(
      (final) => {
        if (final && identityMoved()) {
          surface.noteRunSettled(false);
          return;
        }
        if (final) {
          setDroppedLabels({ names: final.droppedLabels, sig: run.target() });
          // The post-stream label pick arrives only here, so title and body the
          // user edited meanwhile stay theirs. It replaces the streamed proposal
          // under the same target stamp.
          const picked = final.pickedLabels ?? [];
          if (picked.length > 0)
            setAiProposal(applyAiProposal(picked, run.target()));
        }
        surface.noteRunSettled(final !== null);
      },
      // Two-arm, never a trailing .catch: a settle must be reported exactly
      // once, and a throw in the arm above must not report a second time.
      () => surface.noteRunSettled(false),
    );
  }
  // Context-sensitive reuse of the `generate-commit-message` binding while this
  // dialog is open. `run` is undefined with AI off — no Generate surface, so
  // the chord falls through instead of being swallowed for nothing. A running
  // create holds it like the button: the draft it would revise has been sent.
  // The held look is retained through the close fade, so this gate adds `open`.
  const generateChord = useGenerateChord({
    enabled:
      open &&
      !generating &&
      unchosen === null &&
      !sideEmpty &&
      !nothingToMerge &&
      !isSubmitting,
    run: aiEnabled ? runGenerate : undefined,
  });
  const generateHint = generateChord.hint;

  const expand = useExpandableEditor(open);
  const popupRef = useRef<HTMLDivElement>(null);
  const finalFocus = useCreatePrReturn(popupRef, open, host === "agent");
  // Only this mount's own send skips the prompt: its title, body and reviewer
  // notes are read-only while it runs, and the next open keeps its draft until
  // the PR exists.
  const guard = useDiscardGuard({
    open,
    isDirty,
    prompt: { kind: "draft" },
    onOpenChange,
    // The draft goes for good: the run, its latch, the failed-create latch on
    // the head the next seed would read, and (at the close edge) staged images.
    onDiscard: () => {
      if (createHold.isRunning()) return;
      discardedRef.current = true;
      surface.discard();
      consumeLastFailed(draftRepoRef.current ?? repoPath, retainedHead());
    },
  });
  // Asked of the draft's own repository, which needn't be the one on screen.
  const onCloseComplete = useLeaveWhenSpent({
    mount,
    open,
    popupRef,
    isSending: isSubmitting,
    isSpent: () =>
      !createHold.isRunning() &&
      !keepsDraft(
        ranAtCloseRef.current,
        hasLastFailed,
        keepNextRef.current,
        draftRepoRef.current,
      ),
  });
  return (
    <Dialog
      open={open}
      onOpenChange={guard.onOpenChange}
      onOpenChangeComplete={onCloseComplete}
    >
      <DialogContent
        ref={popupRef}
        finalFocus={finalFocus}
        className={cn(
          "flex max-h-[85vh] flex-col sm:max-w-2xl",
          expand.contentClass,
        )}
        // mod+enter submits from anywhere in the dialog, the X close included:
        // it's captured on DialogContent (the Popup), since the X renders as a
        // sibling of the <form>. A nested modal's keys (the attachment
        // lightbox), which React bubbles here across portals, are ignored.
        // Submit only under the SubmitButton's gates (handleSubmit then enforces
        // the field validators); the held look is retained through the close
        // fade, so the live gates add `open`.
        onKeyDown={expand.composeKeyDown((e) => {
          if (fromOtherModal(e.target, e.currentTarget)) return;
          if (eventToBinding(e) === "mod+enter") {
            e.preventDefault();
            if (open && !submitBlocked) form.handleSubmit();
            else if (open) draftAttachments.noteSubmitHeld();
            return;
          }
          // The generate chord runs this dialog's own Generate while it's open,
          // swallowed whenever it may fire, enabled or not. With Hide-AI on
          // there's no Generate here and the chord falls through to the
          // listener, where the page-level generate-commit-message can't
          // answer under an open dialog.
          generateChord.onKeyDown(e);
        }, fromLabelPicker)}
      >
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (open && !submitBlocked) form.handleSubmit();
            else if (open) draftAttachments.noteSubmitHeld();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8">Create {prNoun}</DialogTitle>
            <DialogDescription>
              Pushes <span className="font-mono">{head || "…"}</span> and opens
              a {prNoun} into <span className="font-mono">{base || "…"}</span>{" "}
              on {targetSlug ?? remoteLabel}.
            </DialogDescription>
          </DialogHeader>

          {/* Fields scroll; the header and submit footer stay pinned so a long
              body can't push the dialog off-screen. */}
          <div
            className={cn(
              DIALOG_SCROLL,
              "min-h-0 flex-1 space-y-4",
              expand.bodyClass,
            )}
          >
            {/* Fork PR-create: choose the repo the PR opens against. Hidden unless
                this is a GitHub fork with an upstream remote. Default = parent. */}
            {shownGate && (
              <div className="space-y-1.5">
                <Label id={createInGroupId}>Create in</Label>
                <div
                  className="flex items-center gap-1"
                  role="group"
                  aria-labelledby={createInGroupId}
                >
                  {(
                    [
                      {
                        value: "upstream",
                        label: "Parent",
                        slug: upstreamSlug,
                      },
                      { value: "origin", label: "Fork", slug: forkSlug },
                    ] as const
                  ).map((b) => (
                    <DisabledReasonButton
                      key={b.value}
                      type="button"
                      variant={target === b.value ? "secondary" : "ghost"}
                      size="xs"
                      aria-pressed={target === b.value}
                      title={b.slug ?? undefined}
                      // Frozen while a submit runs: this and the head select are
                      // the create's identity axes, and a submit awaits before it
                      // claims its lane, so a mid-flight change would retarget
                      // the duplicate probe away from what is being created.
                      disabled={shownSubmitting}
                      reason={identityLockReason}
                      onClick={() => setTarget(b.value)}
                    >
                      {b.label}
                      {b.slug ? (
                        <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                          {b.slug}
                        </span>
                      ) : null}
                    </DisabledReasonButton>
                  ))}
                </div>
              </div>
            )}

            {/* Fork without an `upstream` remote: offer to add it. Mutually exclusive
                with the picker above (`canOffer` requires the live gate OFF, the
                picker the shown one ON). */}
            {!shownGate &&
              upstreamOffer.canOffer &&
              upstreamOffer.forkParent !== null && (
                <AddUpstreamOfferCard
                  forkParent={upstreamOffer.forkParent}
                  pending={upstreamOffer.pending}
                  heldReason={identityLockReason}
                  onAdd={() => void upstreamOffer.addUpstream()}
                />
              )}

            <div className="flex items-end gap-2">
              <div className={BRANCH_PICKER_CLASS} ref={attachHeadPicker}>
                <form.AppField name="head">
                  {(field) => (
                    <field.SelectField
                      label="Merge"
                      items={items}
                      annotations={annotations}
                      // Frozen while a submit runs — see the "Create in" picker.
                      disabled={shownSubmitting}
                      sizeToContent
                      placeholder={BRANCH_PLACEHOLDER}
                    />
                  )}
                </form.AppField>
              </div>
              <span className="shrink-0 pb-2 text-xs text-muted-foreground">
                into
              </span>
              <div className={BRANCH_PICKER_CLASS} ref={attachBasePicker}>
                <form.AppField name="base">
                  {(field) => (
                    <SelectControl
                      label="Base"
                      value={field.state.value}
                      onValueChange={(picked) => {
                        proposal.current = null;
                        lastPick.current = { base: picked };
                        field.handleChange(picked);
                      }}
                      items={baseLoading || baseUnreadable ? {} : baseItems}
                      annotations={baseAnnotations}
                      disabled={baseLoading || baseUnreadable}
                      sizeToContent
                      placeholder={
                        baseLoading || baseUnreadable
                          ? undefined
                          : BRANCH_PLACEHOLDER
                      }
                    />
                  )}
                </form.AppField>
              </div>
            </div>
            {/* The select field has no warning slot, so the reason renders here
                and is the submit's description; the footer's sr-only copy then
                stays out, so the sentence is announced once. */}
            {headKeptLocal && (
              <p id={offlineSubmit.reasonId} className="text-xs text-warning">
                {keptLocalPrReason(head)}
              </p>
            )}
            <div className="space-y-0.5">
              <p className="font-mono text-xs wrap-break-word text-foreground/80">
                {head || "…"} <span className="text-muted-foreground">→</span>{" "}
                {targetIsParent && base ? `upstream/${base}` : base || "…"}
              </p>
              {(() => {
                switch (statusArm) {
                  case "parentReadFailed":
                  case "baseLoading": {
                    // One tree for both arms, so the status region is already
                    // mounted when the read's failure reaches it and only its
                    // text changes; the count lines stay out of it. A refetch
                    // holds Retry with a reason, so focus stays on it.
                    const failed = statusArm === "parentReadFailed";
                    return (
                      <div className="flex items-center gap-2">
                        <div role="status">
                          <p
                            id={
                              readFailedAnnounced
                                ? offlineSubmit.reasonId
                                : undefined
                            }
                            className={cn(
                              "text-xs",
                              failed && !parentBranches.isFetching
                                ? "text-warning"
                                : "text-muted-foreground",
                            )}
                          >
                            {failed ? parentReadLine : PARENT_FETCHING_COPY}
                          </p>
                        </div>
                        {failed ? (
                          <DisabledReasonButton
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={parentBranches.isFetching}
                            reason={
                              parentBranches.isFetching
                                ? PARENT_RETRYING_REASON
                                : null
                            }
                            onClick={retryParentRead}
                          >
                            Retry
                          </DisabledReasonButton>
                        ) : null}
                      </div>
                    );
                  }
                  case "fetchError":
                    // Fetch failed but local upstream refs (if any) still
                    // populate the picker: surface the error inline, keep the
                    // control usable.
                    return (
                      <p className="text-xs text-warning">
                        Couldn't fetch upstream: {parentFetchError}
                      </p>
                    );
                  case "unchosen":
                    // A prompt, not a problem: the count line's muted tone.
                    return (
                      <p
                        id={
                          unchosenAnnounced ? offlineSubmit.reasonId : undefined
                        }
                        className="text-xs text-muted-foreground"
                      >
                        {unchosen && UNCHOSEN_COPY[unchosen]}
                      </p>
                    );
                  case "sameBranch":
                    return (
                      <p className="text-xs text-warning">
                        Pick two different branches.
                      </p>
                    );
                  case "counting":
                    // Never "0 commits" before a count answered zero.
                    return (
                      <p className="text-xs text-muted-foreground">
                        {COUNTING_COPY}
                      </p>
                    );
                  case "countFailed":
                    // Status only: `nothingToMerge` holds Create and Generate.
                    return (
                      <p className="text-xs text-muted-foreground">
                        {COUNT_FAILED_COPY}
                      </p>
                    );
                  default:
                    return (
                      <p className="text-xs text-muted-foreground">
                        {ahead.length} commit{ahead.length === 1 ? "" : "s"} to
                        merge.
                      </p>
                    );
                }
              })()}
              {targetIsParent && (
                <p className="text-xs text-muted-foreground">
                  Labels and assignees can be added on{" "}
                  {upstreamSlug ?? remoteLabel} after opening.
                </p>
              )}
            </div>

            {existingPr && (
              // An open PR from this head against the chosen target already
              // exists — offer to view it instead of allowing a duplicate.
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full cursor-pointer"
                onClick={() => openExternalUrl(existingPr.url)}
                title={existingPr.title}
              >
                <ArrowSquareOutIcon data-icon="inline-start" />
                View {prNoun} {prRefForNoun(prNoun, existingPr.number)}
                {existingPr.isDraft ? " (draft)" : ""}
              </Button>
            )}

            {canPickReviewers && (
              <div
                className="space-y-1.5"
                role="group"
                aria-labelledby={reviewersGroupId}
              >
                <Label id={reviewersGroupId}>Reviewers</Label>
                <ReviewersPopover
                  repoPath={repoPath}
                  number={null}
                  enabled={open && canPickReviewers}
                  value={reviewers}
                  lens="origin"
                  onChange={setReviewers}
                />
              </div>
            )}

            {canPickLabels && (
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <LabelPicker
                    repoPath={repoPath}
                    lens={createLens}
                    enabled={open}
                    selected={selectedLabels}
                    onToggle={toggleLabel}
                    trigger={
                      <Button
                        variant="outline"
                        size="xs"
                        aria-label="Add labels"
                      />
                    }
                    triggerChildren={
                      <>
                        <TagIcon data-icon="inline-start" />
                        Labels
                      </>
                    }
                  />
                  {selectedChips.map((label) => (
                    <LabelChip key={label.name} label={label} />
                  ))}
                </div>
                {/* Mounted unconditionally: assistive tech announces a
                    role="status" only when the region was already in the DOM
                    before its text arrived. `empty:mt-0` keeps the silent
                    state from reserving space under the row. */}
                <p
                  role="status"
                  className="mt-1.5 text-xs text-muted-foreground empty:mt-0"
                >
                  {(() => {
                    switch (true) {
                      // The draft already looks finished while the post-stream
                      // label pick runs, so say what the wait is for.
                      case pickingLabels:
                        return "Choosing labels…";
                      default:
                        return [
                          unloadedPicks.length > 0
                            ? unloadedLabelsLine(unloadedPicks)
                            : "",
                          labelSplit.unlisted.length > 0
                            ? unlistedLabelsLine(labelSplit.unlisted)
                            : "",
                          shownDroppedLabels.length > 0
                            ? droppedLabelsHint(shownDroppedLabels)
                            : "",
                        ]
                          .filter((line) => line !== "")
                          .join(" ");
                    }
                  })()}
                </p>
              </div>
            )}

            {canPickAssignees && (
              <div
                className="space-y-1.5"
                role="group"
                aria-labelledby={assigneesGroupId}
              >
                <Label id={assigneesGroupId}>Assignees</Label>
                <AssigneesPopover
                  repoPath={repoPath}
                  enabled={open}
                  value={assignees}
                  lens="origin"
                  onChange={setAssignees}
                />
              </div>
            )}

            <form.AppField
              name="title"
              validators={{ onChange: ({ value }) => required(value) }}
            >
              {(field) => (
                <div ref={attachTitle}>
                  <field.TextField
                    id={titleId}
                    label="Title"
                    placeholder="Summarize the change"
                    readOnly={isSubmitting}
                  />
                </div>
              )}
            </form.AppField>
            <form.AppField name="body">
              {(field) => (
                <field.MarkdownField
                  label="Description"
                  placeholder="Describe what changed and why"
                  attachments={descAttachments}
                  hostedImages={descHostedImages}
                  rows={7}
                  readOnly={isSubmitting}
                  // The body is final once the stream ends: a label pick after
                  // it leaves the text alone, so its diagrams may draw.
                  streaming={streaming}
                  longForm
                  expand={expand.editor}
                  textareaClassName="ph-no-capture"
                  actions={
                    !aiEnabled ? undefined : generating ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={cancel}
                      >
                        <XIcon data-icon="inline-start" />
                        Cancel
                      </Button>
                    ) : (
                      <DisabledReasonButton
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={generateHeld}
                        reason={generateReason}
                        onClick={runGenerate}
                        // The chord is only offered while it would do something —
                        // a disabled Generate's shortcut is dead too.
                        title={
                          !generateHeld
                            ? `Generate the title and description with AI${generateHint}`
                            : "Generate the title and description with AI"
                        }
                      >
                        <SparkleIcon data-icon="inline-start" />
                        Generate
                      </DisabledReasonButton>
                    )
                  }
                />
              )}
            </form.AppField>

            {/* Linked issues: non-AI surface (shown under Hide-AI too), gated on a
                usable tracker. Chips stay interactive while generating — the stream
                union only adds/annotates. On a Bitbucket repo with a linked Jira
                project the mention-only variant renders in this SAME slot. */}
            {canLinkIssues ? (
              <LinkedIssuesField
                repoPath={repoPath}
                lens={createLens}
                chips={linkedIssues}
                onToggleKeyword={toggleIssueKeyword}
                onRemove={removeIssue}
                onPick={pickIssue}
                disabled={generating}
              />
            ) : canJiraMention ? (
              <LinkedIssuesField
                variant="jira"
                repoPath={repoPath}
                link={jiraLink.data ?? null}
                jiraChips={jiraChips}
                onRemove={removeJiraChip}
                onPick={pickJiraChip}
                disabled={generating}
              />
            ) : null}

            {/* Collapsed "Notes for reviewers": deposit-seeded author context,
                posted as the PR's first comment and fed to the AI review. AI-only. */}
            {aiEnabled && (
              <form.AppField name="notes">
                {(field) => (
                  <ReviewerNotesField
                    repoPath={openedIn}
                    head={head || null}
                    field={field}
                    ownedRef={notesOwnedRef}
                    hostedImages={descHostedImages}
                    readOnly={isSubmitting}
                  />
                )}
              </form.AppField>
            )}
          </div>

          <DialogFooter className="sm:items-center">
            {shownLaneHint && (
              // Why the submit is disabled. It lives here rather than in the
              // scrollable body so it can't scroll out of view, and the button
              // points `aria-describedby` at it.
              <p
                id={creatingHintId}
                className="basis-full text-xs text-warning"
              >
                {shownLaneHint}
              </p>
            )}
            <form.AppField name="draft">
              {(field) => (
                <field.CheckboxField
                  label="Create as draft"
                  className="mr-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                />
              )}
            </form.AppField>
            <Button
              type="button"
              variant="outline"
              onClick={guard.requestClose}
            >
              Cancel
            </Button>
            <form.AppForm>
              <form.Subscribe selector={(s) => s.values.draft}>
                {(draft) => (
                  <span
                    className={cn(
                      "inline-flex",
                      offlineSubmit.blockedReason && "cursor-not-allowed",
                    )}
                    title={offlineSubmit.wrapperTitle}
                  >
                    <form.SubmitButton
                      focusableWhenDisabled={!!offlineSubmit.blockedReason}
                      disabled={shownSubmitBlocked}
                      aria-describedby={offlineSubmit.describedBy}
                      title={SUBMIT_HINT}
                      className={ARIA_DISABLED_CLASS}
                    >
                      {draft ? "Create draft" : `Create ${prNoun}`}
                    </form.SubmitButton>
                    {offlineSubmit.blockedReason &&
                    !headKeptLocal &&
                    !unchosenAnnounced &&
                    !readFailedAnnounced ? (
                      <span id={offlineSubmit.reasonId} className="sr-only">
                        {offlineSubmit.blockedReason}
                      </span>
                    ) : null}
                  </span>
                )}
              </form.Subscribe>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The create dialogs that `forgePrCreate` opens, one per branch asked for.
 *  Mounted once in RepositoryView outside the tab panels, so they open over
 *  whichever tab asked. */
export function ForgePrCreateHost({ repoPath }: { repoPath: string }) {
  const asked = useUiStore((s) => s.forgePrCreate);
  const openForgePrCreate = useUiStore((s) => s.openForgePrCreate);
  const closeForgePrCreate = useUiStore((s) => s.closeForgePrCreate);
  const mounts = useCreateMounts(
    repoPath,
    asked,
    (seed: ForgePrSeed) => seed.head,
  );
  return mounts.map(({ key, isOpen, last, seed, replaced, mount }) => (
    <CreatePrDialog
      key={key}
      repoPath={repoPath}
      defaultHead={seed?.head}
      defaultBase={seed?.base}
      seed={seed}
      open={isOpen}
      onOpenChange={(open) => {
        const now = useUiStore.getState();
        if (open) openForgePrCreate(last);
        else if (isAskedNow(key, now.forgePrCreate?.head, now.repoPath))
          closeForgePrCreate();
      }}
      host="agent"
      replaced={replaced}
      mount={mount}
    />
  ));
}
