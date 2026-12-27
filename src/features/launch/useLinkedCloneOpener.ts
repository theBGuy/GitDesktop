import { useQueryClient } from "@tanstack/react-query";
import {
  offerFinishedRepo,
  type RepoOpenPlace,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { announceApp } from "@/lib/app-announce";
import type { LinkRequest } from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { captureDeparture } from "@/lib/repo-tabs/store";
import { useAddRecentRepo } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { leaveTextField } from "./link-focus";
import { continueLink } from "./link-follow-up";
import { openLinkedPr, whileStanding } from "./link-landing";

/**
 * Opens the clone a link asked for and goes on to the link's pull request, branch or file.
 * What it returns stands in for `openRecorded` in `openFinishedRepo`. Once `ownDialog`
 * answers null the clone only opens, since that dialog made the promise of the rest. A
 * newer open, a navigation or a dialog that comes before the switch applies ends either
 * one in the finished clone's toast, whose **Open** passes no check and is a plain open.
 * `dialogClosed` waits for the clone's dialog, which closes only after this answered.
 */
export function useLinkedCloneOpener() {
  const queryClient = useQueryClient();
  const openRecorded = useOpenRecordedRepo();
  const { mutateAsync: addRecent } = useAddRecentRepo();
  return (
    link: LinkRequest,
    place: RepoOpenPlace,
    ownDialog: () => Element | null,
    dialogClosed: () => Promise<void>,
  ) =>
    async (info: RepoInfo, stillCurrent?: () => boolean): Promise<boolean> => {
      if (stillCurrent === undefined) return openRecorded(info);
      const { root, name } = info;
      // For every switch made here. Once closed, the dialog handed focus back, maybe to a
      // text field, and its close can be reported only some keys later. While it is on
      // screen focus belongs to it, and moves off once it closed.
      const leaveFieldBehind = () => {
        if (ownDialog() === null) leaveTextField();
        void dialogClosed().then(leaveTextField);
      };
      const mayApply = whileStanding(
        place,
        (epochAtRequest) =>
          useUiStore.getState().interactionEpoch === epochAtRequest &&
          !anyOpenModal({ except: ownDialog(), ignoreLeavePrompt: true }),
      );
      // Never `openFinishedRepo`: while the place stands, that would open the clone after
      // all. The clone was recorded ahead of the switch, as far as it could be.
      const offer = () => offerFinishedRepo(openRecorded, info, "Cloned");
      const stillValid = (epochAtRequest: number) => {
        if (mayApply(epochAtRequest)) return true;
        offer();
        return false;
      };
      if (link.pr === null) {
        // Read as the switch is requested: by the time it applies, the dialog can have
        // closed by itself.
        let isPromised = false;
        return openRecorded(
          info,
          () => {
            isPromised = ownDialog() !== null;
            return stillCurrent();
          },
          {
            stillValid,
            onApplied: () => {
              leaveFieldBehind();
              if (!isPromised) return;
              announceApp(`Opened ${name}.`);
              void continueLink({
                queryClient,
                link,
                repoPath: root,
                side: "origin",
                epoch: useUiStore.getState().interactionEpoch,
                place,
                dialogClosed,
              });
            },
          },
        );
      }
      const openPlain = () =>
        openRecorded(info, stillCurrent, {
          stillValid,
          onApplied: leaveFieldBehind,
        });
      if (ownDialog() === null || !stillCurrent()) return openPlain();
      const departure = captureDeparture(useUiStore.getState().repoPath);
      // Best effort: a settings failure must never keep the clone from opening.
      await addRecent({ path: root, name }).catch(() => undefined);
      if (!stillCurrent()) return false;
      if (ownDialog() === null) return openPlain();
      // One navigation: opened first and selected after, the view would show the
      // repository's remembered place in between.
      openLinkedPr({
        queryClient,
        repoPath: root,
        repoName: name,
        pr: link.pr,
        side: "origin",
        leaveField: leaveFieldBehind,
        departure,
        place,
        stillValid: mayApply,
        onDropped: offer,
      });
      return true;
    };
}
