import type { QueryClient } from "@tanstack/react-query";
import type {
  RepoOpenPlace,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import type { ClonePrefill } from "@/features/welcome/CloneRepoDialog";
import { announceApp } from "@/lib/app-announce";
import type { LinkRequest } from "@/lib/git/api";
import type { RemoteLens } from "@/lib/git/types";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { resolveAtClick } from "@/lib/local-landing/click-proof";
import { withDeadline } from "@/lib/local-landing/deadline";
import {
  type LocalMatch,
  type LocalRepoTarget,
  openableMatches,
} from "@/lib/local-landing/match";
import { resolveLocalLanding } from "@/lib/local-landing/resolve";
import { outsideTakesAnswered } from "@/lib/outside-order";
import { applyRepoLens, upstreamLensGap } from "@/lib/repo-lens/queries";
import type { DepartureCell } from "@/lib/repo-tabs/store";
import { loadSettings, type RecentRepo } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";
import { leaveTextField } from "./link-focus";
import { continueLink, repositoryOf } from "./link-follow-up";
import {
  showLinkBlock,
  showLinkUpstreamUnread,
  takeTurn,
} from "./link-notices";
import { type LinkBlock, linkBlock } from "./link-question";

/** What finding the local clone may take. Longer than a click inside the app gets: the
 *  link can be what started the app, with git still cold, and running out offers a second
 *  clone of a repository the user has. */
const LOOKUP_BUDGET_MS = 5_000;

export interface LinkLandingDeps {
  queryClient: QueryClient;
  openRecorded: ReturnType<typeof useOpenRecordedRepo>;
  onClone: (prefill: ClonePrefill) => void;
  /** The link's place among the user's opens, already claimed. */
  place: RepoOpenPlace;
  /** The tab on screen when it was claimed. */
  departure: DepartureCell;
  /** That claim's own check. */
  stillCurrent: () => boolean;
  /** What on screen made that check fail; null when nothing on screen did. */
  refused: () => LinkBlock | null;
}

/** The checkouts to prove, in order: the one on screen first on its own side, because
 *  the resolver lands on the match itself when it can't list the worktrees. */
function candidatesOf(
  target: LocalRepoTarget,
  recents: readonly RecentRepo[],
  openPath: string | null,
): LocalMatch[] {
  const matches = openableMatches(target, recents);
  if (openPath === null) return matches;
  const rank = ({ recent, side }: LocalMatch) =>
    (side === "origin" ? 0 : 2) +
    (sameOpenCheckout(recent.path, openPath) ? 0 : 1);
  return matches.toSorted((a, b) => rank(a) - rank(b));
}

/** The store's own spelling of the checkout on screen, since the store tells a landing
 *  in the same repository by string equality; `path` for any other. */
function navPathOf(path: string): string {
  const openPath = useUiStore.getState().repoPath;
  return openPath !== null && sameOpenCheckout(path, openPath)
    ? openPath
    : path;
}

/** `stillValid`, and that no newer link or open claimed its place: that moves no epoch,
 *  which is all a navigator compares. The link's own later claim leaves it standing. */
export const whileStanding =
  (place: RepoOpenPlace, stillValid: (epochAtRequest: number) => boolean) =>
  (epochAtRequest: number) =>
    place.stands() && stillValid(epochAtRequest);

/** A link's check as its switch applies: something newer ends it without a word, and a
 *  dialog with the link's refusal, unless a newer notice came (`isNewest`). Settings' own
 *  question about unsaved edits doesn't count, since it holds this move. */
export const linkMayApply = (place: RepoOpenPlace, isNewest: () => boolean) =>
  whileStanding(place, (epochAtRequest) => {
    if (useUiStore.getState().interactionEpoch !== epochAtRequest) return false;
    const block = linkBlock({ ignoreLeavePrompt: true });
    if (block === null) return true;
    if (isNewest()) showLinkBlock(block);
    return false;
  });

/** Opens a link's pull request, reading nothing from its branch. The number is valid only
 *  in the repository `side` names, so that lens is applied with the selection: earlier,
 *  the view would read the old number under the new lens. */
export function openLinkedPr({
  queryClient,
  repoPath,
  repoName,
  pr,
  side,
  leaveField,
  place,
  stillValid,
  onDropped,
  departure,
}: {
  queryClient: QueryClient;
  repoPath: string;
  repoName: string;
  pr: number;
  side: RemoteLens;
  /** Runs as the switch applies, unless this pull request is the one already on screen:
   *  what is being typed there then still belongs to it. */
  leaveField: () => void;
  stillValid: (epochAtRequest: number) => boolean;
  /** Runs once when `stillValid` or something newer ends the landing. A move that
   *  Settings held and then dropped ends without it. */
  onDropped?: () => void;
  departure: DepartureCell;
  place: RepoOpenPlace;
}): void {
  let isOnScreen = false;
  const told = (stands: boolean) => {
    if (!stands) onDropped?.();
    return stands;
  };
  useUiStore.getState().openPr({
    // The warm-up ends an overtaken landing on this claim, without asking `stillValid`.
    place: {
      claim: () => {
        const claimed = place.claim();
        if (claimed !== null) return () => told(claimed());
        onDropped?.();
        return null;
      },
    },
    departure,
    stillValid: (epochAtRequest) => told(stillValid(epochAtRequest)),
    kind: "remote",
    repoPath,
    repoName,
    ref: String(pr),
    section: null,
    carryHistory: true,
    beforeSelect: () => {
      applyRepoLens(queryClient, repoPath, side, {
        clearSelections: true,
        persist: false,
      });
      // After the lens: a flip cleared the same number of the other repository.
      const now = useUiStore.getState();
      isOnScreen =
        now.repoPath === repoPath &&
        now.repoTab === "pulls" &&
        now.selectedPr?.kind === "remote" &&
        now.selectedPr.id === String(pr);
    },
    onApplied: () => {
      announceApp(`Opened pull request #${pr} in ${repoName}.`);
      if (!isOnScreen) leaveField();
    },
  });
}

/**
 * Shows what a link names: its repository, and its pull request, in a local clone, or the
 * Clone dialog filled in when none is proven. Any web page can send one, so it only ever
 * shows things: it starts no fetch, checks nothing out and clones nothing. A newer choice
 * ends it without a word, and an open dialog with the link's own refusal; both are asked
 * again after every wait. A notice that came since it began keeps its place: the link
 * still lands, but says nothing over it.
 */
export async function landLink(
  link: LinkRequest,
  {
    queryClient,
    openRecorded,
    onClone,
    place,
    departure,
    stillCurrent,
    refused,
  }: LinkLandingDeps,
): Promise<void> {
  // Ahead of the first wait: a refused link claims no place, so only this tells.
  const isNewest = takeTurn();
  const deadline = Date.now() + LOOKUP_BUDGET_MS;
  // Once ended it stays ended: the resolver stops at a dialog that may be closed again
  // by the time it answers, and that answer must not read as "not found".
  let ended = false;
  const superseded = () => {
    ended ||= !stillCurrent();
    return ended;
  };
  const sayRefusal = () => {
    const block = refused();
    if (block !== null && isNewest()) showLinkBlock(block);
  };
  const isOver = () => {
    if (!superseded()) return false;
    sayRefusal();
    return true;
  };

  const repository = repositoryOf(link);
  const { pr } = link;
  // Read here, not from a render: the app counts as ready even when its own read failed.
  const recents = await withDeadline<RecentRepo[]>(
    loadSettings().then((s) => s.recentRepos),
    deadline,
    [],
  );
  if (isOver()) return;
  const { repoPath: openPath, repoName: openName } = useUiStore.getState();
  const candidates = candidatesOf(repository, recents, openPath);
  const proof: { match: LocalMatch | null } = { match: null };
  const landing =
    pr === null
      ? // No number is read, so no lens has to hold: this also works signed out.
        await resolveLocalLanding(
          { ...repository, number: null, isPullRequest: false },
          candidates,
          { preferWorktree: false, openPath, superseded, deadline },
        )
      : await resolveAtClick(
          queryClient,
          { ...repository, number: pr, isPullRequest: true },
          candidates,
          {
            preferWorktree: true,
            openPath,
            superseded,
            recheck: false,
            navPath: navPathOf,
            budgetMs: deadline - Date.now(),
            onProven: (match) => {
              proof.match = match;
            },
          },
        );
  // Before the proof is read: a clone can be proven for a link that has ended since.
  if (isOver() || landing.kind === "superseded") return;
  if (
    landing.kind === "browser" &&
    pr !== null &&
    proof.match?.side === "upstream"
  ) {
    // The Clone dialog would offer a repository the user already reaches.
    if (isNewest()) showLinkUpstreamUnread(repository.repoFullName, pr);
    return;
  }
  // A newer request can still be on its way in, and a dialog would refuse it: the Clone
  // dialog, or Settings' question about unsaved edits, which any landing can bring up.
  await outsideTakesAnswered();
  if (isOver()) return;
  if (landing.kind === "browser") {
    onClone({ source: link.url, parentDir: null, link });
    return;
  }

  const here = openPath !== null && sameOpenCheckout(landing.path, openPath);
  const repoPath = here ? openPath : landing.path;
  const repoName = (here ? openName : null) ?? landing.name;
  // Runs once the switch applied, still inside the navigator's transition.
  const onApplied = () => {
    announceApp(`Opened ${repoName}.`);
    if (!here) leaveTextField();
    void continueLink({
      queryClient,
      link,
      repoPath,
      side: landing.side,
      epoch: useUiStore.getState().interactionEpoch,
      place,
      isNewest,
    });
  };
  // Never `stillCurrent`: the navigator claims the place again, which ends that check.
  const stillValid = linkMayApply(place, isNewest);
  if (pr !== null) {
    // Proven at the click, but Settings can hold the switch for long, and without that
    // lens the view reads the fork's own pull request of this number. Asked last, so an
    // overtaken link says nothing of it.
    const upstreamHolds = () => {
      if (upstreamLensGap(queryClient, repoPath) === null) return true;
      if (isNewest()) showLinkUpstreamUnread(repository.repoFullName, pr);
      return false;
    };
    // All its link asks for: its files aren't checked out.
    openLinkedPr({
      queryClient,
      repoPath,
      repoName,
      pr,
      side: landing.side,
      leaveField: leaveTextField,
      stillValid: (epochAtRequest) =>
        stillValid(epochAtRequest) &&
        (landing.side === "origin" || upstreamHolds()),
      departure,
      place,
    });
    return;
  }
  if (here) {
    useUiStore.getState().openRepoView({
      repoPath,
      repoName,
      stillValid,
      departure,
      place,
      onApplied,
    });
    return;
  }
  await openRecorded({ root: repoPath, name: repoName }, stillCurrent, {
    onApplied,
    stillValid,
    // Once more: one can come in while the open warms up.
    beforeSwitch: outsideTakesAnswered,
  });
  sayRefusal();
}
