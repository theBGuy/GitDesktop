import type { QueryClient } from "@tanstack/react-query";
import { awaitQueryInput, type InputWait } from "@/lib/ai/generate-inputs";
import {
  branchAheadOptions,
  forgeFeatureReady,
  forgeStatusOptions,
  remotesOptions,
  repoLabelsOptions,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens } from "@/lib/git/types";
import { jiraLinkOptions } from "@/lib/jira/queries";
import type { JiraLink } from "@/lib/jira/store";
import { lensFromReads } from "@/lib/repo-lens/queries";
import {
  createPrParentBranchesOptions,
  parentDefaultBase,
  parentTargetBase,
} from "./create-pr-parent";
import type { LabelTargetSig } from "./pr-label-selection";
import type { PrRange, ResolvePrInputs } from "./useGeneratePrDescription";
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
 *  it once its reads answer. A gate that doesn't answer within the wait, or
 *  fails, reads closed, so the run pins "origin" as the dialog shows then. */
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
  return lensFromReads(await forge(), remotes, undefined).gate
    ? "upstream"
    : "origin";
}

/** The parent-side range a press on the fork's range moves to once the run's
 *  target resolved to the parent. Whole or undefined: an unanswered or failed
 *  read, or no parent base, keeps the whole pressed range. */
export async function resolveParentRange(
  queryClient: QueryClient,
  repoPath: string,
  pressed: { base: string; head: string },
  wait: InputWait,
): Promise<PrRange | undefined> {
  const parent = await awaitQueryInput(
    queryClient,
    createPrParentBranchesOptions(repoPath),
    wait,
  );
  if (!parent) return undefined;
  const base =
    parentTargetBase({
      base: pressed.base,
      parentNames: parent.names,
      parentBase: parentDefaultBase(parent),
      presetActive: false,
    }) ?? pressed.base;
  if (!base) return undefined;
  const baseDiffRef = `refs/remotes/upstream/${base}`;
  const ahead = await awaitQueryInput(
    queryClient,
    branchAheadOptions(repoPath, baseDiffRef, `refs/heads/${pressed.head}`),
    wait,
  );
  if (!ahead) return undefined;
  return {
    base,
    commitSubjects: ahead.map((c) => c.subject),
    baseDiffRef,
  };
}

/** What a Create dialog press pins for its run. */
export interface CreatePrPress {
  repoPath: string;
  /** The dialog's `target` state at the press. */
  target: RemoteLens;
  /** The lens the press render showed. */
  lens: RemoteLens;
  base: string;
  head: string;
  /** A preset base is selected: its ref already names the range. */
  rangeFixed: boolean;
}

/** One Create dialog run: its range and inputs, sharing one forge read, one
 *  lens decision and one range per run. */
export interface CreatePrRun {
  /** The target the run validates against: the press render's until the lens
   *  resolves, before the first chunk. */
  target: () => LabelTargetSig;
  /** A press on the fork whose run resolves to the parent moves the whole
   *  range to the parent's base; undefined keeps the pressed range. */
  range: (wait: InputWait) => Promise<PrRange | undefined>;
  inputs: ResolvePrInputs;
}

/** Composes a Create dialog run's inputs. Each read starts once what it needs
 *  has answered: labels right after the lens, forge inputs beside the range,
 *  Jira after the forge inputs, and only the issue candidates after the range,
 *  so a slow parent range never starves a read that doesn't need it. */
export function createPrRunInputs(
  queryClient: QueryClient,
  press: CreatePrPress,
  candidates: { issues: ResolveIssueCandidates; jira: ResolveJiraCandidates },
): CreatePrRun {
  const { repoPath } = press;
  let runTarget: LabelTargetSig = { repoPath, lens: press.lens };
  let forgeRead: Promise<ForgeStatus | undefined> | undefined;
  const forgeOnce = (wait: InputWait) => {
    forgeRead ??= awaitQueryInput(
      queryClient,
      forgeStatusOptions(repoPath),
      wait,
    );
    return forgeRead;
  };
  let lensRead: Promise<RemoteLens> | undefined;
  const lensOnce = (wait: InputWait) => {
    lensRead ??= resolvePrLens(queryClient, repoPath, press.target, wait, () =>
      forgeOnce(wait),
    ).then((lens) => {
      runTarget = { repoPath, lens };
      return lens;
    });
    return lensRead;
  };
  let rangeRead: Promise<PrRange | undefined> | undefined;
  const range = (wait: InputWait) => {
    rangeRead ??= lensOnce(wait).then((lens) =>
      lens === "upstream" && press.lens === "origin" && !press.rangeFixed
        ? resolveParentRange(
            queryClient,
            repoPath,
            { base: press.base, head: press.head },
            wait,
          )
        : undefined,
    );
    return rangeRead;
  };
  const inputs: ResolvePrInputs = async (wait) => {
    const forgeInputs = resolvePrForgeInputs(queryClient, repoPath, wait, {
      withJira: true,
      forge: () => forgeOnce(wait),
    });
    const rangeP = range(wait);
    await lensOnce(wait);
    const target = runTarget;
    const labelsP = awaitQueryInput(
      queryClient,
      repoLabelsOptions(target.repoPath, target.lens),
      wait,
    );
    const { forge, canLinkIssues, jiraLink } = await forgeInputs;
    const jiraP = candidates.jira(jiraLink, wait);
    const moved = await rangeP;
    const [issueCandidates, jiraCandidates, labels] = await Promise.all([
      candidates.issues(canLinkIssues, wait, {
        sig: target,
        commitSubjects: moved?.commitSubjects,
      }),
      jiraP,
      labelsP,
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
    };
  };
  return { target: () => runTarget, range, inputs };
}
