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

export interface ListFilterScroll {
  /** Every filter that narrows the rows: one comparable string, or parts. Each choice
   *  that can be unknown (a saved one still being read, text not asked for yet) is a part
   *  of its own, null while it is; the rest may share one. A part's first value is
   *  learned; only another one is a change. */
  key: string | readonly (string | null)[];
  /** False while rows of another filter are still on screen (placeholder data, a debounce). */
  drawn: boolean;
  /** Brings the highlighted row into view; false when no drawn row is highlighted, or
   *  while that row is about to move. After a change it is asked again on every commit
   *  until it answers true, the user acts on the sidebar, moves focus into the list or
   *  leaves the top, or `LATE_ROW_MS` have passed. */
  reveal: () => boolean;
}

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
  /** Omitted on a list with no filter. A change within a visit moves the list once its
   *  rows are drawn: to the highlighted row, else to the top. */
  filter?: ListFilterScroll;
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

// The filter each tab's rows were last committed under in a visit, and what a change of it
// still owes: the move itself, or (at the top, no highlighted row to show) that row,
// should it land before the user acts, moves focus into the list or leaves the top, and
// within `LATE_ROW_MS` of `movedAt`. Module state, since the hook's host can unmount
// while nothing matches.
type FilterMark = {
  visit: number;
  repoPath: string;
  /** Each part's last known value; null until its first. */
  known: (string | null)[];
  /** A part known before isn't now: the user set it and its rows are still to come, so
   *  no offset is worth a return. */
  held: boolean;
  owes: "move" | "row" | null;
  /** `performance.now()` of the move; read only while `owes` is "row". */
  movedAt: number;
};
const filters = new Map<ListScrollKey, FilterMark>();

const ECHO_PX = 1;
// Until then the user still waits for the list, so a row that lands is followed. Later
// they are reading it, and a refresh that makes the highlighted row match moves nothing.
const LATE_ROW_MS = 10_000;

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

function filterOf(tab: ListScrollKey, live: Live): FilterMark | undefined {
  const f = filters.get(tab);
  return f !== undefined &&
    f.visit === live.repoVisit &&
    f.repoPath === live.repoPath
    ? f
    : undefined;
}

// Every offset is stored through here, but for those `recordFilter` and
// `noteFilterChange` store. While a filter's move is owed, or a part of it held, the rows
// on screen are another filter's, and where they stand means nothing for the ones to come.
function record(
  tab: ListScrollKey,
  repoPath: string,
  live: UiState,
  top: number,
): void {
  const f = filterOf(tab, live);
  if (f?.owes === "move") return;
  // Off the top, the user has moved: the late row is no longer theirs to follow. Read
  // here too, since they can be back at the top by the next commit.
  if (f?.owes === "row" && top > ECHO_PX) f.owes = null;
  if (f?.held) return;
  live.setListScroll(repoPath, tab, top);
}

// A visit's first key is a baseline, since each repository keeps its own filter; a render
// behind the store records nothing. A change, or a part held, stores the top at once:
// leaving before the move is made drops the mark, and a return restores what is stored. A
// part back at its last value moved nothing, so the list's own offset is stored again.
function recordFilter(
  tab: ListScrollKey | null,
  repoPath: string | null,
  key: ListFilterScroll["key"],
): void {
  const live = useUiStore.getState();
  if (tab === null || repoPath === null) return;
  if (live.view !== "repo" || live.repoPath !== repoPath) return;
  const parts = typeof key === "string" ? [key] : key;
  const f = filterOf(tab, live);
  if (f === undefined) {
    filters.set(tab, {
      visit: live.repoVisit,
      repoPath,
      known: [...parts],
      held: false,
      owes: null,
      movedAt: 0,
    });
    return;
  }
  const { known, held: wasHeld } = f;
  const changed = parts.some(
    (p, i) => p !== null && known[i] !== null && p !== known[i],
  );
  f.held = parts.some((p, i) => p === null && known[i] !== null);
  f.known = parts.map((p, i) => p ?? known[i]);
  if (changed) f.owes = "move";
  if (changed || f.held) {
    // A restore left pending would scroll the old rows on their next resize.
    restores.delete(tab);
    live.setListScroll(repoPath, tab, 0);
  } else if (wasHeld && f.owes !== "move" && isSettled(tab, live)) {
    const el = lastEl.get(tab);
    if (el?.isConnected) live.setListScroll(repoPath, tab, sampled(el));
  }
}

/** Notes a filter the user changed for `tab`'s list in `repoPath`, where the key can't
 *  show it: a choice made while the old one is unread, or while the list isn't mounted.
 *  The list moves on its next commit, or opens at the top. While another view covers the
 *  repository there is no mark, so only the stored offset changes. Does nothing for a
 *  repository that isn't open. */
export function noteFilterChange(tab: ListScrollKey, repoPath: string): void {
  const live = useUiStore.getState();
  if (live.repoPath !== repoPath) return;
  const f = filterOf(tab, live);
  if (f !== undefined) f.owes = "move";
  restores.delete(tab);
  live.setListScroll(repoPath, tab, 0);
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

/** Whether an event is on the sidebar's own tab list, which is no part of the list. */
const onTabList = (e: Event) =>
  e.target instanceof Element &&
  e.target.closest("[data-repo-sidebar-tabs]") !== null;

/** Whether a gesture event is the user touching the list. */
function isListGesture(e: Event): boolean {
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
    record(tab, at.repoPath, at.live, top);
  };
  // A gesture before the pass hands the visit to the user: no restore follows. One while
  // a restore is pending ends it where the list is.
  const onGesture = (e: Event) => {
    if (onTabList(e)) return;
    const at = liveRepo();
    if (at === null) return;
    const touches = isListGesture(e);
    // The list never moves under a user at work in it, so a late row is no longer
    // followed after a press with any button: a secondary one can select a row. A move
    // still owed stays, since its rows are not on screen yet.
    const f = filterOf(tab, at.live);
    if (f?.owes === "row" && (touches || e.type === "pointerdown"))
      f.owes = null;
    if (!touches) return;
    if (isSettled(tab, at.live)) {
      if (restoreOf(tab, at.live)?.target == null) return;
      restores.delete(tab);
      retire();
    } else {
      marks.set(tab, { visit: at.live.repoVisit, repoPath: at.repoPath });
    }
    record(tab, at.repoPath, at.live, sampled(el));
  };
  // A late row would scroll the focused one out of view. Focus ends nothing else, since
  // the app moves it too.
  const onFocusIn = () => {
    const at = liveRepo();
    const f = at === null ? undefined : filterOf(tab, at.live);
    if (f?.owes === "row") f.owes = null;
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
  el.addEventListener("focusin", onFocusIn);
  for (const type of GESTURES)
    gestureTarget.addEventListener(type, onGesture, { passive: true });
  return () => {
    el.removeEventListener("scroll", onScroll, { capture: true });
    el.removeEventListener("focusin", onFocusIn);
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
    const { repoPath, tab, ready, arrival, scrollTo, filter } = options;
    committed.current = repoPath;
    // Ahead of the missing-scroller return: a filter typed over a skeleton owes its move.
    if (filter) recordFilter(tab, repoPath, filter.key);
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
        record(tab, repoPath, live, sampled(el));
    }
    // The render is behind the store: nothing is written for a repository or a view
    // the store has left.
    if (live.view !== "repo" || live.repoPath !== repoPath) {
      unobserve();
      return;
    }
    const owed = filter && filterOf(tab, live);
    if (
      filter?.drawn &&
      owed?.owes === "move" &&
      (ready || arrival || isSettled(tab, live))
    ) {
      // A write of 0 on a list already there fires no scroll event, so a pending restore
      // is ended here. An unsettled visit settles by the move, never its stored offset.
      restores.delete(tab);
      unobserve();
      marks.set(tab, { visit: live.repoVisit, repoPath });
      // Reveal first: a virtualizer measures the nearest edge from its stored offset,
      // which a write of 0 updates only through the later scroll event.
      const revealed = filter.reveal();
      if (!revealed) write.current(0);
      owed.owes = revealed ? null : "row";
      owed.movedAt = performance.now();
      record(tab, repoPath, live, sampled(el));
      return;
    }
    if (isSettled(tab, live)) {
      if (filter && owed?.owes === "row") {
        // As in `record`, for a move whose scroll event is still to come.
        if (
          sampled(el) > ECHO_PX ||
          performance.now() - owed.movedAt > LATE_ROW_MS
        )
          owed.owes = null;
        else if (filter.reveal()) {
          owed.owes = null;
          record(tab, repoPath, live, sampled(el));
        }
      }
      if (restoreOf(tab, live)?.target == null) {
        unobserve();
        return;
      }
      // A same-repository open owns the position from here: the pending restore ends
      // where the list is, with no write.
      if (arrival) {
        restores.delete(tab);
        unobserve();
        record(tab, repoPath, live, sampled(el));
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
      record(tab, repoPath, live, top);
      const short = keep && seen < top - ECHO_PX;
      restores.set(tab, {
        visit: live.repoVisit,
        repoPath,
        seen,
        target: short ? top : null,
      });
      if (short) watch(el, tab);
    };
    // Another filter's rows are on screen: a restore waits for this one's. An arrival that
    // owes no move settles, or a restore after it would pull the list off the opened row.
    if (filter && ready && !filter.drawn && (!arrival || owed?.owes === "move"))
      return;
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

/** Keeps a list's filter on record while its rows, and the `useListScroll` call with
 *  them, are unmounted. */
export function useListFilterMark(
  tab: ListScrollKey,
  repoPath: string | null,
  key: ListFilterScroll["key"],
): void {
  // Read only to re-render, as in `useListScroll`: a batched A -> B -> A needs a commit
  // to record the new visit's baseline in.
  useUiStore((s) => s.repoVisit);
  useLayoutEffect(() => {
    recordFilter(tab, repoPath, key);
  });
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

/** Brings `row` into view inside `scroller` (nearest edge) and moves nothing else; false
 *  when there is no row. Never `scrollIntoView`, which also scrolls ancestors. */
export function revealRow(
  scroller: HTMLElement | null,
  row: Element | null | undefined,
): boolean {
  if (!scroller || !row) return false;
  const box = scroller.getBoundingClientRect();
  const at = row.getBoundingClientRect();
  if (at.top < box.top || (at.bottom > box.bottom && at.height > box.height))
    scroller.scrollTop += at.top - box.top;
  else if (at.bottom > box.bottom) scroller.scrollTop += at.bottom - box.bottom;
  return true;
}

/** Test-only: forgets every tab's mark, `lastEl`, `restores` and `filters` entry. */
export function __resetListScrollForTests(): void {
  marks.clear();
  lastEl.clear();
  restores.clear();
  filters.clear();
}

// A mark never outlives a stay in the repository view: leaving it unmounts every list, or
// hides them under the user guide, and a return restores each once. Cleared in the leaving
// set, before any render.
const unsubscribe = useUiStore.subscribe((s, prev) => {
  if (prev.view !== "repo" || s.view === "repo") return;
  marks.clear();
  lastEl.clear();
  restores.clear();
  filters.clear();
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => unsubscribe());
