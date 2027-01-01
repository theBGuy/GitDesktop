import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  chordOwners,
  eventToBinding,
  firesInEditable,
  hasModifier,
  isEditableTarget,
  isTypeaheadKey,
  isTypeaheadTarget,
} from "@/lib/hotkeys/binding";
import { hasShortcutHandler } from "@/lib/hotkeys/dispatch-shortcut";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useOwnsChord,
} from "@/lib/hotkeys/hotkeys";
import { isMacCtrlAlias } from "@/lib/hotkeys/mac-ctrl-alias";
import { useModalScope } from "@/lib/hotkeys/modal-scope";
import { cn } from "@/lib/utils";
import { FindBar } from "./FindBar";
import { hasSearchableProse } from "./find-dom";
import {
  answeringScope,
  CONTENT_WATCH,
  chordLeftToPane,
  close,
  closeIfOpenOn,
  FIND_BAR_ATTR,
  type FindSource,
  floatingLayerOpen,
  getSnapshot,
  hasSource,
  highlightsSupported,
  isInHalf,
  type LandOnMatch,
  open,
  proseMayMove,
  recountScope,
  registerScope,
  revealCurrent,
  revealPending,
  scopeAnswers,
  setScopeOptions,
  setScopePane,
  setScopeRoot,
  showUnsupportedNotice,
  step,
  steppingScope,
  subscribe,
  unregisterScope,
} from "./find-store";

// Defined in find-dom.ts, where the engine reads it.
export { FIND_PROSE_SELECTOR } from "./find-dom";
export type { FindSource } from "./find-store";

export interface FindScopeOptions {
  /** Identity of what the pane shows; any change closes the bar. */
  scopeKey: string;
  /** False while the pane must not answer (held, placeholder, a non-prose arm). */
  available: boolean;
  /** The find row's horizontal padding: its OWN host's header padding. */
  rowPad: "px-3" | "px-4";
  /** Allow the bar and matches to scroll every vertical scroll host above the
   *  pane, up to the outermost. */
  revealInScrollHost?: boolean;
  /** The screen's diff pane: with focus in no usable pane and no bar open,
   *  it answers ahead of another usable scope. */
  diffPane?: boolean;
  /** Another pane of its kind is the screen's own: this one answers only with
   *  focus in it, or when no other can. */
  besideAnother?: boolean;
  /** The part of the screen the pane belongs to, read when it is needed: with
   *  focus anywhere in it this scope answers, the filter chord included. */
  half?: () => HTMLElement | null;
  /** Whether the filter chord pressed inside the pane opens find here (default
   *  true). False leaves it to the chord's other owner; every other route still
   *  reaches this scope. */
  filterChord?: boolean;
  /** Where a close lands focus in place of the pane, read at close time; null
   *  or absent means the pane. */
  landing?: () => HTMLElement | null;
  /** Lands Escape in the bar and the close button on the current match, ahead
   *  of the opener, read at close time; answering false lands as without it.
   *  Escape elsewhere in the pane then keeps focus where it is. Does nothing
   *  beside a `source`. */
  landOnMatch?: LandOnMatch;
  /** Also require searchable prose under the root while `available`, re-read
   *  on each DOM change that can move it: for hosts whose drawn arms may hold
   *  none (a folded thread, an image-only document). An open bar keeps it. Does
   *  nothing beside a `source`. */
  watchProse?: boolean;
  /** Searches and marks a text the pane holds in place of the prose under the
   *  root, for one not all in the DOM. A new object alone re-searches nothing
   *  (`recount` does); one that comes or goes closes the bar. */
  source?: FindSource | null;
}

export interface FindScope {
  /** The pane's own root: focus inside it = "reading". It holds the find row
   *  and every scroller above the search root, except that under
   *  `revealInScrollHost` scroll hosts may also sit above the pane. */
  paneRef: (node: HTMLElement | null) => void;
  /** The element whose prose is searched. */
  rootRef: (node: HTMLElement | null) => void;
  /** Goes on the same element as `paneRef`. */
  onPaneKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  /** The open bar for this scope inside its own row, else null. */
  bar: ReactNode;
  /** Whether the bar is open on this scope. */
  open: boolean;
  /** Brings the open bar's current match back into view after the host changed
   *  its own layout; does nothing with no match or no bar open here. */
  revealCurrent: () => void;
  /** Searches the `source` again in the next frame and scrolls nothing: for a
   *  text that changed. The source's `carry` says which match is current then;
   *  without one it keeps its number. Does nothing with no bar open here. */
  recount: () => void;
}

type ChordEvent = KeyboardEvent | ReactKeyboardEvent<HTMLElement>;

/**
 * Whether a press is the effective filter chord that find may take, under the
 * window listener's own clause (editable, typeahead) and first-holder rule. On
 * macOS find declines a Ctrl-only press in a text field while no filter
 * handler is registered at the press's modal level, since Ctrl+F is the text
 * system's forward-character key there.
 */
function takesFilterChord(
  e: ChordEvent,
  binding: string | null,
  ownsChord: (id: "focus-filter", binding: string) => boolean,
): boolean {
  if (binding === null || e.repeat || e.defaultPrevented) return false;
  if (eventToBinding(e) !== binding) return false;
  if (!ownsChord("focus-filter", binding)) return false;
  if (isEditableTarget(e.target) && !firesInEditable(binding)) return false;
  if (
    !hasModifier(binding) &&
    isTypeaheadKey(binding) &&
    isTypeaheadTarget(e.target)
  )
    return false;
  if (
    isMacCtrlAlias(e) &&
    isEditableTarget(e.target) &&
    !hasShortcutHandler("focus-filter")
  )
    return false;
  return true;
}

function targetElement(e: ChordEvent): Element | null {
  return e.target instanceof Element ? e.target : null;
}

function openOrNotice(id: string | null, dir?: 1 | -1) {
  if (id === null || !scopeAnswers(id)) return;
  if (hasSource(id) || highlightsSupported()) open(id, dir);
  else showUnsupportedNotice();
}

/** Input types that take no typed text: F3 steps from them. */
const NON_TEXT_INPUTS: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/** A control the user types text into, where F3 is left alone. Narrower than
 *  the shared `isEditableTarget`, which counts every input but a slider. */
function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement)
    return !NON_TEXT_INPUTS.has(target.type);
  return target.tagName === "TEXTAREA";
}

/**
 * Whether an Escape pressed in the pane (outside the bar, whose own handler
 * runs first) closes the bar open on it. A press a control prevented (the
 * line composers, the mention list, an inline editor) is that control's, and
 * at page level an open floating layer's own dismissal takes it first.
 */
function escapeClosesBar(
  e: ReactKeyboardEvent<HTMLElement>,
  id: string,
): boolean {
  if (e.defaultPrevented || getSnapshot().openOn !== id) return false;
  return !floatingLayerOpen(e.currentTarget);
}

/**
 * Makes a reading pane searchable: registers `find-in-page` while the pane is
 * available, routes the filter chord by focus (pane, half, list filter, or a
 * screen with no live filter), answers F3 / Shift+F3, and renders the bar's row.
 */
export function useFindScope({
  scopeKey,
  available,
  rowPad,
  revealInScrollHost = false,
  diffPane = false,
  besideAnother = false,
  half,
  filterChord = true,
  landing,
  landOnMatch,
  watchProse = false,
  source = null,
}: FindScopeOptions): FindScope {
  const id = useId();
  const modal = useModalScope();
  const landingRef = useRef(landing);
  const halfRef = useRef(half);
  const landOnMatchRef = useRef(landOnMatch);
  const sourceRef = useRef(source);
  useLayoutEffect(() => {
    landingRef.current = landing;
    halfRef.current = half;
    landOnMatchRef.current = landOnMatch;
  }, [landing, half, landOnMatch]);
  // Only whether the bar is open here: keystrokes, steps and re-counts in the
  // bar never re-render the host.
  const isOpen = useSyncExternalStore(
    subscribe,
    () => getSnapshot().openOn === id,
  );
  const bindings = useEffectiveBindings();
  const binding = bindings.get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();

  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [proseDrawn, setProseDrawn] = useState(false);
  const needsProse = watchProse && source === null;
  // Reads the DOM when the watch starts, on a toggle and on a mutation that
  // can move prose, never on an ordinary render.
  useLayoutEffect(() => {
    if (!needsProse || !available || root === null) return;
    const read = () => setProseDrawn(hasSearchableProse(root));
    read();
    const observer = new MutationObserver((records) => {
      if (records.some(proseMayMove)) read();
    });
    observer.observe(root, CONTENT_WATCH);
    root.addEventListener("toggle", read, true);
    return () => {
      observer.disconnect();
      root.removeEventListener("toggle", read, true);
      setProseDrawn(false);
    };
  }, [needsProse, available, root]);
  const answerable = available && (!needsProse || proseDrawn || isOpen);

  // Whichever scope's registration the dispatch picked, the resolver decides
  // which pane opens.
  useHotkeyAction(
    "find-in-page",
    () => openOrNotice(answeringScope(document.activeElement)),
    answerable,
  );

  useLayoutEffect(() => {
    registerScope(
      id,
      modal,
      () => landingRef.current?.() ?? null,
      () => halfRef.current?.() ?? null,
      () => landOnMatchRef.current ?? null,
      () => sourceRef.current,
    );
    return () => unregisterScope(id);
  }, [id, modal]);

  useLayoutEffect(() => {
    setScopeOptions(
      id,
      answerable,
      revealInScrollHost,
      diffPane,
      filterChord,
      besideAnother,
    );
    if (!answerable) closeIfOpenOn(id);
  }, [
    id,
    answerable,
    revealInScrollHost,
    diffPane,
    filterChord,
    besideAnother,
  ]);

  // The open's reveal, from the commit that mounts the row: the host's layout
  // effects run after its pane ref attaches, so the match is measured with the
  // row already above it.
  useLayoutEffect(() => {
    if (isOpen) revealPending(id);
  }, [id, isOpen]);

  const keyRef = useRef(scopeKey);
  useLayoutEffect(() => {
    if (keyRef.current === scopeKey) return;
    keyRef.current = scopeKey;
    closeIfOpenOn(id);
  }, [id, scopeKey]);

  // Last of the layout effects: a close above, from the commit that also brings
  // a new source, must still clear the one that drew. One that comes or goes
  // closes the bar itself, whose count would otherwise change kind.
  useLayoutEffect(() => {
    const was = sourceRef.current;
    if (was === source) return;
    if (was === null || source === null) closeIfOpenOn(id);
    sourceRef.current = source;
  }, [id, source]);

  // Each arm decides the key is its own before it asks the pane anything, so
  // ordinary typing never reads the DOM.
  const onDocumentKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    // A screen with no list filter answering at the press's modal level opens
    // find on the filter chord from anywhere on it but a pane that leaves the
    // chord to its other owner, whatever key the chord is bound to; beside a
    // filter, a press in the scope's half does. The key test runs first: the
    // filter read queries the document for open modals.
    if (
      takesFilterChord(e, binding, ownsChord) &&
      (isInHalf(id, targetElement(e)) || !hasShortcutHandler("focus-filter"))
    ) {
      // One resolver per press, so only one scope's listener acts on it.
      if (chordLeftToPane(targetElement(e))) return;
      if (answeringScope(document.activeElement) !== id) return;
      e.preventDefault();
      openOrNotice(id);
      return;
    }
    const chord = eventToBinding(e);
    if (chord !== "f3" && chord !== "shift+f3") return;
    // Any action bound to the key owns it: the window listener runs it.
    if (chordOwners(bindings).has(chord)) return;
    const inBar =
      e.target instanceof Element &&
      e.target.closest(`[${FIND_BAR_ATTR}]`)?.getAttribute(FIND_BAR_ATTR) ===
        id;
    if (isTextEntry(e.target) && !inBar) return;
    if (steppingScope(document.activeElement) !== id) return;
    const dir = chord === "f3" ? 1 : -1;
    if (getSnapshot().openOn === id) {
      e.preventDefault();
      step(dir);
      return;
    }
    if (e.repeat) return;
    e.preventDefault();
    openOrNotice(id, dir);
  });

  useEffect(() => {
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  const onPaneKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!answerable) return;
    // React bubbles through portals: a dialog opened from the pane is not it.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    if (eventToBinding(e) === "escape") {
      if (!escapeClosesBar(e, id) || !scopeAnswers(id)) return;
      // The guide closes itself on an unprevented Escape it hears.
      e.preventDefault();
      e.stopPropagation();
      close("escape");
      return;
    }
    // A pane nested inside this one that leaves the chord to its other owner
    // keeps it from this pane too, as the document arm does.
    if (
      !filterChord ||
      !takesFilterChord(e, binding, ownsChord) ||
      chordLeftToPane(targetElement(e)) ||
      answeringScope(targetElement(e)) !== id
    )
      return;
    e.preventDefault();
    openOrNotice(id);
  };

  // Stable per scope: a ref callback that changed identity would detach and
  // re-attach on every render, dropping and re-observing the open bar's root.
  const paneRef = useCallback(
    (node: HTMLElement | null) => setScopePane(id, node),
    [id],
  );
  const rootRef = useCallback(
    (node: HTMLElement | null) => {
      setScopeRoot(id, node);
      setRoot(node);
    },
    [id],
  );

  return {
    paneRef,
    rootRef,
    onPaneKeyDown,
    open: isOpen,
    revealCurrent: useCallback(() => revealCurrent(id), [id]),
    recount: useCallback(() => recountScope(id), [id]),
    bar: isOpen ? (
      <div className={cn("flex shrink-0 justify-end border-b py-1", rowPad)}>
        <FindBar scopeId={id} />
      </div>
    ) : null,
  };
}

/** onKeyDown for a list filter input on a tab that hosts a reading pane: the
 *  filter chord pressed again in the field itself opens find. A press from a
 *  control beside the field (its Clear button) is left to the filter. */
export function useFindFromFilter(): (
  e: ReactKeyboardEvent<HTMLElement>,
) => void {
  const bindings = useEffectiveBindings();
  const binding = bindings.get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();
  return (e) => {
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    if (!isTextEntry(e.target)) return;
    if (!takesFilterChord(e, binding, ownsChord)) return;
    const id = answeringScope(targetElement(e));
    if (id === null) return;
    e.preventDefault();
    openOrNotice(id);
  };
}
