import { CaretDownIcon, StopIcon } from "@phosphor-icons/react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { stop } from "@/features/agent/store/actions";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { ComposerView, SendAction } from "./state";

/** What the button and the keys do, with the reason it waits. */
export function SendButton({
  view,
  label,
  hold,
  secondHold = null,
  isEmpty,
  onSend,
}: {
  view: ComposerView;
  /** In place of the state's own. */
  label?: string;
  hold: string | null;
  /** The same for the other way to send. */
  secondHold?: string | null;
  isEmpty: boolean;
  onSend: (action: SendAction) => void;
}) {
  const { primary, second } = view;
  if (!primary) return null;
  // Nothing calls for an answer while the agent rests, so an empty box stays quiet.
  const quiet = isEmpty && primary.action === "send";
  return (
    <div className="flex">
      <DisabledReasonButton
        size="sm"
        variant={quiet ? "outline" : "default"}
        disabled={hold !== null}
        reason={hold}
        // A double click means one press, and after the first the button can say
        // something else.
        onClick={(e) => {
          if (e.detail < 2) onSend(primary.action);
        }}
      >
        {label ?? primary.label}
      </DisabledReasonButton>
      {second ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-sm"
                className="w-6 border-l-primary-foreground/25"
                aria-label="Other ways to send"
              />
            }
          >
            <CaretDownIcon className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            <DropdownMenuItem
              onClick={() => onSend(second.action)}
              disabled={secondHold !== null}
              className={MENU_HELD_ROW_CLASS}
            >
              {second.label}
              {secondHold === null ? null : ` (${secondHold})`}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

export function StopButton({
  sessionId,
  state,
  aside = false,
}: {
  sessionId: string;
  state: ComposerView["stop"];
  /** It is a side chat's: the shortcut stops the session beside it. */
  aside?: boolean;
}) {
  useHotkeyAction(
    "agent-stop-session",
    () => void stop(sessionId),
    state === "ready" && !aside,
  );
  if (state === "none") return null;
  return (
    <DisabledReasonButton
      size="sm"
      variant="outline"
      disabled={state === "held"}
      reason="The agent is stopping."
      onClick={() => void stop(sessionId)}
    >
      <StopIcon weight="fill" />
      Stop
    </DisabledReasonButton>
  );
}
