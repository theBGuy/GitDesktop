// What the Agent page's dialogs share about the session they were opened for.
import type { Dialog } from "@base-ui/react/dialog";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import type { SessionSummary } from "@/features/agent/contract";
import { SCREEN, sessionBox } from "@/features/agent/conversation/boxes";
import { useAgentStore } from "@/features/agent/store";
import {
  type AgentDialog,
  closeAgentDialog,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { SESSION_GONE } from "@/features/agent/words/copy";
import { focusIsLost, isRendered } from "@/lib/focus-lost";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";

/** The session as the dialog shows it: as it is now, but as it was at the press while that
 *  runs and while the dialog fades, since the press itself names and keeps it. Closes the
 *  dialog when the session goes. Undefined = it was never there. */
export function useDialogSession(
  dialog: AgentDialog,
  open: boolean,
): SessionSummary | undefined {
  const now = useAgentStore(
    (s): SessionSummary | undefined => s.summaries[dialog.id],
  );
  const isSubmitting = useAgentDialogs((s) => s.isSubmitting);
  const isLive = open && !isSubmitting;
  const [last, setLast] = useState(now);
  if (isLive && now && now !== last) setLast(now);
  const hasGone = isLive && !now;
  useEffect(() => {
    if (!hasGone) return;
    toast.info(SESSION_GONE);
    closeAgentDialog(dialog);
  }, [hasGone, dialog]);
  return isLive && now ? now : last;
}

/** Why the last press of a dialog failed, for the line over its buttons. `isOver` = it has nothing
 *  left to do: it closes then, and what it still showed of a press is said without it. */
export function usePressFailure(dialog: AgentDialog, isOver: boolean) {
  const [text, setText] = useState("");
  // Not state: the close can come ahead of the render that shows the text.
  const unsaid = useRef<(() => void) | null>(null);
  const close = useEffectEvent(() => {
    closeAgentDialog(dialog);
    unsaid.current?.();
    unsaid.current = null;
  });
  useEffect(() => {
    if (isOver) close();
  }, [isOver]);
  return {
    text,
    /** `say` = how it is said where no dialog is left; without it, it goes with the dialog. */
    show: (why: string, say: (() => void) | null = null) => {
      unsaid.current = say;
      setText(why);
    },
    /** At the next press, and once the user changes what was refused. */
    clear: () => {
      unsaid.current = null;
      setText("");
    },
  };
}

/** The dialog's own answer to a user's close: none while its press runs. */
export function closeUnlessRunning(
  dialog: AgentDialog,
  details?: Dialog.Root.ChangeEventDetails,
) {
  if (useAgentDialogs.getState().isSubmitting) {
    details?.cancel();
    // Cancelling skips Base UI's own, and the app's Escape listener would take the key.
    if (details?.reason === "escape-key") details.event.preventDefault();
    return;
  }
  closeAgentDialog(dialog);
}

/** Enter in a one-line field. The browser submits by a click on the button, which a held one
 *  refuses without a word, so the dialog takes the key itself then. */
export const isEnterInField = (e: KeyboardEvent): boolean =>
  e.key === "Enter" &&
  !e.repeat &&
  !e.defaultPrevented &&
  !hasChordModifier(e) &&
  !isImeKeydown(e.nativeEvent) &&
  e.target instanceof HTMLInputElement &&
  e.target.type === "text";

/** The `finalFocus` of a dialog: what had the focus when it opened, or, once that has gone,
 *  the session's message box where it takes text, else the screen. `leaveOpener` = called by a
 *  press that takes the opener's button away, which can still stand when the dialog closes. */
export function useSessionReturn(popupRef: RefObject<HTMLElement | null>): {
  finalFocus: () => HTMLElement | boolean;
  leaveOpener: () => void;
} {
  const opener = useRef<Element | null>(null);
  const hasLeft = useRef(false);
  // The first run only: a hidden view that shows again runs it with the dialog open.
  useLayoutEffect(() => {
    opener.current ??= document.activeElement;
  }, []);
  const finalFocus = () => {
    const from = opener.current;
    if (
      !hasLeft.current &&
      from instanceof HTMLElement &&
      from !== document.body &&
      from.isConnected &&
      isRendered(from)
    )
      return from;
    // Focus can't leave the popup before it is gone.
    queueMicrotask(() => {
      if (popupRef.current !== null || !focusIsLost()) return;
      const screen = document.querySelector(SCREEN);
      const box = sessionBox(screen);
      // Nobody can go on in the one of a session that was just kept.
      if (box?.matches("[readonly]") || !landFocus(box)) landFocus(screen);
    });
    return false;
  };
  return {
    finalFocus,
    leaveOpener: () => {
      hasLeft.current = true;
    },
  };
}
