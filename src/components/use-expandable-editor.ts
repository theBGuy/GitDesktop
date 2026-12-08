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

// The dialog grows past its create width and 85vh cap while expanded; the
// sm: twin is needed because tw-merge keeps each breakpoint's max-width apart.
// The form child stretches so its scroll body gets the height the dialog gains.
const EXPANDED_CONTENT_CLASS =
  "h-[90vh] max-h-[90vh] max-w-[min(90vw,1100px)] sm:max-w-[min(90vw,1100px)] [&>form]:flex-1";
const EXPANDED_BODY_CLASS = "flex flex-col";
// The primitive's duration-100 would transition every property (max-width and
// max-height included) a toggle changes; keyframe open and close effects stay.
const CONTENT_BASE_CLASS = "transition-none";

/**
 * The expand toggle of a dialog hosting one long-form description editor. The
 * dialog appends `contentClass` to its DialogContent and `bodyClass` to its
 * scroll body, passes `editor` to the description's MarkdownField, and wraps its
 * DialogContent keydown with `composeKeyDown`. Expanded is per open: every open
 * starts collapsed.
 *
 * The `toggle-editor-expand` chord follows `useGenerateChord`'s guards: the
 * effective binding (null = inert), first-holder ownership, no auto-repeat, no
 * nested modal, and the global listener's text-field and typeahead declines.
 * An input-method keydown never matches, since `eventToBinding` answers null.
 */
export function useExpandableEditor(open: boolean): {
  expanded: boolean;
  editor: EditorExpand;
  contentClass: string;
  bodyClass: string | false;
  composeKeyDown: (
    handler?: (e: KeyboardEvent<HTMLDivElement>) => void,
  ) => (e: KeyboardEvent<HTMLDivElement>) => void;
} {
  const [expanded, setExpanded] = useState(false);
  // Reset while rendering the open edge, so a reopen's first commit is already
  // collapsed (an effect would paint one expanded frame first). An <Activity>
  // hide and show leaves `open` alone, so it never resets a live draft's size.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setExpanded(false);
  }
  const binding = useEffectiveBindings().get("toggle-editor-expand") ?? null;
  const ownsChord = useOwnsChord();
  const toggle = () => setExpanded((was) => !was);
  const onChord = (e: KeyboardEvent<HTMLDivElement>): boolean => {
    if (fromOtherModal(e.target, e.currentTarget)) return false;
    if (binding === null || eventToBinding(e) !== binding) return false;
    if (!ownsChord("toggle-editor-expand", binding)) return false;
    if (e.defaultPrevented && !hasModifier(binding)) return false;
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
    bodyClass: expanded && EXPANDED_BODY_CLASS,
    composeKeyDown: (handler) => (e) => {
      if (onChord(e)) return;
      handler?.(e);
    },
  };
}
