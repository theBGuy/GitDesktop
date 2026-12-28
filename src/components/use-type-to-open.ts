import type { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import {
  type KeyboardEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { flushSync } from "react-dom";
import { focusGuarded, ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";

type BaseUIKeyEvent<T> = KeyboardEvent<T> & {
  preventBaseUIHandler: () => void;
};

/** Whether a `key` value is typed text, not a key's name. Length alone can't
 *  tell: macOS gives a letter outside the Basic Multilingual Plane, or two
 *  letters made by one key, whole. Every key name is ASCII, so two ASCII
 *  characters made by one key read as a name. */
const isTypedText = (key: string) => key.length === 1 || /[^ -~]/.test(key);

/**
 * Typing for a single-choice combobox whose search box sits in its popup: a
 * character typed on the closed button opens the list and lands in the search
 * box. A list that closes while its search box has focus hands it straight to
 * the button; focus that Tab or a press moved elsewhere stays there. Spread
 * `root` on the Combobox, `trigger` on the ComboboxTrigger and `input` on the
 * ComboboxInput, and give none of them a prop of its own that the hook sets. A
 * caller that sets `open` itself passes its `actionsRef` here: it closes with
 * Base UI's `close`, which ends the old search as Escape does, and calls
 * `unmount` before it opens, which ends a fade as an opening here does.
 *
 * Base UI's own typeahead picks by position in the current list from labels
 * recorded when the button took focus, so a list that changed under focus
 * picks the wrong row. A key typed into the box of a closing list reopens it
 * with the arrows starting at the selected row, so the box never keeps focus
 * past the close.
 */
export function useTypeToOpen({
  open,
  onOpenChange,
  triggerRef,
  actionsRef,
  canOpen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The caller's own ref to the button, when it already holds one. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** The caller's own ref to Base UI's root actions, when it opens or closes the
   *  list itself. */
  actionsRef?: RefObject<ComboboxPrimitive.Root.Actions | null>;
  /** Asked at each opening by a key or a press: false leaves the list closed. */
  canOpen?: () => boolean;
}) {
  const ownTrigger = useRef<HTMLButtonElement | null>(null);
  const trigger = triggerRef ?? ownTrigger;
  const ownActions = useRef<ComboboxPrimitive.Root.Actions | null>(null);
  const actions = actionsRef ?? ownActions;
  const input = useRef<HTMLInputElement | null>(null);

  // Keyed on the state, so a close no key caused lands too.
  useLayoutEffect(() => {
    if (open || input.current === null) return;
    if (document.activeElement === input.current) focusGuarded(trigger.current);
  }, [open, trigger]);

  return {
    root: {
      open,
      actionsRef: actions,
      onOpenChange: (
        next: boolean,
        details: ComboboxPrimitive.Root.OpenChangeEventDetails,
      ) => {
        if (next && canOpen?.() === false) {
          details.cancel();
          return;
        }
        // Ends a fade still running: Base UI keeps the lit row's index until the
        // list unmounts, so a list reopened before that can light another row.
        // Flushed, or the row an arrow's opening lights stops following its item
        // when the list changes later.
        if (next && !open) flushSync(() => actions.current?.unmount());
        onOpenChange(next);
      },
    },
    trigger: {
      ref: trigger,
      onKeyDown: (e: BaseUIKeyEvent<HTMLButtonElement>) => {
        // A held Enter does nothing on the button either: the guard on a landing
        // ends at any fresh key.
        ignoreHeldEnter(e);
        if (open || !isTypedText(e.key) || e.key === " ") return;
        if (hasChordModifier(e)) return;
        // Ahead of the input-method test: Base UI's typeahead has none.
        e.preventBaseUIHandler();
        if (isImeKeydown(e)) return;
        if (canOpen?.() === false) return;
        // Not prevented: the browser types the character into whatever holds
        // focus after this keydown, so the box must be up and focused in it. A
        // fade isn't ended here: Base UI gives focus back to the button a task
        // after the unmount, and the letter is lost. Its search clears the
        // highlight.
        flushSync(() => onOpenChange(true));
        input.current?.focus({ preventScroll: true });
      },
    },
    input: {
      ref: input,
      onKeyDown: (e: BaseUIKeyEvent<HTMLInputElement>) => {
        if (!open || e.key !== "Enter") return;
        if (isImeKeydown(e)) {
          // It ends a composition; Base UI would pick the highlighted row.
          e.preventBaseUIHandler();
          return;
        }
        // A held Enter picks nothing: it can be the one that opened the list, and
        // Base UI picks the highlighted row on its repeats too.
        if (e.repeat) {
          e.preventBaseUIHandler();
          e.preventDefault();
          return;
        }
        if (e.shiftKey || hasChordModifier(e)) return;
        // With no row highlighted, Base UI closes on Enter and leaves its
        // default action, which would press the button focus just moved to.
        e.preventDefault();
      },
    },
  };
}
