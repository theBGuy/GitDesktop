import type { Dialog } from "@base-ui/react/dialog";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { focusIsLost } from "@/lib/focus-lost";
import {
  CONFIRM_POPUP_ATTR,
  type ConfirmRequest,
  useConfirm,
} from "@/lib/stores/confirm";
import { useLatestRef } from "@/lib/use-latest-ref";

type ConfirmStoreState = ReturnType<typeof useConfirm.getState>;

/** Which prompt a discarding close asks. `changes` and `summary` name what is
 *  lost in the caller's own words; a body that is empty after trimming shows the
 *  kind's own sentence instead, so no prompt renders an empty description. */
export type DiscardPrompt =
  | { kind: "draft" }
  | { kind: "changes"; body: string }
  | { kind: "summary"; body: string }
  | { kind: "comment" };

/** A create's `sendingBody` while its own send runs, which a close can't stop;
 *  a failure then leaves the next open fresh. */
export const CREATING_DISCARD_BODY =
  "It's already being created and will be created anyway. If that fails, this draft won't come back.";
/** An edit's `sendingBody`: one line for every edit surface, naming no failure
 *  outcome, since a status edit reopened mid-save seeds from the optimistic
 *  text and a keyed Edit draft can come back. */
export const SAVING_DISCARD_BODY =
  "Your changes are already being saved and will be saved anyway.";
/** A line comment's `sendingBody` while it is on its way, to the review or in public.
 *  It names no place, since which of the two can still be open. */
export const ADDING_DISCARD_BODY =
  "It's already being added and will still be added. If that fails, this comment won't come back.";
/** The summary prompt's body, shared with callers that extend that prompt. */
export const SUMMARY_DISCARD_BODY = "What you've written will be lost.";

/** Read at close time from live form state; never a render-time snapshot. */
export interface DiscardGuardOptions {
  open: boolean;
  /** The whole "would this close lose text" answer, keep-arms included: the
   *  guard adds no keep logic of its own. */
  isDirty: () => boolean;
  prompt: DiscardPrompt;
  /** Read at ask time: while the host's own send runs (which a discard can't stop),
   *  the body that says so, replacing the prompt's own; otherwise null. */
  sendingBody?: () => string | null;
  /** The host's own open handler; the guard calls it for opens, app-made closes, clean closes,
   *  and a confirmed discard (then with `(false)` and no details, right after `onDiscard`). */
  onOpenChange: (
    open: boolean,
    details?: Dialog.Root.ChangeEventDetails,
  ) => void;
  /** Runs once when the user confirms the prompt, in the same task as and before the closing
   *  `onOpenChange(false)`. Never for a clean close, an app-made close, Keep editing, or an
   *  answer whose open session moved on. */
  onDiscard?: () => void;
}

export interface DiscardGuard {
  /** Pass to <Dialog onOpenChange>. */
  onOpenChange: (
    open: boolean,
    details: Dialog.Root.ChangeEventDetails,
  ) => void;
  /** For a Cancel button, and for non-dialog surfaces (composers: pass `open: true`). */
  requestClose: () => void;
  /** Voids a question already asked, for a host whose surface moved on without
   *  closing: withdraws this guard's live prompt, and drops a confirmed discard
   *  that has not closed yet. The next `requestClose` asks afresh. */
  abandon: () => void;
}

const COPY = {
  draft: {
    title: "Discard this draft?",
    body: "What you've entered here will be lost.",
    confirmLabel: "Discard draft",
  },
  changes: {
    title: "Discard your changes?",
    body: "What you've changed here will be lost.",
    confirmLabel: "Discard changes",
  },
  summary: {
    title: "Discard this summary?",
    body: SUMMARY_DISCARD_BODY,
    confirmLabel: "Discard summary",
  },
  comment: {
    title: "Discard this comment?",
    body: "What you've written will be lost.",
    confirmLabel: "Discard comment",
  },
} as const satisfies Record<
  DiscardPrompt["kind"],
  { title: string; body: string; confirmLabel: string }
>;

// A controlled modal with no DialogTrigger closes only for these (Base UI
// 1.10.0); every other reason is app-made and passes straight through. Not
// `isUserDismissal`, which also counts focus-out.
const USER_REASONS: ReadonlySet<string> = new Set([
  "escape-key",
  "outside-press",
  "close-press",
]);

/** What the latest guard prompt hands focus back to, until that prompt has
 *  finished closing or another request took its place. */
let focusReturn: { el: HTMLElement } | null = null;

/** The element a guard's prompt holds focus for: from the ask until that prompt
 *  has finished closing, the one it hands focus back to. Null when no guard
 *  prompt is up, and once focus sits outside the prompt, which then hands
 *  nothing back. */
export function discardPromptReturnsTo(): HTMLElement | null {
  if (focusReturn === null) return null;
  const inPrompt = document.activeElement?.closest(`[${CONFIRM_POPUP_ATTR}]`);
  return inPrompt || focusIsLost() ? focusReturn.el : null;
}

// Subscribes for itself: the guard that asked can unmount before its prompt has
// closed. Dropping the entry then also lets the element go.
function trackFocusReturn(request: ConfirmRequest | null, el: HTMLElement) {
  const entry = { el };
  focusReturn = entry;
  let answeredAt: number | null = null;
  const stop = useConfirm.subscribe((s) => {
    if (s.request === request) return;
    // A prompt answered before its popup drew never completes a close.
    if (document.querySelector(`[${CONFIRM_POPUP_ATTR}]`) !== null) {
      answeredAt ??= s.closesCompleted;
      if (s.request === null && s.closesCompleted === answeredAt) return;
    }
    stop();
    if (focusReturn === entry) focusReturn = null;
  });
}

/**
 * Asks before a user close drops typed text: Escape, the corner X, a backdrop
 * press and the caller's Cancel (`requestClose`) open a "Discard …?" prompt
 * while `isDirty()` holds, and the surface stays open until it answers. App-made
 * closes (`open` turning false, or any other reason) never ask and withdraw a
 * live prompt; `requestClose` is a no-op while closed. A confirmed discard
 * closes once the prompt has finished closing plus a task, so a dialog takes
 * the prompt's focus return first and its own close then returns focus to its
 * opener (a composer unmounts on close).
 *
 * Every read after the prompt's answer comes from refs or the confirm store:
 * the open session (bumped on each edge of `open` and by `abandon`) decides
 * whether the answer still applies.
 */
export function useDiscardGuard(opts: DiscardGuardOptions): DiscardGuard {
  const latest = useLatestRef(opts);
  const session = useRef(0);
  const wasOpen = useRef(opts.open);
  const mounted = useRef(false);
  /** The request this guard asked, while it is unanswered. */
  const mine = useRef<ConfirmRequest | null>(null);
  /** `closesCompleted` when `mine` was answered. */
  const answeredAt = useRef(0);
  /** Answered, until its promise says how (a microtask later). */
  const deciding = useRef(false);
  /** A confirmed discard waiting for the prompt to finish closing. */
  const pending = useRef<{ at: number; session: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A Keep editing answer waiting for the prompt to finish closing, with the
   *  element that had focus when the guard asked. */
  const refocus = useRef<{
    at: number;
    session: number;
    el: HTMLElement;
  } | null>(null);
  const frame = useRef<number | null>(null);

  // Withdraws this guard's live prompt, never another caller's.
  const withdraw = () => {
    const { request, answer } = useConfirm.getState();
    if (mine.current !== null && request === mine.current) answer(false);
  };

  const closeLater = (asked: number) => {
    pending.current = null;
    timer.current = setTimeout(() => {
      timer.current = null;
      if (session.current !== asked) return;
      // The close runs even when the handler throws: the user's answer stands.
      try {
        latest.current.onDiscard?.();
      } finally {
        latest.current.onOpenChange(false);
      }
    }, 0);
  };

  // Moves a pending discard on once the prompt finished closing, or once
  // another request superseded it mid-exit (its completion then never fires).
  const settle = (s: ConfirmStoreState) => {
    const p = pending.current;
    if (p === null) return;
    if (s.closesCompleted !== p.at || s.request !== null) closeLater(p.session);
  };

  // Puts focus back where the user was typing once the prompt has closed: a
  // modal host's focus manager can take it to its first control after the
  // prompt's own return. Only over focus that is lost or still in the host's
  // dialog, never into a newer prompt or another dialog.
  const restoreFocus = (s: ConfirmStoreState) => {
    const r = refocus.current;
    if (r === null) return;
    if (s.request !== null) {
      refocus.current = null;
      return;
    }
    if (s.closesCompleted === r.at) return;
    refocus.current = null;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const { el } = r;
      if (!mounted.current || session.current !== r.session) return;
      if (useConfirm.getState().request !== null) return;
      if (!el.isConnected || el.matches(":disabled") || el.closest("[inert]"))
        return;
      const active = document.activeElement;
      if (active !== null && el.contains(active)) return;
      const surface = el.closest('[role="dialog"], [role="alertdialog"]');
      if (focusIsLost() || (surface !== null && surface.contains(active)))
        el.focus();
    });
  };

  const onConfirmChange = useEffectEvent(
    (s: ConfirmStoreState, prev: ConfirmStoreState) => {
      if (
        mine.current !== null &&
        prev.request === mine.current &&
        s.request !== mine.current
      ) {
        answeredAt.current = s.closesCompleted;
        deciding.current = true;
      }
      settle(s);
      restoreFocus(s);
    },
  );
  const onUnmount = useEffectEvent(() => {
    mounted.current = false;
    pending.current = null;
    refocus.current = null;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    withdraw();
  });
  const onOpenEdge = useEffectEvent((open: boolean) => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    session.current += 1;
    if (!open) withdraw();
  });

  // A subscription, not a selector: a selector would re-render every guarded
  // host on each prompt close.
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = useConfirm.subscribe((s, prev) =>
      onConfirmChange(s, prev),
    );
    return () => {
      unsubscribe();
      onUnmount();
    };
  }, []);

  // A layout effect, so a close made by other means withdraws the prompt in
  // the commit that closed the surface.
  useLayoutEffect(() => {
    onOpenEdge(opts.open);
  }, [opts.open]);

  const closing = () =>
    deciding.current || pending.current !== null || timer.current !== null;

  const ask = () => {
    const live = useConfirm.getState().request;
    if (mine.current !== null && live === mine.current) return;
    const { prompt, sendingBody } = latest.current;
    const copy = COPY[prompt.kind];
    const sending = sendingBody?.() ?? null;
    const own =
      "body" in prompt && prompt.body.trim() !== "" ? prompt.body : null;
    const asked = session.current;
    const focused = document.activeElement;
    // Asked while an earlier prompt still closes over focus, it hands back what
    // that one would have.
    const returnTo =
      discardPromptReturnsTo() ??
      (focused instanceof HTMLElement && focused !== document.body
        ? focused
        : null);
    const answer = useConfirm.getState().ask({
      title: copy.title,
      body: sending ?? own ?? copy.body,
      confirmLabel: copy.confirmLabel,
      confirmVariant: "destructive",
      cancelLabel: "Keep editing",
      // A switch closes the dialogs and unmounts the composers, which
      // withdraws this prompt; a repo-scoped cancel would add a stray notice.
      scope: "app",
    });
    const request = useConfirm.getState().request;
    mine.current = request;
    if (returnTo !== null) trackFocusReturn(request, returnTo);
    void answer.then((ok) => {
      if (mine.current === request) {
        mine.current = null;
        deciding.current = false;
      }
      if (!mounted.current || session.current !== asked) return;
      if (!ok) {
        if (returnTo === null) return;
        refocus.current = {
          at: answeredAt.current,
          session: asked,
          el: returnTo,
        };
        restoreFocus(useConfirm.getState());
        return;
      }
      pending.current = { at: answeredAt.current, session: asked };
      settle(useConfirm.getState());
    });
  };

  const onOpenChange = (
    open: boolean,
    details: Dialog.Root.ChangeEventDetails,
  ) => {
    const host = latest.current;
    if (open || !USER_REASONS.has(details.reason)) {
      host.onOpenChange(open, details);
      return;
    }
    if (!closing() && !host.isDirty()) {
      host.onOpenChange(false, details);
      return;
    }
    details.cancel();
    if (details.reason === "escape-key") {
      // Cancelling skips Base UI's own preventDefault; an app-wide listener
      // that skips prevented keys must leave this one alone.
      details.event.preventDefault();
      // A held key's repeat, or any prompt already up (this guard's or
      // another caller's), is vetoed without asking.
      if (details.event.repeat || useConfirm.getState().request !== null)
        return;
    }
    if (closing()) return;
    ask();
  };

  const requestClose = () => {
    if (!latest.current.open || closing()) return;
    if (!latest.current.isDirty()) {
      latest.current.onOpenChange(false);
      return;
    }
    ask();
  };

  const abandon = () => {
    session.current += 1;
    pending.current = null;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    withdraw();
    // The session check voids the late answer, so nothing waits for it.
    mine.current = null;
    deciding.current = false;
  };

  return { onOpenChange, requestClose, abandon };
}

/** Trimmed text-field comparison against the values the open seeded. Ref-backed: stable identity
 *  for the hook's lifetime, `mark` never re-renders, `changed` reads the ref. */
export function useTextBaseline<K extends string>(): {
  /** Call wherever the form takes a new draft (the seed), with the seeded text. */
  mark: (values: Record<K, string>) => void;
  /** True when any key's trimmed value differs from the marked one ("" when never marked). */
  changed: (values: Record<K, string>) => boolean;
} {
  const baseline = useRef<Partial<Record<K, string>>>({});
  const [api] = useState(() => ({
    mark: (values: Record<K, string>) => {
      baseline.current = { ...values };
    },
    changed: (values: Record<K, string>) =>
      (Object.keys(values) as K[]).some(
        (k) => values[k].trim() !== (baseline.current[k] ?? "").trim(),
      ),
  }));
  return api;
}
