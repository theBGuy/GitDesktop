import {
  type KeyboardEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { flushSync } from "react-dom";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";

type BaseUIKeyEvent<T> = KeyboardEvent<T> & {
  preventBaseUIHandler: () => void;
};

/**
 * Typing for a single-choice combobox whose search box sits in its popup: a
 * character typed on the closed button opens the list and lands in the search
 * box, and focus is back on the button as soon as the list closes. Spread
 * `trigger` on the ComboboxTrigger and `input` on the ComboboxInput, and give
 * neither a `ref` or `onKeyDown` of its own.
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
  canOpen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The caller's own ref to the button, when it already holds one. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Asked at the keypress: false leaves the list closed. */
  canOpen?: () => boolean;
}) {
  const ownTrigger = useRef<HTMLButtonElement | null>(null);
  const trigger = triggerRef ?? ownTrigger;
  const input = useRef<HTMLInputElement | null>(null);

  // Keyed on the state, so a close no key caused lands too. Guarded: the Enter
  // that picked a row may still be held, and its repeats would press the button.
  useLayoutEffect(() => {
    if (open || input.current === null) return;
    if (document.activeElement === input.current) focusGuarded(trigger.current);
  }, [open, trigger]);

  return {
    trigger: {
      ref: trigger,
      onKeyDown: (e: BaseUIKeyEvent<HTMLButtonElement>) => {
        if (open || e.key.length !== 1 || e.key === " ") return;
        if (isImeKeydown(e) || hasChordModifier(e)) return;
        e.preventBaseUIHandler();
        if (canOpen?.() === false) return;
        // Not prevented: the browser types the character into whatever holds
        // focus after this keydown, so the box must be up and focused in it.
        flushSync(() => onOpenChange(true));
        input.current?.focus({ preventScroll: true });
        // Base UI drops the old search text of a fading list only for a close it
        // made itself. After one the caller made, the character replaces it.
        input.current?.select();
      },
    },
    input: {
      ref: input,
      onKeyDown: (e: BaseUIKeyEvent<HTMLInputElement>) => {
        // With no row highlighted, Base UI closes on Enter and leaves its
        // default action, which would press the button focus just moved to.
        if (!open || e.key !== "Enter" || e.shiftKey) return;
        if (isImeKeydown(e) || hasChordModifier(e)) return;
        e.preventDefault();
      },
    },
  };
}
