import { useEffect, useEffectEvent, useRef } from "react";

/** Runs `move` after a commit that changed `filter`. Passive, since a virtualizer writes
 *  its old offset into a new scroller in a layout effect. For a scroller held in state that
 *  comes a commit later, so such a scroller must outlive every filter change. */
export function useFilterScroll(filter: string, move: () => void): void {
  // A ref, not the effect's deps, decides: an <Activity> show replays the effect.
  const applied = useRef(filter);
  const run = useEffectEvent(move);
  useEffect(() => {
    if (applied.current === filter) return;
    applied.current = filter;
    run();
  }, [filter]);
}
