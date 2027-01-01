import { useQueryClient } from "@tanstack/react-query";
import { type ComponentType, useEffect } from "react";
import type { AgentDialog } from "@/features/agent/store/dialogs";
import { branchesOptions } from "@/lib/git/queries";
import { KeepDialog } from "./KeepDialog";
import { NameDialog } from "./NameDialog";
import { PushDialog } from "./PushDialog";
import { RenameDialog } from "./RenameDialog";

type Kind = AgentDialog["kind"];

/** What the host gives each dialog. It is mounted for one opening, so nothing in it is ever
 *  seeded again. */
export interface AgentDialogProps<K extends Kind = Kind> {
  dialog: Extract<AgentDialog, { kind: K }>;
  /** False from the start of its close, while it still fades. */
  open: boolean;
  /** Its close has completed: `onOpenChangeComplete(false)`. */
  onClosed: () => void;
}

const DIALOGS: { [K in Kind]: ComponentType<AgentDialogProps<K>> } = {
  keep: KeepDialog,
  name: NameDialog,
  push: PushDialog,
  rename: RenameDialog,
};

export function AgentDialogs(props: AgentDialogProps) {
  const { kind, repoPath } = props.dialog;
  const queryClient = useQueryClient();
  // What a dialog says of the branch is never from before it opened.
  useEffect(() => {
    void queryClient.invalidateQueries({
      queryKey: branchesOptions(repoPath).queryKey,
    });
  }, [queryClient, repoPath]);
  // `dialog.kind` picked it, which the mapped type can't say.
  const Dialog = DIALOGS[kind] as ComponentType<AgentDialogProps>;
  return <Dialog {...props} />;
}
