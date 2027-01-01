import type { StoreApi } from "zustand";
import { DIALOG_CLAIM_MS } from "@/lib/focus-lost";
import { normPath } from "@/lib/git/path";
import { useConfirm } from "@/lib/stores/confirm";
import { cancelsOnRepoChange } from "@/lib/stores/confirm-scope";
import { useUiStore } from "@/lib/stores/ui";
import { type AgentDialog, setDialogLead, useAgentDialogs } from "./dialogs";

/** What can stand in front of a question, from its opening until it has closed: its buttons
 *  work that long. `closesOf` counts the closes that completed. */
function inFront<S>(
  { getState, subscribe }: Pick<StoreApi<S>, "getState" | "subscribe">,
  shownIn: (state: S) => object | null,
  closesOf: (state: S) => number,
) {
  const closed = (before: number) =>
    new Promise<void>((resolve) => {
      const settle = () => {
        stop();
        clearTimeout(bound);
        // Its focus return runs right after it reports.
        setTimeout(resolve);
      };
      const bound = setTimeout(settle, DIALOG_CLAIM_MS);
      const stop = subscribe((state) => {
        if (closesOf(state) !== before) settle();
      });
      if (closesOf(getState()) !== before) settle();
    });

  let closing: { before: number; since: number } | null = null;
  subscribe((state, was) => {
    if (shownIn(state) || closesOf(state) !== closesOf(was)) closing = null;
    else if (shownIn(was))
      closing = { before: closesOf(state), since: performance.now() };
  });

  const ahead = (): Promise<void> | null => {
    const shown = shownIn(getState());
    if (shown)
      return new Promise((resolve) => {
        const stop = subscribe((state) => {
          if (shownIn(state) === shown) return;
          stop();
          resolve();
        });
      });
    // Without a dialog on the page nothing reports the close.
    return closing && performance.now() - closing.since < DIALOG_CLAIM_MS
      ? closed(closing.before)
      : null;
  };

  return { closed, ahead };
}

const prompt = inFront(
  useConfirm,
  ({ request }) => request,
  ({ closesCompleted }) => closesCompleted,
);
const dialog = inFront(
  useAgentDialogs,
  (state) => state.dialog,
  ({ closes }) => closes,
);

/** Resolves once the prompt has given focus back, so a landing after it holds. `before` is
 *  the `closesCompleted` of when it was asked. */
export const promptClosed = (before: number): Promise<void> =>
  prompt.closed(before);

/** For a question that comes a while after its press: a new one would take the place of an
 *  open prompt, and the key meant for that one, or land on the page's own dialog. Resolves
 *  after an answer or a close; then ask here again, and look again at what the question is
 *  about. Null = ask at once, in this same task. Never awaited by the press of a dialog of
 *  ours, which would wait for itself. */
export const promptAhead = (): Promise<void> | null =>
  prompt.ahead() ?? dialog.ahead();

/** Opens a dialog once nothing is in front of it. A press while one is open does nothing, and
 *  neither does one that no longer holds after the wait: `still` is asked then. Answers the
 *  opening, or null when none was made. */
export async function openAgentDialog(
  wanted: AgentDialog,
  /** See `setDialogLead`. */
  lead: string | null,
  still: () => boolean = () => true,
): Promise<AgentDialog | null> {
  const isOpen = () => useAgentDialogs.getState().dialog !== null;
  // Before the wait, or a second press would open its own behind the first.
  if (isOpen()) return null;
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) {
    await ahead;
    const { repoPath } = useUiStore.getState();
    if (isOpen() || cancelsOnRepoChange(wanted.repoPath, repoPath, normPath))
      return null;
    if (!still()) return null;
  }
  const opening = { ...wanted };
  setDialogLead(opening, lead);
  useAgentDialogs.setState({ dialog: opening, isSubmitting: false });
  return opening;
}
