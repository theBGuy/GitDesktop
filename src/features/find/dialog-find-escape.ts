import type { KeyboardEvent } from "react";
import { eventToBinding } from "@/lib/hotkeys/binding";
import { closeBeside } from "./find-store";

/**
 * Escape pressed in a dialog but outside its findable pane closes the find bar
 * first and leaves focus where it is. Called first in the DialogContent's
 * `onKeyDown`, which stops on true; the pane's `half` must be that
 * DialogContent. Base UI merges its own Escape handler onto the same element,
 * out of `stopPropagation`'s reach, so it is told by name to stand down. An
 * auto-repeated Escape is taken too and closes nothing, since it is left over
 * from the press that closed the bar or something above the dialog.
 */
export function closeDialogFindOnEscape(
  e: KeyboardEvent<HTMLElement> & { preventBaseUIHandler?: () => void },
): boolean {
  if (eventToBinding(e) !== "escape") return false;
  const closed =
    !e.repeat && e.target instanceof Element && closeBeside(e.target);
  if (!e.repeat && !closed) return false;
  e.preventDefault();
  e.stopPropagation();
  e.preventBaseUIHandler?.();
  return true;
}
