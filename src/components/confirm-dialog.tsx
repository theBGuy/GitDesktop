import type { ReactNode } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ACT_PENDING_REASON, pendingWriteReason } from "@/lib/offline-writes";

/**
 * A title/body confirmation dialog with a Cancel and a single confirm button —
 * the app's recurring "are you sure?" prompt. The parent owns the open state and
 * the action; this owns only the shared chrome, so the many near-identical
 * confirm dialogs (discard/stash/delete a branch, …) don't each re-spell it.
 *
 * For prompts with more than one action (e.g. "Stash and switch" / "Bring
 * changes") use a plain `<Dialog>` — this is deliberately the two-button case.
 */
export function ConfirmDialog({
  open,
  onCancel,
  title,
  body,
  confirmLabel,
  confirmVariant = "default",
  cancelLabel = "Cancel",
  pending = false,
  paused = false,
  heldReason,
  onConfirm,
  onOpenChangeComplete,
  popupAttr,
}: {
  open: boolean;
  onCancel: () => void;
  title: ReactNode;
  body: ReactNode;
  confirmLabel: ReactNode;
  confirmVariant?: "default" | "destructive";
  cancelLabel?: ReactNode;
  pending?: boolean;
  /** The pending write is parked offline — the `isPaused` of the same mutation
   *  that feeds `pending`, so its reason says it is waiting, not running. */
  paused?: boolean;
  /** Holds the confirm button with this reason (e.g. offline); a running
   *  `pending` write outranks it. */
  heldReason?: string;
  onConfirm: () => void;
  onOpenChangeComplete?: (open: boolean) => void;
  /** A data attribute to mark this dialog's popup with. */
  popupAttr?: `data-${string}`;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(o, details) => {
        if (o) return;
        // An auto-repeat of a key held since before the prompt opened (the
        // Escape that asked it) must not dismiss it; a fresh press still does.
        // Cancelling skips Base UI's own preventDefault, so it is done here.
        if (details.reason === "escape-key" && details.event.repeat) {
          details.cancel();
          details.event.preventDefault();
          return;
        }
        onCancel();
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent {...(popupAttr ? { [popupAttr]: "" } : undefined)}>
        <DialogHeader>
          <DialogTitle className="pr-8">{title}</DialogTitle>
          {/* A body can name a path with nowhere to break. */}
          <DialogDescription className="wrap-anywhere">
            {body}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={onCancel}
            // Chromium activates a focused button on every Enter keydown,
            // repeats included, so a key held since the press that asked
            // can't answer (here and on the confirm button).
            onKeyDown={ignoreHeldEnter}
          >
            {cancelLabel}
          </Button>
          <DisabledReasonButton
            onKeyDown={ignoreHeldEnter}
            variant={confirmVariant}
            disabled={pending || !!heldReason}
            reason={
              pending
                ? pendingWriteReason(paused, ACT_PENDING_REASON)
                : heldReason
            }
            onClick={onConfirm}
          >
            {confirmLabel}
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
