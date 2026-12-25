import type { KeyboardEvent } from "react";
import {
  eventToBinding,
  firesInEditable,
  hasModifier,
  isEditableTarget,
  isTypeaheadKey,
  isTypeaheadTarget,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings, useOwnsChord } from "@/lib/hotkeys/hotkeys";

let isSending = false;

/** Hands the key to the rail beside the diff: how its field shows (collapsed, narrow, a
 *  saved preference) is known to it alone, and `DetailRailRow` hears keys in its own row
 *  only. */
export function sendToRail(root: ParentNode | null, e: KeyboardEvent) {
  // One nobody took bubbles back up to here.
  if (isSending) return;
  isSending = true;
  try {
    root
      ?.querySelector("aside")
      ?.dispatchEvent(new globalThis.KeyboardEvent("keydown", e.nativeEvent));
  } finally {
    isSending = false;
  }
}

/** Answers "focus the filter" for the whole pane around a file list, under the guards
 *  `DetailRailRow` has for its row. Null leaves the key to the window listener. */
export function useFilterChord(
  run: ((e: KeyboardEvent<HTMLElement>) => void) | null,
) {
  const binding = useEffectiveBindings().get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();
  return (e: KeyboardEvent<HTMLElement>) => {
    if (run === null || binding === null || e.repeat || e.defaultPrevented)
      return;
    // React bubbles through portals: a menu or dialog opened from here isn't the pane.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    if (eventToBinding(e) !== binding) return;
    if (!ownsChord("focus-filter", binding)) return;
    if (isEditableTarget(e.target) && !firesInEditable(binding)) return;
    if (
      !hasModifier(binding) &&
      isTypeaheadKey(binding) &&
      isTypeaheadTarget(e.target)
    )
      return;
    e.preventDefault();
    run(e);
  };
}
