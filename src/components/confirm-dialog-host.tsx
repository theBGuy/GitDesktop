import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useOfflineHold } from "@/lib/offline-writes";
import type { ConfirmRequest } from "@/lib/stores/confirm";
import { useConfirm } from "@/lib/stores/confirm";

/**
 * The single app-root host for {@link useConfirm}. Renders the pending
 * confirmation request (if any) as a {@link ConfirmDialog}, so non-JSX callers
 * (shared hooks, imperative handlers) can `await useConfirm.getState().ask(...)`.
 * Mounted once in `App`; Cancel/Esc resolve the promise `false`, Confirm `true`.
 *
 * An `askChecked` request's checkbox is composed into the dialog's body here —
 * ConfirmDialog stays the plain two-button prompt every other caller wants.
 */
export function ConfirmDialogHost() {
  const request = useConfirm((s) => s.request);
  const requestHold = useConfirm((s) => s.requestHold);
  const answer = useConfirm((s) => s.answer);
  const noteCloseCompleted = useConfirm((s) => s.noteCloseCompleted);

  // One host serves every prompt, so the box must re-seed per request rather
  // than carry the previous answer's state over. Adjusted during render (not in
  // an effect) so the first paint of a new request already shows its initial.
  const [checked, setChecked] = useState(false);
  const [seeded, setSeeded] = useState<ConfirmRequest | null>(null);
  if (seeded !== request) {
    setSeeded(request);
    setChecked(request?.checkboxInitial ?? false);
  }

  const checkboxLabel = request?.checkboxLabel;
  // Read here rather than at ask() time, so a reconnect lifts the hold on a
  // prompt that is already open.
  const offlineHold = useOfflineHold();

  // Reserved for the request's whole life, so the reason→note→empty swaps never
  // move the buttons; the dialog's only live region. A span: the body renders
  // inside DialogDescription's <p>.
  const holdLine =
    requestHold === null ? null : (
      <span aria-live="polite" className="mt-2 block min-h-[1lh]">
        {requestHold.reason ?? requestHold.note}
      </span>
    );

  return (
    <ConfirmDialog
      open={request !== null}
      onCancel={() => answer(false, checked)}
      onConfirm={() => answer(true, checked)}
      title={request?.title ?? ""}
      body={
        checkboxLabel === undefined && holdLine === null ? (
          (request?.body ?? "")
        ) : (
          <>
            {request?.body}
            {holdLine}
            {checkboxLabel === undefined ? null : (
              <label className="mt-3 flex cursor-pointer items-center gap-2 text-foreground">
                <Checkbox
                  checked={checked}
                  onCheckedChange={(next) => setChecked(next === true)}
                />
                {checkboxLabel}
              </label>
            )}
          </>
        )
      }
      confirmLabel={request?.confirmLabel ?? ""}
      confirmVariant={request?.confirmVariant ?? "default"}
      cancelLabel={request?.cancelLabel}
      onOpenChangeComplete={(open) => {
        if (!open) noteCloseCompleted();
      }}
      // The offline hold outranks the request's: that write refuses, never parks.
      heldReason={
        (request?.holdOffline ? offlineHold : undefined) ?? requestHold?.reason
      }
    />
  );
}
