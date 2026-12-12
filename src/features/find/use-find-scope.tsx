import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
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
import { hasLiveHandler } from "@/lib/hotkeys/handler-registry";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useOwnsChord,
} from "@/lib/hotkeys/hotkeys";
import { isMacCtrlAlias } from "@/lib/hotkeys/mac-ctrl-alias";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { cn } from "@/lib/utils";
import { FindBar } from "./FindBar";
import {
  availableScope,
  closeIfOpenOn,
  FIND_BAR_ATTR,
  getSnapshot,
  highlightsSupported,
  open,
  registerScope,
  revealPending,
  setScopeAvailable,
  setScopePane,
  setScopeRoot,
  showUnsupportedNotice,
  step,
  subscribe,
  unregisterScope,
} from "./find-store";

// Defined in find-dom.ts (the engine and its script pin read it there).
export { FIND_PROSE_SELECTOR } from "./find-dom";

export interface FindScopeOptions {
  /** Identity of what the pane shows; any change closes the bar. */
  scopeKey: string;
  /** False while the pane must not answer (held, placeholder, a non-prose arm). */
  available: boolean;
  /** The find row's horizontal padding: its OWN host's header padding. */
  rowPad: "px-3" | "px-4";
}

export interface FindScope {
  /** The pane's own root: focus inside it = "reading". It holds the find row
   *  and every scroller above the search root. */
  paneRef: (node: HTMLElement | null) => void;
  /** The element whose prose is searched. */
  rootRef: (node: HTMLElement | null) => void;
  /** Goes on the same element as `paneRef`. */
  onPaneKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  /** The open bar for this scope inside its own row, else null. */
  bar: ReactNode;
}

type ChordEvent = KeyboardEvent | ReactKeyboardEvent<HTMLElement>;

/**
 * Whether a press is the effective filter chord that find may take, under the
 * window listener's own clause (editable, typeahead) and first-holder rule. On
 * macOS a Ctrl-only press in a text field is left to the text system while no
 * filter handler is live: Ctrl+F is its forward-character key, and the app
 * already takes that press only where a filter handler answers it.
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
    !hasLiveHandler("focus-filter")
  )
    return false;
  return true;
}

function openOrNotice(id: string, dir?: 1 | -1) {
  if (highlightsSupported()) open(id, dir);
  else showUnsupportedNotice();
}

/**
 * Makes a reading pane searchable: registers `find-in-page` while the pane is
 * available, routes the filter chord by focus (pane, list filter, or a screen
 * with no live filter), answers F3 / Shift+F3, and renders the bar's row.
 */
export function useFindScope({
  scopeKey,
  available,
  rowPad,
}: FindScopeOptions): FindScope {
  const id = useId();
  // Only whether the bar is open here: keystrokes, steps and re-counts in the
  // bar never re-render the host.
  const isOpen = useSyncExternalStore(
    subscribe,
    () => getSnapshot().openOn === id,
  );
  const bindings = useEffectiveBindings();
  const binding = bindings.get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();

  useHotkeyAction("find-in-page", () => openOrNotice(id), available);

  useLayoutEffect(() => {
    registerScope(id);
    return () => unregisterScope(id);
  }, [id]);

  useLayoutEffect(() => {
    setScopeAvailable(id, available);
    if (!available) closeIfOpenOn(id);
  }, [id, available]);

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

  const onDocumentKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const chord = eventToBinding(e);
    if (chord === "f3" || chord === "shift+f3") {
      // A user binding owns the key: the window listener runs it.
      if (chordOwners(bindings).has(chord)) return;
      if (!available || anyOpenModal()) return;
      const inBar =
        e.target instanceof Element &&
        e.target.closest(`[${FIND_BAR_ATTR}]`)?.getAttribute(FIND_BAR_ATTR) ===
          id;
      if (isEditableTarget(e.target) && !inBar) return;
      const dir = chord === "f3" ? 1 : -1;
      if (getSnapshot().openOn === id) {
        e.preventDefault();
        step(dir);
        return;
      }
      if (e.repeat) return;
      e.preventDefault();
      openOrNotice(id, dir);
      return;
    }
    // A screen with no live list filter opens find on the filter chord from
    // anywhere on it.
    if (!available || !highlightsSupported() || anyOpenModal()) return;
    if (hasLiveHandler("focus-filter")) return;
    if (!takesFilterChord(e, binding, ownsChord)) return;
    e.preventDefault();
    open(id);
  });

  useEffect(() => {
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  }, []);

  const onPaneKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!available || !highlightsSupported() || anyOpenModal()) return;
    // React bubbles through portals: a dialog opened from the pane is not it.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    if (!takesFilterChord(e, binding, ownsChord)) return;
    e.preventDefault();
    open(id);
  };

  // Stable per scope: a ref callback that changed identity would detach and
  // re-attach on every render, dropping and re-observing the open bar's root.
  const paneRef = useCallback(
    (node: HTMLElement | null) => setScopePane(id, node),
    [id],
  );
  const rootRef = useCallback(
    (node: HTMLElement | null) => setScopeRoot(id, node),
    [id],
  );

  return {
    paneRef,
    rootRef,
    onPaneKeyDown,
    bar: isOpen ? (
      <div className={cn("flex shrink-0 justify-end border-b py-1", rowPad)}>
        <FindBar scopeId={id} />
      </div>
    ) : null,
  };
}

/** onKeyDown for a list filter input on a tab that hosts a reading pane: the
 *  filter chord pressed again from inside the filter opens find. */
export function useFindFromFilter(): (
  e: ReactKeyboardEvent<HTMLElement>,
) => void {
  const bindings = useEffectiveBindings();
  const binding = bindings.get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();
  return (e) => {
    if (!highlightsSupported() || anyOpenModal()) return;
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    const id = availableScope();
    if (id === null) return;
    if (!takesFilterChord(e, binding, ownsChord)) return;
    e.preventDefault();
    open(id);
  };
}
