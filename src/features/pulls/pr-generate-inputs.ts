import type { QueryClient } from "@tanstack/react-query";
import { awaitQueryInput, type InputWait } from "@/lib/ai/generate-inputs";
import {
  branchAheadOptions,
  forgeFeatureReady,
  forgeStatusOptions,
  remoteBranchesOptions,
  remotesOptions,
  repoLabelsOptions,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens } from "@/lib/git/types";
import { jiraLinkOptions } from "@/lib/jira/queries";
import type { JiraLink } from "@/lib/jira/store";
import { lensFromReads } from "@/lib/repo-lens/queries";
import { reviewNoteOptions } from "@/lib/review-notes/queries";
import {
  type BaseProposal,
  type CreatePrIdentity,
  createPrIdentity,
  createPrParentBranchesOptions,
  isSameBranchRef,
  parentSideOf,
  presetBaseFor,
  sameCreatePrIdentity,
} from "./create-pr-parent";
import type { LabelTargetSig } from "./pr-label-selection";
import {
  type PrRange,
  type PrRangeAnswer,
  REFUSED_RANGE,
  type ResolvePrInputs,
} from "./useGeneratePrDescription";
import type {
  ResolveIssueCandidates,
  ResolveJiraCandidates,
} from "./useLinkedIssueChips";

/** The forge part every PR generation resolver shares, read under the run's wait. */
export interface PrForgeInputs {
  /** Undefined when forge status didn't answer within the wait. */
  forge: ForgeStatus | undefined;
  /** The render's `canLinkIssues`, over the awaited status. */
  canLinkIssues: boolean;
  /** The linked Jira project when the repo mentions Jira keys instead of
   *  linking issues; null otherwise or when the link didn't answer. */
  jiraLink: JiraLink | null;
}

/** Forge status, then (Bitbucket without a native tracker, `withJira`) the
 *  repo's Jira link. Never rejects. */
export async function resolvePrForgeInputs(
  queryClient: QueryClient,
  repoPath: string,
  wait: InputWait,
  opts: {
    withJira: boolean;
    /** The run's memoized forge read, when the run shares it with its lens. */
    forge?: () => Promise<ForgeStatus | undefined>;
  },
): Promise<PrForgeInputs> {
  const forge = await (opts.forge
    ? opts.forge()
    : awaitQueryInput(queryClient, forgeStatusOptions(repoPath), wait));
  const canLinkIssues = !!forge && forgeFeatureReady(forge, "issues");
  const jiraLink =
    opts.withJira && !canLinkIssues && forge?.provider === "bitbucket"
      ? ((await awaitQueryInput(
          queryClient,
          jiraLinkOptions(repoPath),
          wait,
        )) ?? null)
      : null;
  return { forge, canLinkIssues, jiraLink };
}

/** The Create dialog's run target, decided as the dialog's lens gate decides
 *  it once its reads answer: over the caches as they read after `forge` (the
 *  run's forge read) settles, so an answer that landed during the wait, such
 *  as a sign-in, counts. A gate that doesn't answer within the wait, or fails,
 *  reads closed, so the run pins "origin" as the dialog shows then. */
export async function resolvePrLens(
  queryClient: QueryClient,
  repoPath: string,
  pressTarget: RemoteLens,
  wait: InputWait,
  forge: () => Promise<ForgeStatus | undefined>,
): Promise<RemoteLens> {
  if (pressTarget !== "upstream") return "origin";
  const remotes = await awaitQueryInput(
    queryClient,
    remotesOptions(repoPath),
    wait,
  );
  // Without an upstream remote the gate is closed whatever forge status says.
  if (!remotes?.includes("upstream")) return "origin";
  await forge();
  return lensFromReads(
    queryClient.getQueryData<ForgeStatus>(
      forgeStatusOptions(repoPath).queryKey,
    ),
    queryClient.getQueryData<string[]>(remotesOptions(repoPath).queryKey),
    undefined,
  ).gate
    ? "upstream"
    : "origin";
}

/** The Create dialog's side of its content identity, which no cache holds. */
export interface CreatePrDialogState {
  /** The "Create in" choice. */
  target: RemoteLens;
  base: string;
  head: string;
  draft: number;
  forkNames: readonly string[];
  forkBase: () => string;
  /** The base the opener wants where the parent has it. */
  wantedOnParent: string | undefined;
  /** The dialog's own proposal that `base` is; null for the user's pick. */
  proposal: BaseProposal | null;
  /** The preset the dialog applied. */
  preset: { target: RemoteLens; base: string; baseRef?: string } | undefined;
}

const answered = (state: { status: string } | undefined) =>
  state !== undefined && state.status !== "pending";

/** The Create dialog's content identity over the caches as they read now: the
 *  gate and the parent's branches the dialog's reconcile settles on, whether
 *  or not its observers have rendered them yet. A run passes the lens it
 *  already decided (`decided`), so its identity never takes a second gate
 *  decision from a newer cache. */
export function cachedCreatePrIdentity(
  queryClient: QueryClient,
  repoPath: string,
  state: CreatePrDialogState,
  decided?: RemoteLens,
): ReturnType<typeof createPrIdentity> {
  const forge = queryClient.getQueryState<ForgeStatus>(
    forgeStatusOptions(repoPath).queryKey,
  );
  const remotes = queryClient.getQueryState<string[]>(
    remotesOptions(repoPath).queryKey,
  );
  const parent = queryClient.getQueryState(
    createPrParentBranchesOptions(repoPath).queryKey,
  );
  const lens: RemoteLens =
    decided ??
    (lensFromReads(forge?.data, remotes?.data, undefined).gate &&
    state.target === "upstream"
      ? "upstream"
      : "origin");
  return createPrIdentity({
    lens,
    base: state.base,
    head: state.head,
    draft: state.draft,
    parent: parentSideOf(parent?.data, !answered(parent), state.wantedOnParent),
    proposal: state.proposal,
    // Read only for a run, and the dialog holds the base while one goes on.
    isBaseHeld: true,
    forkNames: state.forkNames,
    forkBase: state.forkBase,
    presetBase: presetBaseFor(
      state.preset,
      state.target,
      lens,
      answered(forge) && answered(remotes),
    ),
  });
}

/** The range an identity describes, read as the dialog's count reads it: the
 *  identity's base ref, or on origin without a preset ref, origin's copy when
 *  the remote-branch read lists one, the local branch once it answered without
 *  one or failed. Undefined when the base is undecided, the remote-branch read
 *  didn't answer within the wait, or the commits read failed or didn't. */
export async function resolveIdentityRange(
  queryClient: QueryClient,
  repoPath: string,
  resolved: { identity: CreatePrIdentity; base: string },
  wait: InputWait,
): Promise<PrRange | undefined> {
  const { identity, base } = resolved;
  if (identity.baseRef === null) return undefined;
  let baseDiffRef = identity.baseRef;
  if (identity.lens === "origin" && baseDiffRef === `refs/heads/${base}`) {
    const options = remoteBranchesOptions(repoPath);
    const remote = await awaitQueryInput(queryClient, options, wait);
    if (remote === undefined) {
      if (queryClient.getQueryState(options.queryKey)?.status !== "error")
        return undefined;
    } else if (remote.some((b) => b.remote === "origin" && b.name === base))
      baseDiffRef = `refs/remotes/origin/${base}`;
  }
  const ahead = await awaitQueryInput(
    queryClient,
    branchAheadOptions(repoPath, baseDiffRef, `refs/heads/${identity.head}`),
    wait,
  );
  if (!ahead) return undefined;
  return {
    base,
    commitSubjects: ahead.map((c) => c.subject),
    baseDiffRef,
  };
}

/** Pins a run's reviewer notes at the press. A field the user owns (typed in,
 *  or cleared) gives its own value. Otherwise it shows a deposit or waits for
 *  one, so the run takes the pressed head's deposit: cached at any age, else
 *  read under the run's wait. */
export function pinReviewNotes(
  queryClient: QueryClient,
  repoPath: string,
  head: string,
  pressed: string,
  owned: boolean,
): (wait: InputWait) => Promise<string | undefined> {
  if (owned) {
    const typed = pressed.trim() || undefined;
    return async () => typed;
  }
  if (!head) return async () => undefined;
  const options = reviewNoteOptions(repoPath, head);
  const cached = queryClient.getQueryData(options.queryKey);
  if (cached !== undefined) {
    const body = cached?.body.trim() || undefined;
    return async () => body;
  }
  return async (wait) =>
    (await awaitQueryInput(queryClient, options, wait))?.body.trim() ||
    undefined;
}

/** What a local pull request draft describes: two local branches and the
 *  form draft. */
export interface LocalPrIdentity {
  baseRef: string;
  head: string;
  draft: number;
}

export function localPrIdentity(
  base: string,
  head: string,
  draft: number,
): LocalPrIdentity {
  return { baseRef: `refs/heads/${base}`, head, draft };
}

export function sameLocalPrIdentity(
  a: LocalPrIdentity,
  b: LocalPrIdentity,
): boolean {
  return a.baseRef === b.baseRef && a.head === b.head && a.draft === b.draft;
}

/** What a Create dialog press pins for its run. */
export interface CreatePrPress {
  repoPath: string;
  state: CreatePrDialogState;
  /** What the pressed range describes: the press render's lens and the shown
   *  base's identity ref, which the reconcile may not have settled yet. */
  identity: CreatePrIdentity;
  /** The "Notes for reviewers" field at the press. */
  notes: string;
  /** The user owns the notes field's value. */
  notesOwned: boolean;
}

/** One Create dialog run: its range and inputs over one forge read and one
 *  lens decision. The forge inputs (issue linking, the Jira link, whether the
 *  target takes labels) come from that forge read as it first answered, while
 *  the lens is decided over the caches once its reads settle. */
export interface CreatePrRun {
  /** The target the run's proposals are stamped with (labels, issue chips):
   *  the pressed lens until the range resolves, before the first chunk. */
  target: () => LabelTargetSig;
  /** What the run describes, which delivery and the label pick compare with
   *  the dialog's: the pressed identity, or the one the run resolved for its
   *  decided lens once it read that range. */
  identity: () => CreatePrIdentity;
  /** The lens whose range the run couldn't read in time, so it describes the
   *  pressed range instead; null otherwise. */
  fellBackFrom: () => RemoteLens | null;
  /** Undefined keeps the pressed range; `REFUSED_RANGE` ends the run. */
  range: (wait: InputWait) => Promise<PrRangeAnswer>;
  inputs: ResolvePrInputs;
}

/** Composes a Create dialog run's inputs. Each read starts once what it needs
 *  has answered: forge inputs, Jira and the notes at once, labels once the
 *  run's lens is decided (that lens's and, for a fallback, the pressed one's),
 *  the issue candidates after the range, which decides the run's target, so a
 *  slow read never starves one that doesn't need it. */
export function createPrRunInputs(
  queryClient: QueryClient,
  press: CreatePrPress,
  candidates: { issues: ResolveIssueCandidates; jira: ResolveJiraCandidates },
): CreatePrRun {
  const { repoPath, state } = press;
  const notes = pinReviewNotes(
    queryClient,
    repoPath,
    state.head,
    press.notes,
    press.notesOwned,
  );
  let identity = press.identity;
  let runTarget: LabelTargetSig = { repoPath, lens: press.identity.lens };
  let fellBackFrom: RemoteLens | null = null;
  let forgeRead: Promise<ForgeStatus | undefined> | undefined;
  const forgeOnce = (wait: InputWait) => {
    forgeRead ??= awaitQueryInput(
      queryClient,
      forgeStatusOptions(repoPath),
      wait,
    );
    return forgeRead;
  };
  // The run's one gate decision: its identity, range and labels all take it.
  let lensRead: Promise<RemoteLens> | undefined;
  const lensOnce = (wait: InputWait) => {
    lensRead ??= resolvePrLens(queryClient, repoPath, state.target, wait, () =>
      forgeOnce(wait),
    );
    return lensRead;
  };
  let rangeRead: Promise<PrRangeAnswer> | undefined;
  const range = (wait: InputWait) => {
    rangeRead ??= (async () => {
      // The reads the dialog's reconcile settles on: the gate's, then the
      // parent's branches once it opened.
      const lens = await lensOnce(wait);
      if (lens === "upstream")
        await awaitQueryInput(
          queryClient,
          createPrParentBranchesOptions(repoPath),
          wait,
        );
      const resolved = cachedCreatePrIdentity(
        queryClient,
        repoPath,
        state,
        lens,
      );
      if (sameCreatePrIdentity(resolved.identity, press.identity))
        return undefined;
      // The dialog refuses a same-branch range, so the run ends without a
      // draft, keeping its pressed identity, with no fallback notice.
      if (isSameBranchRef(resolved.identity.baseRef, resolved.identity.head))
        return REFUSED_RANGE;
      const moved = await resolveIdentityRange(
        queryClient,
        repoPath,
        resolved,
        wait,
      );
      if (moved) {
        identity = resolved.identity;
        runTarget = { repoPath, lens: resolved.identity.lens };
      } else fellBackFrom = resolved.identity.lens;
      return moved;
    })();
    return rangeRead;
  };
  const inputs: ResolvePrInputs = async (wait) => {
    const notesP = notes(wait);
    const forgeInputs = resolvePrForgeInputs(queryClient, repoPath, wait, {
      withJira: true,
      forge: () => forgeOnce(wait),
    });
    // Needs only the forge inputs, so it starts before the range settles.
    const jiraP = forgeInputs
      .then(({ jiraLink }) => candidates.jira(jiraLink, wait))
      .catch(() => undefined);
    // The run's target is the decided lens, or the pressed one after a
    // fallback, so both start before the range settles.
    const labelReads = lensOnce(wait).then((lens) => {
      const read = (l: RemoteLens) =>
        awaitQueryInput(queryClient, repoLabelsOptions(repoPath, l), wait);
      const reads = new Map([[lens, read(lens)]]);
      const pressed = press.identity.lens;
      if (pressed !== lens) reads.set(pressed, read(pressed));
      return reads;
    });
    const answer = await range(wait);
    const moved = answer === REFUSED_RANGE ? undefined : answer;
    const target = runTarget;
    const labelsP = labelReads.then((reads) => reads.get(target.lens));
    const { forge, canLinkIssues, jiraLink } = await forgeInputs;
    const [issueCandidates, jiraCandidates, labels, reviewNotes] =
      await Promise.all([
        candidates.issues(canLinkIssues, wait, {
          sig: target,
          commitSubjects: moved?.commitSubjects,
        }),
        jiraP,
        labelsP,
        notesP,
      ]);
    return {
      provider: forge?.provider ?? undefined,
      availableLabels:
        labels?.map((l) => ({ name: l.name, description: l.description })) ??
        [],
      issueCandidates,
      jiraCandidates: jiraLink ? jiraCandidates : undefined,
      // The pick answers for the run's target, so it is skipped on the parent
      // path.
      targetAcceptsLabels:
        target.lens !== "upstream" && forgeFeatureReady(forge, "mrLabels"),
      reviewNotes,
    };
  };
  return {
    target: () => runTarget,
    identity: () => identity,
    fellBackFrom: () => fellBackFrom,
    range,
    inputs,
  };
}
