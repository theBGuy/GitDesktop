import type { Ref } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { SubmitButton } from "@/components/form/submit-button";
import { DialogFooter } from "@/components/ui/dialog";
import { CANCEL } from "@/features/agent/words/branch";
import {
  ARIA_DISABLED_CLASS,
  heldButtonRender,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";

/** What a dialog of the Agent page ends with: why its last press failed, Cancel and the press.
 *  Stands inside the dialog's `<form.AppForm>`. */
export function DialogButtons({
  label,
  isDestructive = false,
  error,
  hold,
  onHeldPress,
  running,
  onCancel,
  submitRef,
  cancelRef,
}: {
  /** Of the press. */
  label: string;
  isDestructive?: boolean;
  /** "" = nothing failed. */
  error: string;
  /** Why the press has to wait; null = it doesn't. */
  hold: string | null;
  /** A press on it all the same, which shows the field that is missing something. */
  onHeldPress: () => void;
  /** What the press that runs does, which holds Cancel too; null = none runs. */
  running: string | null;
  onCancel: () => void;
  submitRef?: Ref<HTMLButtonElement>;
  cancelRef?: Ref<HTMLButtonElement>;
}) {
  const reason = running ?? hold;
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({ disabled: reason !== null, reason });
  return (
    <>
      {error && (
        <p
          role="alert"
          className="text-pretty wrap-break-word text-destructive"
        >
          {error}
        </p>
      )}
      <DialogFooter>
        <DisabledReasonButton
          ref={cancelRef}
          type="button"
          variant="outline"
          disabled={running !== null}
          reason={running}
          onClick={onCancel}
        >
          {CANCEL}
        </DisabledReasonButton>
        <span
          className={cn(
            "inline-flex shrink-0",
            blockedReason && "cursor-not-allowed",
          )}
          title={wrapperTitle}
          onClick={blockedReason ? onHeldPress : undefined}
        >
          <SubmitButton
            ref={submitRef}
            variant={isDestructive ? "destructive" : "default"}
            // Always: the form disables it a moment before the press says that it runs.
            focusableWhenDisabled
            disabled={reason !== null}
            aria-describedby={describedBy}
            className={ARIA_DISABLED_CLASS}
            render={heldButtonRender(blockedReason !== null)}
          >
            {label}
          </SubmitButton>
          {blockedReason && (
            <span id={reasonId} className="sr-only">
              {blockedReason}
            </span>
          )}
        </span>
      </DialogFooter>
    </>
  );
}
