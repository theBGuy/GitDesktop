// Which pane of a session stands in front where only one of them fits.
import { create } from "zustand";
import type { PanelTab } from "@/features/agent/panel/SidePanel";
import { useAgentStore } from "./index";
import { sideParentOf } from "./side";

/** By session; none = its conversation. Outside the screen, which leaves the page with every
 *  visit to the settings. */
export const useFront = create<Record<string, PanelTab | undefined>>()(
  () => ({}),
);

export const setFront = (sessionId: string, tab: PanelTab | undefined) =>
  useFront.setState({ [sessionId]: tab });

/** Whether the panel of a wide window covers the conversation, whatever session it shows. */
export const useMaximized = create<{ isMaximized: boolean }>()(() => ({
  isMaximized: false,
}));

export const setMaximized = (isMaximized: boolean) =>
  useMaximized.setState({ isMaximized });

/** Brings a session's conversation out from behind the panel. One that shows in the panel
 *  itself stays there. One just made has no row yet, and is none of those. */
export function bringForward(id: string) {
  const { summaries } = useAgentStore.getState();
  const summary = summaries[id];
  if (summary && sideParentOf(summary, summaries) !== null) return;
  setFront(id, undefined);
  setMaximized(false);
}
