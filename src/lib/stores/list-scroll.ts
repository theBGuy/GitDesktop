import { useLayoutEffect, useRef } from "react";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { type ListScrollKey, type UiState, useUiStore } from "@/lib/stores/ui";

// Restores each sidebar list's scrollTop once per tab, per repository visit, per stay in
// the repository view, and records it as the user scrolls. The marks are per TAB, never
// per element or hook instance: a host that remounts over the same scroller must not
// restore again, and a list that empties and refills in one visit starts where the DOM
// puts it.

export interface ListScrollOptions {
  /** The panel's repository; null makes the hook inert. */
  repoPath: string | null;
  /** null makes the hook inert (ConversationListPanel rendered without a tab, as its tests do). */
  tab: ListScrollKey | null;
  /** The scroller, read after every commit; null or a detached element counts as not mounted. */
  scroller: () => HTMLElement | null;
  /** A rows arm or a settled empty arm is drawn for this visit: false on skeleton, offline and error arms, and on a
   *  not-ready arm unless the caller counts it settled (a forge probe that answered). */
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
// What the last pass of a visit read back (`seen`), and while the browser clamped it
// short of the stored offset, that offset (`target`): the pass stays pending and
// re-applies on later commits and content resizes until reached or the user moves.
// A scroll within 1 px of `seen` is the write's echo or a sub-pixel adjustment and
// records nothing, so the store keeps the restored offset until a real move.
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

// Writes a pending target again and reads it back; false once nothing is pending.
function reapply(
  tab: ListScrollKey,
  el: HTMLElement,
  write: (top: number) => void,
): boolean {
  const r = restoreOf(tab, useUiStore.getState());
  if (r?.target == null || !el.isConnected) return false;
  write(r.target);
  r.seen = el.scrollTop;
  if (r.seen >= r.target - ECHO_PX) r.target = null;
  return r.target !== null;
}

/** Whether a gesture event is the user touching the list. */
function isListGesture(e: Event): boolean {
  if (e.target instanceof Element && e.target.closest('[role="tablist"]'))
    return false;
  if (e instanceof KeyboardEvent)
    return !hasChordModifier(e) && !NON_GESTURE_KEYS.has(e.key);
  // A non-numeric button counts as primary.
  if (e.type === "pointerdown" && (e as PointerEvent).button > 0) return false;
  return true;
}

// The listeners read only the element, the tab, the hook's last COMMITTED repoPath and
// the LIVE store: a hidden panel's render-time values would be stale, and a list still
// showing another repository's rows must not settle or record for the new one.
function listen(
  el: HTMLElement,
  tab: ListScrollKey,
  committed: { current: string | null },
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
    const top = el.scrollTop;
    const r = restoreOf(tab, at.live);
    if (r !== undefined) {
      if (Math.abs(top - r.seen) <= ECHO_PX) {
        r.seen = top;
        return;
      }
      restores.delete(tab);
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
    } else {
      marks.set(tab, { visit: at.live.repoVisit, repoPath: at.repoPath });
    }
    at.live.setListScroll(at.repoPath, tab, el.scrollTop);
  };
  // Gestures listen on the whole sidebar (minus its tab list), else on the ScrollArea
  // root, whose scrollbars are siblings of the viewport.
  const gestureTarget =
    el.closest("[data-repo-sidebar]") ??
    el.closest('[data-slot="scroll-area"]') ??
    el;
  el.addEventListener("scroll", onScroll, { passive: true });
  for (const type of GESTURES)
    gestureTarget.addEventListener(type, onGesture, { passive: true });
  return () => {
    el.removeEventListener("scroll", onScroll);
    for (const type of GESTURES)
      gestureTarget.removeEventListener(type, onGesture);
  };
}

/** Keeps one sidebar list's scroll position per repository tab. `returning()` is true
 *  only in the commit of a pass that wrote a stored offset, until the host's next commit
 *  or hide; a reveal effect that consults it lives in the same component, after this call.
 *  It is unreliable for a pass that lands in the host's MOUNT commit under StrictMode,
 *  whose dev double-invoke re-runs the effects after the pass settled the tab. */
export function useListScroll(options: ListScrollOptions): {
  returning: () => boolean;
} {
  const held = useRef<{
    el: HTMLElement;
    tab: ListScrollKey;
    stop: () => void;
  } | null>(null);
  const returning = useRef(false);
  const committed = useRef<string | null>(null);
  const write = useRef<(top: number) => void>(() => undefined);
  const observer = useRef<ResizeObserver | null>(null);

  const unobserve = () => {
    observer.current?.disconnect();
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
    if (held.current?.el !== el || held.current.tab !== tab) {
      held.current?.stop();
      unobserve();
      held.current = { el, tab, stop: listen(el, tab, committed) };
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
        live.setListScroll(repoPath, tab, el.scrollTop);
    }
    // The render is behind the store: nothing is written for a repository or a view
    // the store has left.
    if (live.view !== "repo" || live.repoPath !== repoPath) {
      unobserve();
      return;
    }
    if (isSettled(tab, live)) {
      if (reapply(tab, el, write.current)) watch(el, tab);
      else unobserve();
      return;
    }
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

  // While a restore is pending, a resize of the scroller's content re-applies it.
  function watch(el: HTMLElement, tab: ListScrollKey) {
    if (typeof ResizeObserver === "undefined") return;
    unobserve();
    const ro = new ResizeObserver(() => {
      if (committed.current !== useUiStore.getState().repoPath) return;
      if (!reapply(tab, el, write.current)) unobserve();
    });
    for (const child of Array.from(el.children)) ro.observe(child);
    observer.current = ro;
  }

  // Runs on hide and on unmount: the next show re-attaches.
  useLayoutEffect(
    () => () => {
      held.current?.stop();
      held.current = null;
      returning.current = false;
      observer.current?.disconnect();
      observer.current = null;
    },
    [],
  );

  return { returning: () => returning.current };
}

/** The vendored ScrollArea's viewport. */
export function scrollAreaViewport(root: Element | null): HTMLElement | null {
  return (
    root?.querySelector<HTMLElement>(
      ':scope > [data-slot="scroll-area-viewport"]',
    ) ?? null
  );
}

/** Test-only: forgets every tab's mark. */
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
