import { useAgentStore } from "@/features/agent/store";
import { bringForward } from "@/features/agent/store/front";
import { useSideChats } from "@/features/agent/store/side";
import { isNews } from "@/features/agent/words/goal";
import { useUiStore } from "@/lib/stores/ui";

/** Shows the session the user picked in the list. The pick counts as a move of the user's,
 *  so a landing asked for before it no longer replaces it. One with something new to read or
 *  to answer shows it, whatever panel stood in front. */
export function pickSession(id: string) {
  useUiStore.getState().noteUserInteraction();
  const { summaries, setActive } = useAgentStore.getState();
  const summary = summaries[id];
  // Before the pick, which can mark it as seen.
  if (summary && (isNews(summary) || summary.approvals + summary.questions > 0))
    bringForward(id);
  setActive(id);
}

/** The same for a row that a search found by a conversation beside it: that one comes on
 *  screen, and the focus stays in the list, whose arrow keys pick too. */
export function pickFound(id: string, besideId: string | undefined) {
  pickSession(besideId ?? id);
  if (besideId !== undefined) useSideChats.setState({ landing: null });
}
