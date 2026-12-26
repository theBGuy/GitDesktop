import type { QueryClient } from "@tanstack/react-query";
import type { RepoOpenPlace } from "@/features/repository/useOpenRepoByPath";
import { gitStatus, type LinkRequest, linkFile } from "@/lib/git/api";
import { repoStatusOptions } from "@/lib/git/queries";
import type { BranchHead, RemoteLens } from "@/lib/git/types";
import { toastErrorFrom } from "@/lib/origin-toast";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import {
  showLinkBlock,
  showLinkFileMissing,
  showLinkFileThere,
} from "./link-notices";
import { checkedOut, linkBlock, useLinkQuestion } from "./link-question";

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
}: {
  queryClient: QueryClient;
  link: LinkRequest;
  repoPath: string;
  /** Which remote of `repoPath` the link's repository is. */
  side: RemoteLens;
  /** The store's `interactionEpoch` as the landing applied. */
  epoch: number;
  place: RepoOpenPlace;
  /** Waits until the dialog the landing came from is gone; absent for one from outside. */
  dialogClosed?: () => Promise<void>;
}): Promise<void> {
  const { branch, filepath, owner, name } = link;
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
      if (dialogClosed) {
        // Still on screen, that dialog would refuse the question; fading out, it would
        // take the question's focus when it hands its own back.
        await dialogClosed();
        if (!isStanding()) return;
      }
      const block = linkBlock({ ignoreLeavePrompt: true });
      const isAsked =
        block === null &&
        useLinkQuestion.getState().ask({
          repoPath,
          repository: `${owner}/${name}`,
          branch,
          side,
          filepath,
          current: checkedOut(head),
        });
      if (!isAsked) showLinkBlock(block ?? "dialog");
      return;
    }
  }
  if (filepath !== null) await showLinkedFile(repoPath, filepath, isStanding);
}

/** Says whether the file a link names is in the checkout at `repoPath`, with a button that
 *  shows it in its folder. Never opens it. Says nothing once `isWanted` fails. */
export async function showLinkedFile(
  repoPath: string,
  filepath: string,
  isWanted: () => boolean = () => landedIn(repoPath).live,
): Promise<void> {
  try {
    const isThere = await linkFile(repoPath, filepath, false);
    if (!isWanted()) return;
    if (isThere) {
      showLinkFileThere(filepath, () => revealLinkedFile(repoPath, filepath));
      return;
    }
    const { branch } = await gitStatus(repoPath);
    if (isWanted()) showLinkFileMissing(filepath, branch.detached, "");
  } catch (e) {
    if (isWanted()) toastErrorFrom(repoPath, e);
  }
}

/** Its press can come after a switch to another repository, which the answers then name. */
async function revealLinkedFile(repoPath: string, filepath: string) {
  try {
    if (await linkFile(repoPath, filepath, true)) return;
    const { branch } = await gitStatus(repoPath);
    showLinkFileMissing(filepath, branch.detached, landedIn(repoPath).away);
  } catch (e) {
    toastErrorFrom(repoPath, e);
  }
}
