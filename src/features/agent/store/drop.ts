// Files dropped on the window while the Agent screen shows: they go to the message box of
// the conversation they fall on, and elsewhere to the session's.
import { type RefObject, useEffect } from "react";
import { create } from "zustand";
import { PANE } from "@/features/agent/conversation/boxes";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { useUiStore } from "@/lib/stores/ui";
import { useLatestRef } from "@/lib/use-latest-ref";

/** Null = the box takes nothing for now. */
type Take = ((paths: string[]) => void) | null;

/** Whose box it is. */
type Half = "session" | "side";

/** A place on the page. */
export interface Place {
  x: number;
  y: number;
}

/** The half that files are held over; null = they aren't over the screen. */
const useDropStore = create<{ over: Half | null }>(() => ({ over: null }));

/** The message boxes on screen, the newest last. */
const boxes = new Set<{ take: RefObject<Take>; half: Half }>();

const halfAt = ({ x, y }: Place): Half =>
  document.elementFromPoint?.(x, y)?.closest(PANE) ? "side" : "session";

function isAgentScreenShown(): boolean {
  const { view, repoTab } = useUiStore.getState();
  return view === "repo" && repoTab === "agent" && !anyOpenModal();
}

/** Asked at the drop: null = the Agent screen isn't what the files fell on. The answer
 *  gives them to the box that was there then, wherever the user has gone since; false =
 *  it can't take any. */
export function claimFileDrop(
  at: Place,
): ((paths: string[]) => boolean) | null {
  if (!isAgentScreenShown()) return null;
  const half = halfAt(at);
  const box = [...boxes].findLast((one) => one.half === half);
  const take = box?.take.current ?? null;
  return (paths) => {
    take?.(paths);
    return take !== null;
  };
}

/** Files are held over the window, or no longer. */
export function setFilesOver(at: Place | null) {
  const over = at && isAgentScreenShown() ? halfAt(at) : null;
  if (useDropStore.getState().over !== over) useDropStore.setState({ over });
}

/** For the message box: takes what is dropped while it is on screen. Answers whether files
 *  are held over it. */
export function useFileDrop(take: Take, half: Half = "session"): boolean {
  const latest = useLatestRef(take);
  useEffect(() => {
    const box = { take: latest, half };
    boxes.add(box);
    return () => {
      boxes.delete(box);
    };
  }, [half]);
  const isOver = useDropStore(({ over }) => over === half);
  return isOver && take !== null;
}
