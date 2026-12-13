import { toast } from "sonner";
import { focusIsLost, isRendered } from "@/lib/focus-lost";
import { type Platform, platform } from "@/lib/hotkeys/binding";
import {
  FIND_PROSE_SELECTOR,
  hasSearchableProse,
  revealElement,
  revealRange,
  scrollingHostOrPane,
  searchProse,
} from "./find-dom";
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
  revealInScrollHost?: boolean;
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
  /** Each new sequence focuses and selects the field. Zero defers focus
   *  until a scrolling host reveals the row. */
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
/** The opening session and its requested focus sequence. The bar's row
 *  mounts above the content in a later commit, so the reveal waits for it
 *  (`revealPending`). */
let pendingReveal: { session: object; focusSeq: number } | null = null;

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

/** Whether a Base UI floating layer is open and drawn anywhere in the
 *  document: every popup mounts in a `data-base-ui-portal` node, whose
 *  outermost state-marked element carries `data-open` while open. A layer left
 *  open in a hidden `<Activity>` keeps its marks but is not rendered. */
export function floatingLayerOpen(doc: Document): boolean {
  for (const portal of doc.querySelectorAll("[data-base-ui-portal]")) {
    const layer = portal.querySelector("[data-open],[data-closed]");
    if (layer?.hasAttribute("data-open") && isRendered(layer)) return true;
  }
  return false;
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

/** A scope can OPEN find only while its host says so, its root isn't inert
 *  and the collector would walk a body under it right now (`hasSearchableProse`),
 *  so a host's arm with no searchable prose falls through as no scope does. */
function usable(scope: Scope | undefined, alreadyOpen = false): boolean {
  if (!scope || (scope.root ?? scope.pane)?.closest("[inert]")) return false;
  return (
    alreadyOpen ||
    (scope.available && !!scope.root && hasSearchableProse(scope.root))
  );
}

/** Only a non-inert scope answers: its bar is open (a pane that lost
 *  its body keeps the bar, reading no matches), or it can open. */
export function scopeAnswers(id: string): boolean {
  return usable(scopes.get(id), snapshot.openOn === id);
}

// Each scope answers F3 and the filter chord from its own document listener,
// which is sound only while one scope is usable at a time: the guide and
// the repository view never mount together (App.tsx), and a hidden tab's
// <Activity> tears its scope down before the shown tab's registers.
function assertOneUsable(id: string) {
  for (const [other, s] of scopes)
    if (other !== id && usable(s))
      console.error(`find: scopes ${other} and ${id} are both available`);
}

export function setScopeOptions(
  id: string,
  available: boolean,
  revealInScrollHost: boolean,
) {
  const scope = scopes.get(id);
  if (!scope) return;
  scope.available = available;
  scope.revealInScrollHost = revealInScrollHost;
  if (import.meta.env.DEV && usable(scope)) assertOneUsable(id);
}

/** The scope a list filter on this screen opens find on: the open one, else
 *  a usable one. */
export function availableScope(): string | null {
  let found: string | null = null;
  for (const id of scopes.keys()) {
    if (!scopeAnswers(id)) continue;
    if (snapshot.openOn === id) return id;
    found = id;
  }
  return found;
}

function search(scope: Scope | undefined): Range[] {
  if (!scope?.root || snapshot.query.trim() === "") return [];
  return searchProse(scope.root, snapshot.query, snapshot.options);
}

function paint(current: number) {
  painter()?.paint(ranges, current >= 0 ? ranges[current] : null);
}

function reveal(id: string, current: number, focusing = false) {
  if (pendingReveal?.session === snapshot.session) return;
  const scope = scopes.get(id);
  if (!scope?.pane) return;
  const { pane, revealInScrollHost } = scope;
  const stop = revealInScrollHost ? scrollingHostOrPane(pane) : pane;
  if (focusing && revealInScrollHost) {
    // The match takes precedence when the row and match cannot both fit.
    const row = pane.querySelector(`[${FIND_BAR_ATTR}]`)?.parentElement;
    if (row) revealElement(row, stop);
  }
  if (current >= 0) revealRange(ranges[current], stop);
}

/** The host reveals a new row and its current match from the commit that
 *  mounts the row, once its pane ref is attached. A refocus needs only the
 *  mounted row in view, even when the current match is elsewhere. */
export function revealPending(id: string, refocus = false) {
  if (snapshot.openOn !== id) return;
  const pending = pendingReveal;
  if (refocus && pending) return;
  if (!refocus && pending?.session !== snapshot.session) return;
  pendingReveal = null;
  reveal(id, refocus ? -1 : snapshot.current, true);
  const focusSeq = pending?.focusSeq ?? snapshot.focusSeq + 1;
  if (focusSeq !== snapshot.focusSeq) set({ focusSeq });
}

/** Search again and make the first (or, for -1, the last) match current. */
function rerun(id: string, dir: 1 | -1) {
  ranges = search(scopes.get(id));
  const current = ranges.length === 0 ? -1 : dir === 1 ? 0 : ranges.length - 1;
  paint(current);
  set({ count: ranges.length, current });
  reveal(id, current);
}

/** The attributes the collector's skip rules read (find-dom.ts). */
const SKIP_RULE_ATTRS = ["hidden", "open", "style"];

/** The Markdown body hides an image still waiting for its source, and a drawn
 *  image parts the words around it, so its source attributes re-count too. */
const IMAGE_SOURCE_ATTRS = ["src", "srcset"];
const IMAGE_TAGS: ReadonlySet<string> = new Set(["IMG", "SOURCE"]);

/** The inline style properties that decide whether text is drawn or where a
 *  block starts; opacity, transform and the rest never re-count. */
const DRAWN_STYLE_PROPS = ["display", "visibility", "content-visibility"];

/** A custom property or var() can move any computed value, so a declaration
 *  naming either is never compared, only re-counted. */
const VARIABLE_STYLE = /--|var\(/i;

let styleParser: HTMLElement | null = null;

/** Whether a `style` attribute change may move what is drawn: anything with a
 *  custom property or var() on either side, or a DRAWN_STYLE_PROPS value or
 *  priority that differs. */
function drawnStyleChanged(target: Element, oldValue: string | null): boolean {
  const now = (target as Partial<ElementCSSInlineStyle>).style;
  if (!now) return true;
  if (
    VARIABLE_STYLE.test(oldValue ?? "") ||
    VARIABLE_STYLE.test(target.getAttribute("style") ?? "")
  )
    return true;
  if (styleParser?.ownerDocument !== target.ownerDocument)
    styleParser = target.ownerDocument.createElement("div");
  styleParser.setAttribute("style", oldValue ?? "");
  const before = styleParser.style;
  return DRAWN_STYLE_PROPS.some(
    (p) =>
      now.getPropertyValue(p) !== before.getPropertyValue(p) ||
      now.getPropertyPriority(p) !== before.getPropertyPriority(p),
  );
}

/** Whether an attribute change can move what the collector reads: a skip-rule
 *  attribute (a drawn-ness style property, for `style`) on a prose body,
 *  inside one, or on an ancestor of one, or an image's source inside one.
 *  Churn elsewhere never re-counts. */
function attributeMatters(r: MutationRecord): boolean {
  const target = r.target;
  if (!(target instanceof Element)) return false;
  if (
    target.closest(FIND_PROSE_SELECTOR) === null &&
    target.querySelector(FIND_PROSE_SELECTOR) === null
  )
    return false;
  if (IMAGE_SOURCE_ATTRS.includes(r.attributeName ?? ""))
    return IMAGE_TAGS.has(target.tagName);
  return r.attributeName !== "style" || drawnStyleChanged(target, r.oldValue);
}

function onMutations(records: MutationRecord[]) {
  for (const r of records) {
    if (r.type !== "attributes" || attributeMatters(r)) {
      queueRecount();
      return;
    }
  }
}

function observe(root: HTMLElement | null) {
  if (observedRoot === root) return;
  disconnect();
  if (!root || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver(onMutations);
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: [...SKIP_RULE_ATTRS, ...IMAGE_SOURCE_ATTRS],
    attributeOldValue: true,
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
  if (!scopeAnswers(id)) return;
  if (snapshot.openOn === id) {
    revealPending(id, true);
    return;
  }
  if (import.meta.env.DEV) assertOneUsable(id);
  if (snapshot.openOn !== null) closeBar(false);
  painter()?.clear();
  const active = document.activeElement;
  opener = active && active !== document.body ? active : null;
  const session = {};
  const focusSeq = snapshot.focusSeq + 1;
  pendingReveal = { session, focusSeq };
  set({
    openOn: id,
    query: snapshot.lastQuery,
    session,
    // Defer field focus until the scrolling host has revealed the new row.
    focusSeq: scopes.get(id)?.revealInScrollHost ? 0 : focusSeq,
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
  // A host arm that renders no row has already removed the bar, and the
  // focus it held with it: lost focus then counts as the bar's.
  const heldFocus = bar ? bar.contains(document.activeElement) : focusIsLost();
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
  if (back instanceof HTMLElement && back.isConnected && isRendered(back)) {
    back.focus({ preventScroll: true });
    // An opener that stopped being focusable (a temporary tabindex removed on
    // blur) refuses silently: the pane takes focus instead.
    if (document.activeElement === back) return;
  }
  pane.focus({ preventScroll: true });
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
  if (id === null || ranges.length === 0 || !scopeAnswers(id)) return;
  const current = stepIndex(snapshot.current, ranges.length, dir);
  paint(current);
  set({ current });
  reveal(id, current);
}

/** Re-runs the search over changed content: keeps the ordinal, never scrolls.
 *  Content with no body left keeps the bar open on no matches, so a body that
 *  returns a frame later is counted again. */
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
