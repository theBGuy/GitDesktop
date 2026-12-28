import type { QueryClient } from "@tanstack/react-query";
import type { RepoOpenPlace } from "@/features/repository/useOpenRepoByPath";
import {
  gitStatus,
  type LinkedPath,
  type LinkRequest,
  linkFile,
} from "@/lib/git/api";
import { repoStatusOptions } from "@/lib/git/queries";
import type { BranchHead, RemoteLens } from "@/lib/git/types";
import {
  type LocalRepoTarget,
  type RemoteIdentity,
  urlAuthority,
} from "@/lib/local-landing/match";
import { clonedOrigin } from "@/lib/local-landing/resolve";
import { toastErrorFrom } from "@/lib/origin-toast";
import { outsideTakesAnswered } from "@/lib/outside-order";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import {
  type NextNotice,
  showLinkBlock,
  showLinkFileMissing,
  showLinkFileRefused,
  showLinkFileThere,
  takeTurn,
} from "./link-notices";
import { checkedOut, linkBlock, useLinkQuestion } from "./link-question";

/** The repository a link names, as finding, proving and asking about it read one. */
export const repositoryOf = ({
  host,
  owner,
  name,
  url,
}: LinkRequest): LocalRepoTarget => ({
  provider: "github",
  host,
  authority: urlAuthority(url),
  repoOwner: owner,
  repoName: name,
  repoFullName: `${owner}/${name}`,
});

/**
 * Does what a link still asks for once its repository is on screen: its branch is asked
 * about, then its file is pointed to. Started from the landing's `onApplied`, so it
 * touches nothing before its first wait. A newer link or open, another repository and any
 * navigation since `epoch` end it without a word.
 */
export async function continueLink({
  queryClient,
  link,
  repoPath,
  side,
  epoch,
  place,
  dialogClosed,
  isNewest = () => true,
}: {
  queryClient: QueryClient;
  link: LinkRequest;
  repoPath: string;
  /** Which remote of `repoPath` the link's repository is. */
  side: RemoteLens;
  /** The store's `interactionEpoch` as the landing applied. */
  epoch: number;
  place: RepoOpenPlace;
  /** Waits until the dialog of the clone made for the link is gone; absent for a landing in
   *  a repository that was here. */
  dialogClosed?: () => Promise<void>;
  /** The landing's turn (`takeTurn`), which its notices ask; absent after a clone, whose
   *  end is the newest event there. */
  isNewest?: () => boolean;
}): Promise<void> {
  const { branch, filepath } = link;
  // The place is asked first: with a newer link on its way, a question asked now would
  // refuse that one.
  const isStanding = () =>
    place.stands() &&
    landedIn(repoPath).live &&
    useUiStore.getState().interactionEpoch === epoch;

  if (branch !== null) {
    let head: BranchHead | null = null;
    try {
      const status = await queryClient.fetchQuery({
        ...repoStatusOptions(repoPath),
        staleTime: 0,
      });
      head = status.branch;
    } catch (e) {
      if (isStanding()) toastErrorFrom(repoPath, e);
    }
    if (!isStanding()) return;
    if (head !== null && (head.detached || head.name !== branch)) {
      const repository = repositoryOf(link);
      let identity: RemoteIdentity = repository;
      if (dialogClosed) {
        // Still on screen, that dialog would refuse the question; fading out, it would
        // take the question's focus when it hands its own back.
        [identity] = await Promise.all([
          clonedOrigin(repository, repoPath),
          dialogClosed(),
        ]);
        if (!isStanding()) return;
      }
      // A newer request can still be on its way in, and the question would refuse it. A
      // click that waits for the same take claims its place ahead of this by the order of
      // microtasks alone, which "a click that came during the wait lands" holds.
      await outsideTakesAnswered();
      if (!isStanding()) return;
      const block = linkBlock({ ignoreLeavePrompt: true });
      const isAsked =
        block === null &&
        useLinkQuestion.getState().ask({
          repoPath,
          repository: repository.repoFullName,
          identity,
          branch,
          side,
          filepath,
          current: checkedOut(head),
        });
      if (!isAsked && isNewest()) showLinkBlock(block ?? "dialog");
      return;
    }
  }
  // Asked ahead of the lookup, which takes a turn of its own.
  if (filepath !== null && isNewest())
    await showLinkedFile(repoPath, filepath, isStanding);
}

/** Says what the path a link names is in the checkout at `repoPath`, with a button that
 *  shows it in its folder. Never opens it. Says nothing once `isWanted` fails or a
 *  newer notice or lookup came: they share one place, which a late answer would take. */
export async function showLinkedFile(
  repoPath: string,
  filepath: string,
  isWanted: () => boolean = () => landedIn(repoPath).live,
): Promise<void> {
  const isNewest = takeTurn();
  const maySpeak = () => isNewest() && isWanted();
  try {
    const found = await linkFile(repoPath, filepath, false);
    if (!maySpeak()) return;
    if (found === "file" || found === "folder") {
      showLinkFileThere(found, filepath, () =>
        revealLinkedFile(repoPath, filepath),
      );
      return;
    }
    const say = await noticeWithout(repoPath, filepath, found);
    if (maySpeak()) say();
  } catch (e) {
    if (maySpeak()) toastErrorFrom(repoPath, e);
  }
}

/** Resolves what says that a path can't be shown. It names the repository once the user
 *  has left it. */
async function noticeWithout(
  repoPath: string,
  filepath: string,
  found: Exclude<LinkedPath, "file" | "folder">,
): Promise<NextNotice> {
  if (found === "refused")
    return (turn) =>
      showLinkFileRefused(filepath, landedIn(repoPath).away, turn);
  const { branch } = await gitStatus(repoPath);
  return (turn) =>
    showLinkFileMissing(
      filepath,
      branch.detached,
      landedIn(repoPath).away,
      turn,
    );
}

/** Resolves the notice that answers the press, or null once the folder is shown or an
 *  error toast said why not. */
async function revealLinkedFile(
  repoPath: string,
  filepath: string,
): Promise<NextNotice | null> {
  try {
    const found = await linkFile(repoPath, filepath, true);
    return found === "file" || found === "folder"
      ? null
      : await noticeWithout(repoPath, filepath, found);
  } catch (e) {
    toastErrorFrom(repoPath, e);
    return null;
  }
}
