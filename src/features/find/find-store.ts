import { toast } from "sonner";
import { isRendered } from "@/lib/focus-lost";
import { type Platform, platform } from "@/lib/hotkeys/binding";
import { revealRange, searchProse } from "./find-dom";
import { carryIndex, type FindOptions, stepIndex } from "./find-text";
import {
  createPainter,
  type HighlightPainter,
  highlightsSupported,
} from "./highlight-registry";

/** The marker attribute on the bar's root; its value is the scope's id. */
export const FIND_BAR_ATTR = "data-find-bar";

export type CloseReason = "escape" | "button" | "forced";

/** A pane that can host the bar. Its nodes are written by the hook's ref
 *  callbacks; deferred work reads them here, never through a React ref. */
interface Scope {
  pane: HTMLElement | null;
  root: HTMLElement | null;
  available: boolean;
}

export interface FindSnapshot {
  openOn: string | null;
  query: string;
  lastQuery: string;
  options: FindOptions;
  count: number;
  current: number;
  /** Per-open token: replaced by every open on a closed bar and every close. */
  session: object;
  /** Bumped by every open, so the bar re-focuses and selects its field. */
  focusSeq: number;
}

let snapshot: FindSnapshot = {
  openOn: null,
  query: "",
  lastQuery: "",
  options: { matchCase: false, wholeWord: false },
  count: 0,
  current: -1,
  session: {},
  focusSeq: 0,
};
const listeners = new Set<() => void>();
const scopes = new Map<string, Scope>();
let ranges: Range[] = [];
let opener: Element | null = null;
let observer: MutationObserver | null = null;
let observedRoot: HTMLElement | null = null;
/** The session a queued re-count frame belongs to, so a reopen queues its own. */
let recountQueuedFor: object | null = null;
/** The session whose open still owes its reveal: the bar's row mounts above
 *  the content in a later commit, so the reveal waits for it (`revealPending`). */
let pendingReveal: object | null = null;

let painterFactory: () => HighlightPainter | null = createPainter;
let painterCache: HighlightPainter | null | undefined;

/** Swaps the painter (jsdom has no Highlight API); null restores the real one. */
export function setPainterForTests(
  factory: (() => HighlightPainter | null) | null,
) {
  painterFactory = factory ?? createPainter;
  painterCache = undefined;
}

function painter(): HighlightPainter | null {
  if (painterCache === undefined) painterCache = painterFactory();
  return painterCache;
}

function set(patch: Partial<FindSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const fn of listeners) fn();
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getSnapshot(): FindSnapshot {
  return snapshot;
}

const NOTICE_TITLE = "Find in page needs a newer system web view";
const NOTICE_DESCRIPTION: Record<Platform, string> = {
  mac: "Update macOS to 14.2 or later. Then restart GitDesktop to search the page you're reading.",
  linux:
    "Update your system's WebKitGTK to 2.44 or later. Then restart GitDesktop to search the page you're reading.",
  windows:
    "Update the Microsoft Edge WebView2 Runtime. Then restart GitDesktop to search the page you're reading.",
};

/** The unsupported-webview answer to every explicit way in. */
export function showUnsupportedNotice() {
  toast.info(NOTICE_TITLE, { description: NOTICE_DESCRIPTION[platform] });
}

export { highlightsSupported };

// Ref callbacks attach before the host's layout effects run, so whichever
// write comes first creates the record; a detach never does.
function ensureScope(id: string): Scope {
  let scope = scopes.get(id);
  if (!scope) {
    scope = { pane: null, root: null, available: false };
    scopes.set(id, scope);
  }
  return scope;
}

export function registerScope(id: string) {
  ensureScope(id);
}

/** Unmount or `<Activity>` hide: the pane is gone or hidden, so the close
 *  focuses nothing and the tab's own landings own focus. */
export function unregisterScope(id: string) {
  if (snapshot.openOn === id) closeBar(false);
  scopes.delete(id);
}

export function setScopePane(id: string, node: HTMLElement | null) {
  if (node) ensureScope(id).pane = node;
  else {
    const scope = scopes.get(id);
    if (scope) scope.pane = null;
  }
}

export function setScopeRoot(id: string, node: HTMLElement | null) {
  const scope = node ? ensureScope(id) : scopes.get(id);
  if (!scope) return;
  scope.root = node;
  if (snapshot.openOn === id) {
    observe(node);
    queueRecount();
  }
}

export function setScopeAvailable(id: string, available: boolean) {
  const scope = scopes.get(id);
  if (scope) scope.available = available;
}

/** The scope a list filter on this screen opens find on: an available one. */
export function availableScope(): string | null {
  let found: string | null = null;
  for (const [id, scope] of scopes) if (scope.available) found = id;
  return found;
}

function search(scope: Scope | undefined): Range[] {
  if (!scope?.root || snapshot.query.trim() === "") return [];
  return searchProse(scope.root, snapshot.query, snapshot.options);
}

function paint(current: number) {
  painter()?.paint(ranges, current >= 0 ? ranges[current] : null);
}

function reveal(id: string, current: number) {
  if (pendingReveal === snapshot.session) return;
  const pane = scopes.get(id)?.pane;
  if (pane && current >= 0) revealRange(ranges[current], pane);
}

/** Called by the scope's host from the commit that mounts the row, once its
 *  pane ref is attached: performs the open's reveal on the current match. */
export function revealPending(id: string) {
  if (snapshot.openOn !== id || pendingReveal !== snapshot.session) return;
  pendingReveal = null;
  reveal(id, snapshot.current);
}

/** Search again and make the first (or, for -1, the last) match current. */
function rerun(id: string, dir: 1 | -1) {
  ranges = search(scopes.get(id));
  const current = ranges.length === 0 ? -1 : dir === 1 ? 0 : ranges.length - 1;
  paint(current);
  set({ count: ranges.length, current });
  reveal(id, current);
}

function observe(root: HTMLElement | null) {
  if (observedRoot === root) return;
  disconnect();
  if (!root || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(queueRecount);
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  root.addEventListener("toggle", queueRecount, true);
  observedRoot = root;
}

function disconnect() {
  observer?.disconnect();
  observer = null;
  observedRoot?.removeEventListener("toggle", queueRecount, true);
  observedRoot = null;
}

/** Coalesces content changes to one re-count per frame, dropped when the
 *  session it was scheduled under has ended. */
function queueRecount() {
  const session = snapshot.session;
  if (recountQueuedFor === session) return;
  recountQueuedFor = session;
  requestAnimationFrame(() => {
    if (recountQueuedFor === session) recountQueuedFor = null;
    if (snapshot.session === session) recount();
  });
}

/**
 * Opens the bar on `id` (or re-focuses it when already open there) on the last
 * query: the first match (the last, for `dir` -1) is current and, once the row
 * has mounted, revealed as Next reveals one, so a match in view never scrolls.
 */
export function open(id: string, dir?: 1 | -1) {
  if (!scopes.has(id)) return;
  if (snapshot.openOn === id) {
    set({ focusSeq: snapshot.focusSeq + 1 });
    return;
  }
  if (snapshot.openOn !== null) closeBar(false);
  painter()?.clear();
  const active = document.activeElement;
  opener = active && active !== document.body ? active : null;
  const session = {};
  pendingReveal = session;
  set({
    openOn: id,
    query: snapshot.lastQuery,
    session,
    focusSeq: snapshot.focusSeq + 1,
    count: 0,
    current: -1,
  });
  observe(scopes.get(id)?.root ?? null);
  rerun(id, dir ?? 1);
}

function closeBar(land: boolean, reason: CloseReason = "forced") {
  const id = snapshot.openOn;
  if (id === null) return;
  const pane = scopes.get(id)?.pane ?? null;
  const bar = pane?.querySelector(`[${FIND_BAR_ATTR}]`);
  const heldFocus = !!bar && bar.contains(document.activeElement);
  disconnect();
  painter()?.clear();
  ranges = [];
  pendingReveal = null;
  const back = opener;
  opener = null;
  set({ openOn: null, count: 0, current: -1, session: {} });
  if (!land || !pane || !pane.isConnected || !isRendered(pane)) return;
  if (reason === "forced") {
    // The row unmounts in the commit this close schedules, so focus held in
    // the bar is about to be lost; focus anywhere else stays where it is.
    if (heldFocus) pane.focus({ preventScroll: true });
    return;
  }
  const target =
    back instanceof HTMLElement && back.isConnected && isRendered(back)
      ? back
      : pane;
  target.focus({ preventScroll: true });
}

/** Closes the bar wherever it is open. Escape and the close button return
 *  focus to the opener; a forced close only takes focus the bar lost. */
export function close(reason: CloseReason) {
  closeBar(true, reason);
}

/** A forced close for one scope (its key changed or it became unavailable). */
export function closeIfOpenOn(id: string) {
  if (snapshot.openOn === id) closeBar(true, "forced");
}

export function setQuery(query: string) {
  const id = snapshot.openOn;
  set({ query, lastQuery: query });
  if (id !== null) rerun(id, 1);
}

export function setOption(key: keyof FindOptions, value: boolean) {
  set({ options: { ...snapshot.options, [key]: value } });
  const id = snapshot.openOn;
  if (id !== null) rerun(id, 1);
}

export function step(dir: 1 | -1) {
  const id = snapshot.openOn;
  if (id === null || ranges.length === 0) return;
  const current = stepIndex(snapshot.current, ranges.length, dir);
  paint(current);
  set({ current });
  reveal(id, current);
}

/** Re-runs the search over changed content: keeps the ordinal, never scrolls. */
export function recount() {
  const id = snapshot.openOn;
  if (id === null) return;
  ranges = search(scopes.get(id));
  const current = carryIndex(snapshot.current, ranges.length);
  paint(current);
  set({ count: ranges.length, current });
}

/** Test seam: forget every scope and reset the remembered state. */
export function resetFindStoreForTests() {
  disconnect();
  scopes.clear();
  ranges = [];
  opener = null;
  recountQueuedFor = null;
  pendingReveal = null;
  snapshot = {
    openOn: null,
    query: "",
    lastQuery: "",
    options: { matchCase: false, wholeWord: false },
    count: 0,
    current: -1,
    session: {},
    focusSeq: 0,
  };
  for (const fn of listeners) fn();
}
