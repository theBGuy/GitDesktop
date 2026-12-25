import type { KeyboardEvent } from "react";
import { useState } from "react";
import {
  eventToBinding,
  firesInEditable,
  formatBinding,
  hasModifier,
  isEditableTarget,
  isTypeaheadKey,
  isTypeaheadTarget,
  preventedByControl,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings, useOwnsChord } from "@/lib/hotkeys/hotkeys";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";

/** What a long-form editor needs to draw its expand toggle. */
export interface EditorExpand {
  expanded: boolean;
  toggle: () => void;
  /** " (Ctrl+Shift+E)" for the toggle's `title`; "" when the action is unbound. */
  hint: string;
}

/** The expanded dialog's max-width at `sm:` and up: the widest collapsed box
 *  any adopter has (`w-full` under `sm:max-w-2xl`, so min(100%, 42rem)) or 90vw
 *  capped at 1100px, whichever is wider; neither term passes the viewport. */
export const EXPANDED_MAX_WIDTH = "max(min(100%,42rem),min(90vw,1100px))";
/** Below `sm:` (a zoomed window), the same over the primitive's collapsed
 *  `max-w-[calc(100%-2rem)]`, keeping its side margin. */
export const EXPANDED_MAX_WIDTH_BASE = "max(calc(100%-2rem),min(90vw,1100px))";
// The class string spells both out literally, since Tailwind only sees literal
// class names; the sm: twin is needed because tw-merge keeps each breakpoint's
// max-width apart. The form child stretches so its scroll body gets the height.
export const EXPANDED_CONTENT_CLASS =
  "h-[90vh] max-h-[90vh] max-w-[max(calc(100%-2rem),min(90vw,1100px))] sm:max-w-[max(min(100%,42rem),min(90vw,1100px))] [&>form]:flex-1";
const EXPANDED_BODY_CLASS = "flex flex-col";
// Collapsed, the body's own children never shrink. A MarkdownField renders no
// box of its own there (its fit layout), so in a dialog with one its textarea or
// Preview is the one item that gives up height to keep the later fields in view.
const COLLAPSED_BODY_CLASS = "flex flex-col [&>*]:shrink-0";
// The primitive's duration-100 would transition every property (max-width and
// max-height included) a toggle changes; keyframe open and close effects stay.
const CONTENT_BASE_CLASS = "transition-none";

/**
 * The expand toggle of a dialog hosting one long-form description editor. The
 * dialog appends `contentClass` to its DialogContent and `bodyClass` (a flex
 * column in both states) to its scroll body, passes `editor` to the
 * description's MarkdownField (the merge dialog, whose box is plain text, draws
 * the toggle from it itself), and wraps its DialogContent keydown with
 * `composeKeyDown`. Expanded is per open: every open starts collapsed.
 *
 * The `toggle-editor-expand` chord answers the effective binding (null =
 * inert) while this action is the chord's first holder, never from a nested
 * modal, and declines where the global listener would (a text field, a
 * typeahead list) and on any key a control already prevented
 * ({@link preventedByControl}). A held chord's auto-repeat is swallowed
 * without toggling. An input-method keydown
 * never matches, since `eventToBinding` answers null. The dialog's own handler
 * runs first, and a key it prevents is never the chord's.
 *
 * `composeKeyDown`'s `skip` hands keys to a popup that owns them (the label
 * picker's `fromLabelPicker`): a key it accepts reaches neither the dialog's
 * handler nor the chord, and the event is left untouched, neither prevented
 * nor stopped.
 *
 * `available` false (the dialog shows no editor right now) reads as collapsed
 * everywhere and leaves the chord alone; the user's choice is kept for the
 * editor's return.
 */
export function useExpandableEditor(
  open: boolean,
  available = true,
): {
  expanded: boolean;
  editor: EditorExpand;
  contentClass: string;
  bodyClass: string;
  composeKeyDown: (
    handler?: (e: KeyboardEvent<HTMLDivElement>) => void,
    skip?: (e: KeyboardEvent<HTMLDivElement>) => boolean,
  ) => (e: KeyboardEvent<HTMLDivElement>) => void;
} {
  const [chosen, setChosen] = useState(false);
  const expanded = chosen && available;
  // Reset while rendering the open edge, so a reopen's first commit is already
  // collapsed (an effect would paint one expanded frame first). An <Activity>
  // hide and show leaves `open` alone, so it never resets a live draft's size.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setChosen(false);
  }
  const binding = useEffectiveBindings().get("toggle-editor-expand") ?? null;
  const ownsChord = useOwnsChord();
  const toggle = () => setChosen((was) => !was);
  const onChord = (e: KeyboardEvent<HTMLDivElement>): boolean => {
    if (!available || fromOtherModal(e.target, e.currentTarget)) return false;
    if (binding === null || eventToBinding(e) !== binding) return false;
    if (!ownsChord("toggle-editor-expand", binding)) return false;
    if (preventedByControl(e, binding)) return false;
    if (isEditableTarget(e.target) && !firesInEditable(binding)) return false;
    if (
      !hasModifier(binding) &&
      isTypeaheadKey(binding) &&
      isTypeaheadTarget(e.target)
    )
      return false;
    e.preventDefault();
    // A held chord's auto-repeat is swallowed, never toggled again.
    if (!e.repeat) toggle();
    return true;
  };
  return {
    expanded,
    editor: {
      expanded,
      toggle,
      hint: binding === null ? "" : ` (${formatBinding(binding)})`,
    },
    contentClass: expanded
      ? `${CONTENT_BASE_CLASS} ${EXPANDED_CONTENT_CLASS}`
      : CONTENT_BASE_CLASS,
    bodyClass: expanded ? EXPANDED_BODY_CLASS : COLLAPSED_BODY_CLASS,
    composeKeyDown: (handler, skip) => (e) => {
      // A skipped key (one from a popup that owns its keys) reaches neither the
      // dialog's handler nor the chord; the event itself is left untouched.
      if (skip?.(e)) return;
      // A key the dialog's own handler prevents is the dialog's, even a chord a
      // control below yields; one prevented below is judged by onChord.
      const prevented = e.defaultPrevented;
      handler?.(e);
      if (!prevented && e.defaultPrevented) return;
      onChord(e);
    },
  };
}
