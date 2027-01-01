import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { SCREEN } from "@/features/agent/conversation/boxes";
import { useAgentStore } from "@/features/agent/store";
import { closeAgentDialog } from "@/features/agent/store/dialogs";
import { findBranch } from "@/features/agent/store/use-branch-follow";
import { rereadCommits } from "@/features/agent/store/use-commits";
import { RENAME_NOTE } from "@/features/agent/words/branch";
import { RenameBranchHost } from "@/features/repository/RenameBranchHost";
import { focusIsLost } from "@/lib/focus-lost";
import { branchesOptions } from "@/lib/git/queries";
import type { AgentDialogProps } from "./AgentDialogs";

/** The app's rename dialog over a session's branch, by the name it had at the opening: the list
 *  shows the new one while the dialog still renames the branch on its remote. */
export function RenameDialog({ dialog, open }: AgentDialogProps<"rename">) {
  const { id, repoPath, branch } = dialog;
  const queryClient = useQueryClient();
  const isKept = useAgentStore((s) => s.summaries[id]?.kept ?? false);
  const hasGone = useAgentStore((s) => s.summaries[id] === undefined);
  const isOver = open && hasGone;
  useEffect(() => {
    if (isOver) closeAgentDialog(dialog);
  }, [isOver, dialog]);

  // A longer name can cut off the pencil that opened it, which then takes no focus back.
  const isClosing = !open;
  useEffect(() => {
    if (!isClosing) return;
    return () => {
      if (focusIsLost()) landFocus(document.querySelector(SCREEN));
    };
  }, [isClosing]);

  const onClose = async () => {
    closeAgentDialog(dialog);
    // The engine's answer changes nothing here: the session itself tells its branch.
    await findBranch(id).catch(() => undefined);
    void queryClient.invalidateQueries({
      queryKey: branchesOptions(repoPath).queryKey,
    });
    void rereadCommits(queryClient);
  };
  return (
    <RenameBranchHost
      repoPath={repoPath}
      branch={open ? branch : null}
      note={RENAME_NOTE[isKept ? "kept" : "open"]}
      onClose={() => void onClose()}
    />
  );
}
