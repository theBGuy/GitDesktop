import type { ReactNode } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { normPath } from "@/lib/git/path";
import {
  type ConfirmScope,
  cancelledConfirmNotice,
  cancelsOnRepoChange,
  confirmStamp,
} from "./confirm-scope";
import { landedIn } from "./notifications";
import { useUiStore } from "./ui";

/** What every prompt asks. `checkboxLabel` opts into the extra tick-box slot. */
interface ConfirmOptions {
  title: ReactNode;
  body: ReactNode;
  confirmLabel: ReactNode;
  confirmVariant?: "default" | "destructive";
  /** The dismiss button's label; "Cancel" when omitted. */
  cancelLabel?: ReactNode;
  /** Holds the confirm button while offline, for a write that refuses rather
   *  than parks. A flag, not a reason: the host reads connectivity live, so the
   *  hold lifts on reconnect while the prompt sits open. */
  holdOffline?: boolean;
  /** Defaults to `"repo"`: the prompt cancels (answers `false`, with a notice)
   *  if the open repository changes or closes while it is up. `"app"` prompts
   *  act outside the open repository and survive a switch. */
  scope?: ConfirmScope;
  /** Opens the prompt with its confirm button held for this reason and reserves
   *  the request's hold line under the body; the asker updates or releases it
   *  through `setRequestHold`. The offline hold outranks it. */
  heldReason?: string;
}

/** Set on the shared prompt's own popup, which nothing else may carry: tells
 *  focus the prompt holds from focus in any other dialog. */
export const CONFIRM_POPUP_ATTR = "data-confirm-popup";

/** A live hold on ONE request's confirm button. `reason` holds the button and
 *  shows in the reserved line; `note` shows there once the button is free. `{}`
 *  keeps the line reserved, empty. */
export interface ConfirmHold {
  reason?: string;
  note?: ReactNode;
}

interface CheckedConfirmOptions extends ConfirmOptions {
  /** Renders an opt-in checkbox under the body; its state rides the answer. */
  checkboxLabel: ReactNode;
  checkboxInitial?: boolean;
}

/** A confirmed answer plus the checkbox state at the moment it was given
 *  (`false` for a prompt with no checkbox). */
export interface ConfirmAnswer {
  ok: boolean;
  checked: boolean;
}

/** A pending confirmation request awaiting the user's Cancel/Confirm. An
 *  `undefined` `checkboxLabel` is what tells the host to render no checkbox. */
export interface ConfirmRequest {
  title: ReactNode;
  body: ReactNode;
  confirmLabel: ReactNode;
  confirmVariant: "default" | "destructive";
  cancelLabel?: ReactNode;
  checkboxLabel: ReactNode | undefined;
  checkboxInitial?: boolean;
  holdOffline?: boolean;
  /** The repository a repo-scoped prompt was asked in; `null` = unscoped. */
  stamp: string | null;
  /** Settles the `ask`/`askChecked` promise: `ok` = confirmed, else cancelled. */
  resolve: (ok: boolean, checked: boolean) => void;
}

interface ConfirmState {
  request: ConfirmRequest | null;
  /** The current request's hold, kept beside it so the request's identity never
   *  changes while it is open. `null` = no hold line (asked without
   *  `heldReason`). */
  requestHold: ConfirmHold | null;
  /** Replaces the hold of `target`; a no-op unless `target` is still the open
   *  request, so a late update can't reach another prompt. */
  setRequestHold: (target: ConfirmRequest | null, hold: ConfirmHold) => void;
  /** Open the confirm dialog and resolve when the user answers. Called from
   *  non-JSX code (hooks, event handlers) that can't render a dialog itself. */
  ask: (opts: ConfirmOptions) => Promise<boolean>;
  /** {@link ask} with an opt-in checkbox (e.g. "also delete the cached data"),
   *  resolving the answer and the box's final state together. */
  askChecked: (opts: CheckedConfirmOptions) => Promise<ConfirmAnswer>;
  /** Answer the current request (host-only); a no-op if none is pending. */
  answer: (ok: boolean, checked?: boolean) => void;
  /** Bumped each time the prompt finishes closing (its popup unmounted). Base UI
   *  queues the prompt's focus return just after, so a caller that answers by
   *  closing the surface behind waits for this plus a task, and focus lands in
   *  that surface before its own close returns it. Read through `subscribe`,
   *  never a selector. */
  closesCompleted: number;
  /** Host-only: records that the prompt finished closing. */
  noteCloseCompleted: () => void;
}

/**
 * A promise-based confirmation prompt for code that has no JSX of its own (shared
 * hooks, imperative handlers). Call `useConfirm.getState().ask({...})` and await
 * the boolean; a single {@link ConfirmDialogHost} mounted at the app root renders
 * the actual dialog. Only one request is live at a time — asking again while one
 * is pending cancels (resolves `false`) the previous one, silently. A repo-scoped
 * prompt also cancels when its repository is switched away or closed, with a
 * notice (see the subscription below).
 */
export const useConfirm = create<ConfirmState>()((set, get) => {
  const open = (
    options: ConfirmOptions & Partial<CheckedConfirmOptions>,
  ): Promise<ConfirmAnswer> => {
    const { scope, heldReason, ...opts } = options;
    // A new ask supersedes any in-flight one — cancel the old so its awaiter
    // doesn't hang forever.
    get().request?.resolve(false, false);
    return new Promise<ConfirmAnswer>((resolve) => {
      set({
        request: {
          confirmVariant: "default",
          checkboxLabel: undefined,
          ...opts,
          stamp: confirmStamp(scope, useUiStore.getState().repoPath),
          resolve: (ok, checked) => {
            set({ request: null, requestHold: null });
            resolve({ ok, checked });
          },
        },
        requestHold: heldReason ? { reason: heldReason } : null,
      });
    });
  };

  return {
    request: null,
    requestHold: null,
    setRequestHold: (target, hold) => {
      if (target !== null && get().request === target)
        set({ requestHold: hold });
    },
    ask: (opts) => open(opts).then((a) => a.ok),
    askChecked: open,
    answer: (ok, checked = false) => get().request?.resolve(ok, checked),
    closesCompleted: 0,
    noteCloseCompleted: () =>
      set({ closesCompleted: get().closesCompleted + 1 }),
  };
});

// The host outlives a repo switch, so an open prompt would otherwise answer into
// whatever repository is open by then. A separate store, so CROSS_REPO_RESET can't
// reach it; the listener runs inside the view-transition apply, hence the deferred
// toast. Distinct from a supersede, which never toasts.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  const { request } = useConfirm.getState();
  const stamp = request?.stamp ?? null;
  if (!request || stamp === null) return;
  if (!cancelsOnRepoChange(stamp, s.repoPath, normPath)) return;
  const { away, closed } = landedIn(stamp);
  const notice = cancelledConfirmNotice(request.title, away, closed);
  request.resolve(false, false);
  queueMicrotask(() => toast.info(notice));
});
