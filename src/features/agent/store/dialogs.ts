// The one dialog the Agent page can have open: to keep a session, or to name, push or rename
// its branch. Its parts are in `dialogs/`; `openAgentDialog` (prompt-closed.ts) opens one.
import { toast } from "sonner";
import { create } from "zustand";
import type { ToldIgnored } from "@/features/agent/api";
import type { Beside, Ignored, SetAside } from "@/features/agent/words/copy";
import { normPath } from "@/lib/git/path";
import {
  cancelledConfirmNotice,
  cancelsOnRepoChange,
} from "@/lib/stores/confirm-scope";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import type { Counted, Looked } from "./actions";

/** What a Keep would delete, as the dialog shows it and as the look after the press is
 *  compared with. */
export interface KeepAsk {
  /** The other sessions on the task that it can discard. */
  others: Counted[];
  said: Looked[];
  /** A dialog showed this look. */
  wasAsked: boolean;
  /** The session's own ignored files. Undefined = nobody could look. */
  told: ToldIgnored | undefined;
  /** The same as they are shown. */
  ignored: Ignored;
  /** What goes along with the others. */
  aside: SetAside;
  beside: Beside;
  /** The files changed after the user was asked. */
  isNews: boolean;
  /** A hook left a file behind once the branch had its name and its commits, so only the
   *  files are asked about. */
  filesOnly: boolean;
}

/** `repoPath` is the ui store's own spelling of the repository it was opened in. */
export type AgentDialog =
  /** `shown` = the answer a Keep without a dialog already got. */
  | { kind: "keep"; id: string; repoPath: string; shown?: KeepAsk }
  | { kind: "name"; id: string; repoPath: string; then: "forge" | "local" }
  | { kind: "push"; id: string; repoPath: string }
  /** `branch` = its name at the opening: the list can show the new one while the rename runs. */
  | { kind: "rename"; id: string; repoPath: string; branch: string };

interface AgentDialogs {
  /** Each opening is an object of its own, so it also tells one opening from the next. Null
   *  from the start of a close: the host keeps the last one mounted until it has faded. */
  dialog: AgentDialog | null;
  /** A press in it runs. */
  isSubmitting: boolean;
  /** Counts the closes that have completed. */
  closes: number;
}

export const useAgentDialogs = create<AgentDialogs>()(() => ({
  dialog: null,
  isSubmitting: false,
  closes: 0,
}));

const { getState: get, setState: set } = useAgentDialogs;

/** What the notice of a cancelled dialog begins with, as its title says it. */
const leads = new WeakMap<AgentDialog, string>();

/** For a dialog whose title can change while it is open. Without a lead a repository switch
 *  closes it without a word. */
export function setDialogLead(opening: AgentDialog, lead: string | null) {
  if (lead === null) leads.delete(opening);
  else leads.set(opening, lead);
}

/** Starts the close of this opening; one that is over already closes nothing. */
export function closeAgentDialog(opening: AgentDialog) {
  if (get().dialog === opening) set({ dialog: null, isSubmitting: false });
}

/** A press outlives its dialog, and must not hold the next one. */
export function setDialogSubmitting(
  opening: AgentDialog,
  isSubmitting: boolean,
) {
  if (get().dialog === opening) set({ isSubmitting });
}

/** Whether a generated text may still land in this opening: what was sent stays as sent. */
export function takesText(opening: AgentDialog): boolean {
  const { dialog, isSubmitting } = get();
  return dialog === opening && !isSubmitting;
}

let reported: AgentDialog | null = null;

/** Host-only: the close of this opening has completed. Counts once. */
export function noteDialogClosed(opening: AgentDialog) {
  if (reported === opening || get().dialog === opening) return;
  reported = opening;
  set({ closes: get().closes + 1 });
}

// The ui store's own reset can't reach this one. It runs inside the view transition's apply,
// hence the deferred toast. A press that runs says its own outcome.
useUiStore.subscribe(({ repoPath }, was) => {
  if (repoPath === was.repoPath) return;
  const { dialog, isSubmitting } = get();
  if (!dialog || !cancelsOnRepoChange(dialog.repoPath, repoPath, normPath))
    return;
  const lead = leads.get(dialog);
  const { away, closed } = landedIn(dialog.repoPath);
  closeAgentDialog(dialog);
  if (isSubmitting || lead === undefined) return;
  const notice = cancelledConfirmNotice(lead, away, closed);
  queueMicrotask(() => toast.info(notice));
});
