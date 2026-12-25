import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useOfflineHold } from "@/lib/offline-writes";
import type { ConfirmRequest } from "@/lib/stores/confirm";
import { CONFIRM_POPUP_ATTR, useConfirm } from "@/lib/stores/confirm";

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
  // The answered request, its last hold and its last offline hold stay shown
  // through the exit animation, so its copy, hold line and held confirm don't
  // flip while the dialog fades out.
  const [checked, setChecked] = useState(false);
  const [shown, setShown] = useState<ConfirmRequest | null>(null);
  if (request !== null && shown !== request) {
    setShown(request);
    setChecked(request.checkboxInitial ?? false);
  }
  const [shownHold, setShownHold] = useState(requestHold);
  if (request !== null && shownHold !== requestHold) setShownHold(requestHold);
  // Read here rather than at ask() time, so a reconnect lifts the hold on a
  // prompt that is already open, but not on one that is already closing.
  const liveOffline = useOfflineHold();
  const [shownOffline, setShownOffline] = useState(liveOffline);
  if (request !== null && shownOffline !== liveOffline)
    setShownOffline(liveOffline);
  const view = request ?? shown;
  const hold = request === null ? shownHold : requestHold;
  const offlineHold = request === null ? shownOffline : liveOffline;

  const checkboxLabel = view?.checkboxLabel;

  // Reserved for the request's whole life, so the reason→note→empty swaps never
  // move the buttons; the dialog's only live region. A span: the body renders
  // inside DialogDescription's <p>.
  const holdLine =
    hold === null ? null : (
      <span aria-live="polite" className="mt-2 block min-h-[1lh]">
        {hold.reason ?? hold.note}
      </span>
    );

  return (
    <ConfirmDialog
      open={request !== null}
      onCancel={() => answer(false, checked)}
      onConfirm={() => answer(true, checked)}
      title={view?.title ?? ""}
      body={
        checkboxLabel === undefined && holdLine === null ? (
          (view?.body ?? "")
        ) : (
          <>
            {view?.body}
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
      confirmLabel={view?.confirmLabel ?? ""}
      confirmVariant={view?.confirmVariant ?? "default"}
      cancelLabel={view?.cancelLabel}
      popupAttr={CONFIRM_POPUP_ATTR}
      onOpenChangeComplete={(open) => {
        if (!open) noteCloseCompleted();
      }}
      // The offline hold outranks the request's: that write refuses, never parks.
      heldReason={(view?.holdOffline ? offlineHold : undefined) ?? hold?.reason}
    />
  );
}
