import {
  elementScroll,
  type VirtualizerOptions,
} from "@tanstack/react-virtual";
import { useLayoutEffect, useRef } from "react";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { type ListScrollKey, type UiState, useUiStore } from "@/lib/stores/ui";

// Restores each sidebar list's scrollTop once per tab, per repository visit, per stay in
// the repository view, and records it as the user scrolls. The marks are per TAB, never
// per element or hook instance: a host that remounts over the same scroller never
// restores a completed restore again, while a still-pending one is re-applied once on
// that attach. A list that empties and refills in one visit is not restored: a new
// scroller starts where the DOM puts it, and a retained scroller whose restore is still
// pending gets it re-applied when its content grows back.

export interface ListScrollOptions {
  /** The panel's repository; null makes the hook inert. */
  repoPath: string | null;
  /** null makes the hook inert (ConversationListPanel rendered without a tab, as its tests do). */
  tab: ListScrollKey | null;
  /** The scroller, read after every commit; null or a detached element counts as not mounted. */
  scroller: () => HTMLElement | null;
  /** A rows arm or a settled empty arm is drawn for this visit: false on skeleton and offline arms. A not-ready arm
   *  counts when the caller says the forge probe answered; an error arm counts when the list error is permanent or
   *  the arm is a Jira section's. */
  ready: boolean;
  /** An open from outside owns this visit's first position. */
  arrival?: boolean;
  /** Writes an offset; default `el.scrollTop = top`. A virtualized list passes its virtualizer's scrollToOffset. */
  scrollTo?: (top: number) => void;
}

type Live = Pick<UiState, "repoPath" | "repoVisit">;

const marks = new Map<ListScrollKey, { visit: number; repoPath: string }>();
// The element each tab's listeners last attached to, across hook instances and hides: an
// attach to another one in a settled visit records its offset, while a re-attach to the
// same one (an <Activity> show, a host remount) does not, since a shown element's offset
// may not be restored yet at layout-effect time. Cleared only with the marks.
const lastEl = new Map<ListScrollKey, HTMLElement>();
// What the latest write of a visit read back (`seen`), and while the browser clamped it
// short of the stored offset, that offset (`target`): the pass stays pending and
// re-applies on a resize of the scroller or its content and on an <Activity> show,
// never on an ordinary commit, until reached or the user moves.
// A scroll within 1 px of `seen` is the write's echo or a sub-pixel adjustment and
// records nothing, so the store keeps the restored offset until a real move. Only a
// write (or `expectEcho`) moves `seen`.
const restores = new Map<
  ListScrollKey,
  { visit: number; repoPath: string; seen: number; target: number | null }
>();

const ECHO_PX = 1;

// No `wheel`: touchpad inertia from the previous visit would settle the new one on the
// shared nodes.
const GESTURES = ["touchstart", "pointerdown", "keydown"] as const;
// Keys that move focus or only modify: none of them touches the list.
const NON_GESTURE_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "Tab",
]);

function isSettled(tab: ListScrollKey, live: Live): boolean {
  const mark = marks.get(tab);
  return (
    mark !== undefined &&
    mark.visit === live.repoVisit &&
    mark.repoPath === live.repoPath
  );
}

function restoreOf(tab: ListScrollKey, live: Live) {
  const r = restores.get(tab);
  return r !== undefined &&
    r.visit === live.repoVisit &&
    r.repoPath === live.repoPath
    ? r
    : undefined;
}

// The element's offset as the store may keep it: WebKit's rubber-band reports a scrollTop
// past either end, and a saved overshoot would land a later return past the content. A
// box with no measurable range (not laid out) keeps its reading. Never applied to a
// stored target, which may legitimately exceed content still arriving.
function sampled(el: HTMLElement): number {
  const top = Math.max(el.scrollTop, 0);
  const max = el.scrollHeight - el.clientHeight;
  return max > 0 ? Math.min(top, max) : top;
}

// Writes a pending target again and reads it back: null when nothing was pending (no
// write), else whether it still is.
function reapply(
  tab: ListScrollKey,
  el: HTMLElement,
  write: (top: number) => void,
): boolean | null {
  const r = restoreOf(tab, useUiStore.getState());
  if (r?.target == null || !el.isConnected) return null;
  write(r.target);
  r.seen = el.scrollTop;
  if (r.seen >= r.target - ECHO_PX) r.target = null;
  return r.target !== null;
}

/** Whether a gesture event is the user touching the list. */
function isListGesture(e: Event): boolean {
  if (
    e.target instanceof Element &&
    e.target.closest("[data-repo-sidebar-tabs]")
  )
    return false;
  if (e instanceof KeyboardEvent)
    return !hasChordModifier(e) && !NON_GESTURE_KEYS.has(e.key);
  // A non-numeric button counts as primary.
  if (e.type === "pointerdown" && (e as PointerEvent).button > 0) return false;
  return true;
}

// The listeners read only the element, the tab, the hook's last COMMITTED repoPath and
// the LIVE store: a hidden panel's render-time values would be stale, and a list still
// showing another repository's rows must not settle or record for the new one. `retire`
// runs when a listener ends a pending restore.
function listen(
  el: HTMLElement,
  tab: ListScrollKey,
  committed: { current: string | null },
  retire: () => void,
): () => void {
  const liveRepo = () => {
    const live = useUiStore.getState();
    if (live.view !== "repo" || live.repoPath === null) return null;
    if (committed.current !== live.repoPath) return null;
    return { live, repoPath: live.repoPath };
  };
  const onScroll = () => {
    const at = liveRepo();
    if (at === null || !isSettled(tab, at.live)) return;
    const top = sampled(el);
    const r = restoreOf(tab, at.live);
    if (r !== undefined) {
      // The band stays anchored on the write: a slow scroll of 1 px steps still records.
      if (Math.abs(top - r.seen) <= ECHO_PX) return;
      restores.delete(tab);
      retire();
    }
    at.live.setListScroll(at.repoPath, tab, top);
  };
  // A gesture before the pass hands the visit to the user: no restore follows. One while
  // a restore is pending ends it where the list is.
  const onGesture = (e: Event) => {
    if (!isListGesture(e)) return;
    const at = liveRepo();
    if (at === null) return;
    if (isSettled(tab, at.live)) {
      if (restoreOf(tab, at.live)?.target == null) return;
      restores.delete(tab);
      retire();
    } else {
      marks.set(tab, { visit: at.live.repoVisit, repoPath: at.repoPath });
    }
    at.live.setListScroll(at.repoPath, tab, sampled(el));
  };
  // Gestures listen on the whole sidebar (minus its tab list), else on the ScrollArea
  // root, whose scrollbars are siblings of the viewport.
  const gestureTarget =
    el.closest("[data-repo-sidebar]") ??
    el.closest('[data-slot="scroll-area"]') ??
    el;
  // In the capture phase this runs before every listener registered on the scroller
  // without capture, a virtualizer's included, so the user's move is recorded (and a
  // pending restore ended) before any of them can re-apply or move the list.
  el.addEventListener("scroll", onScroll, { capture: true, passive: true });
  for (const type of GESTURES)
    gestureTarget.addEventListener(type, onGesture, { passive: true });
  return () => {
    el.removeEventListener("scroll", onScroll, { capture: true });
    for (const type of GESTURES)
      gestureTarget.removeEventListener(type, onGesture);
  };
}

/** Keeps one sidebar list's scroll position per repository tab. `returning()` is true
 *  only in a commit that writes a stored offset (the pass, or a show's re-apply of a
 *  pending restore), until the host's next commit or hide; a reveal effect that
 *  consults it lives in the same component, after this call.
 *  It is unreliable for a pass that lands in the host's MOUNT commit under StrictMode,
 *  whose dev double-invoke re-runs the effects after the pass settled the tab.
 *  `expectEcho(top)` marks `top` as the echo of a write the caller makes itself (a
 *  virtualizer's scroll adjustment as it measures rows), clamped to the scroller's
 *  range as the browser clamps the write, so its scroll event records nothing while a
 *  restore of the live visit stands; otherwise it does nothing. */
export function useListScroll(options: ListScrollOptions): {
  returning: () => boolean;
  expectEcho: (top: number) => void;
} {
  const held = useRef<{
    el: HTMLElement;
    tab: ListScrollKey;
    stop: () => void;
  } | null>(null);
  const returning = useRef(false);
  const committed = useRef<string | null>(null);
  const write = useRef<(top: number) => void>(() => undefined);
  // Read only to re-render: a batched A -> B -> A leaves the host's props unchanged,
  // and the new visit still needs a commit to settle in.
  useUiStore((s) => s.repoVisit);
  const observer = useRef<{
    ro: ResizeObserver;
    el: HTMLElement;
    observed: Set<Element>;
  } | null>(null);

  const unobserve = () => {
    observer.current?.ro.disconnect();
    observer.current = null;
  };

  // No dependency array: runs after every commit of the host, and again on every
  // <Activity> show, which replays layout effects whatever their deps.
  useLayoutEffect(() => {
    returning.current = false;
    const { repoPath, tab, ready, arrival, scrollTo } = options;
    committed.current = repoPath;
    const found = options.scroller();
    const el = found?.isConnected ? found : null;
    if (el === null || tab === null || repoPath === null) {
      held.current?.stop();
      held.current = null;
      unobserve();
      return;
    }
    write.current =
      scrollTo ??
      ((top: number) => {
        el.scrollTop = top;
      });
    const live = useUiStore.getState();
    const attached = held.current?.el !== el || held.current.tab !== tab;
    if (attached) {
      held.current?.stop();
      unobserve();
      held.current = { el, tab, stop: listen(el, tab, committed, unobserve) };
      const fresh = lastEl.get(tab) !== el;
      lastEl.set(tab, el);
      // A new scroller is not restored: it starts where the DOM puts it.
      if (fresh) restores.delete(tab);
      if (
        fresh &&
        live.view === "repo" &&
        live.repoPath === repoPath &&
        isSettled(tab, live)
      )
        live.setListScroll(repoPath, tab, sampled(el));
    }
    // The render is behind the store: nothing is written for a repository or a view
    // the store has left.
    if (live.view !== "repo" || live.repoPath !== repoPath) {
      unobserve();
      return;
    }
    if (isSettled(tab, live)) {
      if (restoreOf(tab, live)?.target == null) {
        unobserve();
        return;
      }
      // A same-repository open owns the position from here: the pending restore ends
      // where the list is, with no write.
      if (arrival) {
        restores.delete(tab);
        unobserve();
        live.setListScroll(repoPath, tab, sampled(el));
        return;
      }
      // Only an attach (an <Activity> show, a host remount) re-applies here; an ordinary
      // commit leaves the list to the observer, so a reveal in it is never pulled back.
      if (attached) {
        const pending = reapply(tab, el, write.current);
        if (pending !== null) returning.current = true;
        if (!pending) {
          unobserve();
          return;
        }
      }
      watch(el, tab);
      return;
    }
    // A new visit: an observer a previous visit's pending restore left is not this one's.
    unobserve();
    const settle = (top: number, keep: boolean) => {
      write.current(top);
      const seen = el.scrollTop;
      marks.set(tab, { visit: live.repoVisit, repoPath });
      live.setListScroll(repoPath, tab, top);
      const short = keep && seen < top - ECHO_PX;
      restores.set(tab, {
        visit: live.repoVisit,
        repoPath,
        seen,
        target: short ? top : null,
      });
      if (short) watch(el, tab);
    };
    if (arrival) {
      settle(0, false);
      return;
    }
    if (!ready) return;
    const stored = live.listScroll[tab];
    settle(stored ?? 0, true);
    returning.current = stored !== undefined;
  });

  // While a restore is pending, a resize of the scroller or of any child re-applies it.
  // Each commit adds the children that appeared since; a newly observed element gets the
  // observer's initial notification, and an already observed one is left alone.
  function watch(el: HTMLElement, tab: ListScrollKey) {
    if (typeof ResizeObserver === "undefined") return;
    if (observer.current?.el !== el) {
      unobserve();
      const ro = new ResizeObserver(() => {
        if (committed.current !== useUiStore.getState().repoPath) return;
        if (reapply(tab, el, write.current) !== true) unobserve();
      });
      observer.current = { ro, el, observed: new Set() };
    }
    const { ro, observed } = observer.current;
    const current = new Set<Element>([el, ...Array.from(el.children)]);
    for (const node of observed) {
      if (current.has(node)) continue;
      observed.delete(node);
      ro.unobserve(node);
    }
    for (const node of current) {
      if (observed.has(node)) continue;
      observed.add(node);
      ro.observe(node);
    }
  }

  // Runs on hide and on unmount: the next show re-attaches.
  useLayoutEffect(
    () => () => {
      held.current?.stop();
      held.current = null;
      returning.current = false;
      observer.current?.ro.disconnect();
      observer.current = null;
    },
    [],
  );

  return {
    returning: () => returning.current,
    expectEcho: (top: number) => {
      const live = useUiStore.getState();
      const at = held.current;
      if (at === null || committed.current !== live.repoPath) return;
      const r = restoreOf(at.tab, live);
      if (r === undefined) return;
      const max = Math.max(0, at.el.scrollHeight - at.el.clientHeight);
      r.seen = Math.min(Math.max(top, 0), max);
    },
  };
}

/** A virtualizer's `scrollToFn` for a list that adopts the hook: a row measured above
 *  the offset moves it by the size difference, and that write is the restore's own echo,
 *  not the user's scroll. `hookRef` holds the hook's return, set after the hook call. */
export function echoingScrollToFn<
  TScroll extends Element,
  TItem extends Element,
>(hookRef: {
  readonly current: { expectEcho: (top: number) => void } | null;
}): VirtualizerOptions<TScroll, TItem>["scrollToFn"] {
  return (offset, options, instance) => {
    if (options.adjustments)
      hookRef.current?.expectEcho(offset + options.adjustments);
    elementScroll(offset, options, instance);
  };
}

/** The vendored ScrollArea's viewport. */
export function scrollAreaViewport(root: Element | null): HTMLElement | null {
  return (
    root?.querySelector<HTMLElement>(
      ':scope > [data-slot="scroll-area-viewport"]',
    ) ?? null
  );
}

/** Test-only: forgets every tab's mark, `lastEl` and `restores` entry. */
export function __resetListScrollForTests(): void {
  marks.clear();
  lastEl.clear();
  restores.clear();
}

// A mark never outlives a stay in the repository view: leaving it unmounts every list,
// and a return restores each once. Cleared in the leaving set, before any render.
const unsubscribe = useUiStore.subscribe((s, prev) => {
  if (prev.view !== "repo" || s.view === "repo") return;
  marks.clear();
  lastEl.clear();
  restores.clear();
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => unsubscribe());
