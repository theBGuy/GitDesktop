import { toast } from "sonner";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { focusIsLost, isRendered } from "@/lib/focus-lost";
import { type Platform, platform } from "@/lib/hotkeys/binding";
import { type ModalScope, topModalScope } from "@/lib/hotkeys/modal-scope";
import { anyOpenDrawer, anyOpenModal } from "@/lib/hotkeys/open-modal";
import {
  FIND_PROSE_SELECTOR,
  hasSearchableProse,
  inView,
  outermostScrollHostOrPane,
  revealElement,
  revealRange,
  revealRangeBeside,
  scrollHostsOf,
  scrollTextareaToMatch,
  searchProse,
  wholeInView,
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

/** Takes focus onto the match a close leaves current; false lands as usual. */
export type LandOnMatch = (match: Range) => boolean;

/**
 * Searches text that may not be in the DOM. While a scope has one, the store
 * never walks its DOM. Each call goes to the object the latest committed render
 * passed, so `show` and `clear` can reach one that was never searched: neither
 * may throw.
 */
export interface FindSource {
  /** Finds every match in the whole text, in order, and returns how many. Draws
   *  nothing: `show` follows in the same task with the index the store chose.
   *  `query` is as typed; a blank one counts as no match whatever returns. */
  search(query: string, options: FindOptions): number;
  /** The index, among the matches the last `search` found, to make current in
   *  the direction `dir`. Asked between a `search` that found some and its
   *  `show`, never for a re-count, where `carry` is. One out of range means
   *  none that way, and the search wraps: to the first match forward, to the
   *  last backward. Left out: always those two. */
  start?(dir: 1 | -1): number;
  /** The index, among the matches the last `search` found, of the match that
   *  was `current` before the text changed. Asked between a re-count's
   *  `search` that found some and its `show`, unless no match was current, and
   *  perhaps again for the same text. One past the end is held to the last
   *  match. Left out: the current match keeps its number. */
  carry?(current: number): number;
  /** Draws the marks, `current` as the current one (-1: none), and scrolls to
   *  it when `reveal`, which comes only with a current match and once the bar's
   *  row is mounted, perhaps in a layout effect. May repeat an index: the last
   *  call wins, and one without `reveal` never undoes a scroll. A call without
   *  `reveal` that is not the first since a `search` is a step. Never moves
   *  focus; draws nothing on an object that was never searched. */
  show(current: number, reveal: boolean): void;
  /** Removes every mark this host published, by an earlier source object too:
   *  the bar closed or the scope went away. Comes once per open, perhaps while
   *  the host unmounts; no `show` follows until the next `search`. */
  clear(): void;
}

/** A pane that can host the bar. Its nodes are written by the hook's ref
 *  callbacks; deferred work reads them here, never through a React ref. */
interface Scope {
  pane: HTMLElement | null;
  root: HTMLElement | null;
  available: boolean;
  revealInScrollHost?: boolean;
  /** The screen's diff pane: it answers when focus sits in no usable pane
   *  and no bar is open. */
  diffPane: boolean;
  /** A second pane beside the screen's own one. */
  besideAnother: boolean;
  /** Whether the filter chord pressed in the pane opens find (false: the
   *  chord belongs to the pane's other owner on every arm). */
  filterChord: boolean;
  /** The modal the hook was called in; null at page level. */
  modal: ModalScope | null;
  /** Where a close lands focus in place of the pane; null means the pane. */
  landing: () => HTMLElement | null;
  /** The part of the screen the pane belongs to, whose focus is its own; null
   *  means the pane alone. */
  half: () => HTMLElement | null;
  /** The host's own landing on the current match; null means it has none. */
  landOnMatch: () => LandOnMatch | null;
  /** The host's own search and marks; null searches the DOM under `root`. */
  source: () => FindSource | null;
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
/** The matches of an open DOM scope; empty for a scope with a source. */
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
    scope = {
      pane: null,
      root: null,
      available: false,
      diffPane: false,
      besideAnother: false,
      filterChord: true,
      modal: null,
      landing: nowhere,
      half: nowhere,
      landOnMatch: nowhere,
      source: nowhere,
    };
    scopes.set(id, scope);
  }
  return scope;
}

const nowhere = () => null;

/** `modal` is fixed for the hook's life (React position); the rest are read
 *  when they are needed, so the hook hands stable readers of its latest
 *  options. */
export function registerScope(
  id: string,
  modal: ModalScope | null,
  landing: () => HTMLElement | null,
  half: () => HTMLElement | null = nowhere,
  landOnMatch: () => LandOnMatch | null = nowhere,
  source: () => FindSource | null = nowhere,
) {
  const scope = ensureScope(id);
  scope.modal = modal;
  scope.landing = landing;
  scope.half = half;
  scope.landOnMatch = landOnMatch;
  scope.source = source;
}

/** Whether the scope draws its own marks, and so opens without the Highlight
 *  API. */
export const hasSource = (id: string): boolean => !!scopes.get(id)?.source();

/** Whether `at` is in the scope's half. */
export const isInHalf = (id: string, at: Element | null): boolean =>
  at !== null && (scopes.get(id)?.half()?.contains(at) ?? false);

/** Whether Escape in `from` (the press's bar or pane) is left to an open,
 *  drawn Base UI floating layer: every popup mounts in a `data-base-ui-portal`
 *  node, whose outermost state-marked element carries `data-open` while open.
 *  A pane hosted by a popup (a dialog) never defers: the host's own Escape
 *  handler sits between the pane and any layer's document listener, so the
 *  layer could not take the press and the host would close instead. A layer
 *  left open in a hidden `<Activity>` keeps its marks but is not rendered. */
export function floatingLayerOpen(from: Element): boolean {
  if (from.closest("[data-base-ui-portal]") !== null) return false;
  for (const portal of from.ownerDocument.querySelectorAll(
    "[data-base-ui-portal]",
  )) {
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
  if (snapshot.openOn === id && !scope.source()) {
    observe(node);
    queueRecount();
  }
}

/** A scope can OPEN find only while its host says so, its root isn't inert
 *  and the collector would walk a body under it right now (`hasSearchableProse`),
 *  so a host's arm with no searchable prose falls through as no scope does. One
 *  with a source needs a drawn pane instead, or the key would be taken and no
 *  bar shown. */
function usable(scope: Scope | undefined, alreadyOpen = false): boolean {
  if (!scope || (scope.root ?? scope.pane)?.closest("[inert]")) return false;
  if (alreadyOpen) return true;
  if (!scope.available) return false;
  if (scope.source()) return !!scope.pane && isRendered(scope.pane);
  return !!scope.root && hasSearchableProse(scope.root);
}

/** The modal level whose scopes answer keys, the rule `dispatchShortcut`
 *  applies: page level while no modal is open, else the topmost modal's own
 *  content. A DOM-only modal mints no scope, so its null top never matches a
 *  page scope; a drawer opens no scope, so under one nothing answers. */
function atAnsweringLevel(modal: ModalScope | null): boolean {
  if (!anyOpenModal()) return modal === null;
  return modal !== null && !anyOpenDrawer() && modal === topModalScope();
}

/** Only a non-inert scope at the answering modal level answers: its bar is
 *  open (a pane that lost its body keeps the bar, reading no matches), or it
 *  can open. */
export function scopeAnswers(id: string): boolean {
  const scope = scopes.get(id);
  if (!scope || !atAnsweringLevel(scope.modal)) return false;
  return usable(scope, snapshot.openOn === id);
}

// Every route asks `answeringScope`, which orders a diff pane beside one
// other pane; any other pair of usable scopes (two unmarked, or two diff
// panes) has no defined order, so the newest registered answers. A pair at
// different modal levels never answers together. A hidden tab's <Activity>
// tears its scope down before the shown tab's registers.
function assertOneUsable(id: string) {
  const scope = scopes.get(id);
  if (!scope) return;
  for (const [other, s] of scopes)
    if (
      other !== id &&
      s.modal === scope.modal &&
      s.diffPane === scope.diffPane &&
      s.besideAnother === scope.besideAnother &&
      usable(s)
    )
      console.error(`find: scopes ${other} and ${id} are both available`);
}

export function setScopeOptions(
  id: string,
  available: boolean,
  revealInScrollHost: boolean,
  diffPane: boolean,
  filterChord: boolean,
  besideAnother = false,
) {
  const scope = scopes.get(id);
  if (!scope) return;
  scope.available = available;
  scope.revealInScrollHost = revealInScrollHost;
  scope.diffPane = diffPane;
  scope.filterChord = filterChord;
  scope.besideAnother = besideAnother;
  if (import.meta.env.DEV && usable(scope)) assertOneUsable(id);
}

/**
 * The scope every route that opens find acts on, given where focus is: among
 * the answering scopes, the one whose pane or half holds focus (the innermost,
 * when they nest), else the one whose bar is open, else the diff pane (the newest
 * of several), else the newest registered, one beside another pane only when it
 * is alone.
 */
export function answeringScope(focus: Element | null): string | null {
  let focusedArea: HTMLElement | null = null;
  let focusedId: string | null = null;
  let diffPane: string | null = null;
  let last: string | null = null;
  let beside: string | null = null;
  for (const [id, scope] of scopes) {
    if (!scopeAnswers(id)) continue;
    if (scope.besideAnother) beside = id;
    else last = id;
    if (scope.diffPane) diffPane = id;
    if (focus === null) continue;
    const area = [scope.pane, scope.half()].find((one) => one?.contains(focus));
    if (area && (focusedArea === null || focusedArea.contains(area))) {
      focusedArea = area;
      focusedId = id;
    }
  }
  if (focusedId !== null) return focusedId;
  const openOn = snapshot.openOn;
  if (openOn !== null && scopeAnswers(openOn)) return openOn;
  return diffPane ?? last ?? beside;
}

/** Whether the filter chord pressed at `target` is left to its other owner:
 *  true when the innermost registered pane holding the target, available or
 *  not, has `filterChord` false. */
export function chordLeftToPane(target: Element | null): boolean {
  if (target === null) return false;
  let inner: Scope | null = null;
  for (const scope of scopes.values()) {
    const pane = scope.pane;
    if (
      pane?.contains(target) &&
      (inner === null || inner.pane?.contains(pane))
    )
      inner = scope;
  }
  return inner !== null && !inner.filterChord;
}

/** The scope F3 steps or opens: an open bar keeps it wherever focus is. */
export function steppingScope(focus: Element | null): string | null {
  const openOn = snapshot.openOn;
  if (openOn !== null && scopeAnswers(openOn)) return openOn;
  return answeringScope(focus);
}

/** Runs the search and returns how many matches it found; a DOM scope's are
 *  kept in `ranges`, a source keeps its own. */
function search(scope: Scope | undefined): number {
  const { query, options } = snapshot;
  const blank = query.trim() === "";
  const source = scope?.source();
  if (source) {
    ranges = [];
    const found = source.search(query, options);
    return blank ? 0 : found;
  }
  ranges = !scope?.root || blank ? [] : searchProse(scope.root, query, options);
  return ranges.length;
}

function paint(scope: Scope | undefined, current: number) {
  const source = scope?.source();
  if (source) source.show(current, false);
  else painter()?.paint(ranges, current >= 0 ? ranges[current] : null);
}

/** `from`: the bar is opening, or the user pressed one of its own controls
 *  (WebKit doesn't focus a clicked button, so focus alone can't tell). */
function reveal(id: string, current: number, from?: "opening" | "bar") {
  if (pendingReveal?.session === snapshot.session) return;
  const scope = scopes.get(id);
  if (!scope?.pane) return;
  const { pane, revealInScrollHost } = scope;
  const stop = revealInScrollHost ? outermostScrollHostOrPane(pane) : pane;
  // While the bar is opening or in use its row stays wholly visible beside the
  // match wherever the hosts can show both, at the cost of the match's margin;
  // where they can't, the match keeps the place it has without the row.
  const row = revealInScrollHost
    ? pane.querySelector(`[${FIND_BAR_ATTR}]`)?.parentElement
    : null;
  const inUse = row && (from || row.contains(document.activeElement));
  // With no match to give way to, a row in use comes back into view too.
  if (inUse && (from === "opening" || current < 0)) revealElement(row, stop);
  if (current < 0) return;
  const source = scope.source();
  if (source) {
    source.show(current, true);
    return;
  }
  revealRange(ranges[current], stop);
  if (inUse && !wholeInView(row)) revealRangeBeside(ranges[current], row, stop);
  scrollTextareaToMatch(ranges[current]);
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
  reveal(id, refocus ? -1 : snapshot.current, "opening");
  const focusSeq = pending?.focusSeq ?? snapshot.focusSeq + 1;
  if (focusSeq !== snapshot.focusSeq) set({ focusSeq });
}

/** Search again and make the first (or, for -1, the last) match current,
 *  counted from where a source says its reader is. */
function rerun(id: string, dir: 1 | -1, from?: "bar") {
  const scope = scopes.get(id);
  const count = search(scope);
  let current = -1;
  if (count > 0) {
    const at = scope?.source()?.start?.(dir) ?? -1;
    const inRange = Number.isInteger(at) && at >= 0 && at < count;
    current = inRange ? at : dir === 1 ? 0 : count - 1;
  }
  paint(scope, current);
  set({ count, current });
  reveal(id, current, from);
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

/** What a search root's observers watch: the open bar's re-count and a
 *  host's prose watch, both filtered by the records' relevance. */
export const CONTENT_WATCH: MutationObserverInit = {
  subtree: true,
  childList: true,
  characterData: true,
  attributeFilter: [...SKIP_RULE_ATTRS, ...IMAGE_SOURCE_ATTRS],
  attributeOldValue: true,
};

/** Whether a change under a search root can add or remove searchable prose:
 *  a change inside a prose body, a node added or removed that is or holds
 *  one, and the attributes the collector reads. */
export function proseMayMove(r: MutationRecord): boolean {
  if (r.type === "attributes") return attributeMatters(r);
  const at = r.target instanceof Element ? r.target : r.target.parentElement;
  if (at?.closest(FIND_PROSE_SELECTOR)) return true;
  if (r.type !== "childList") return false;
  for (const list of [r.addedNodes, r.removedNodes])
    for (const n of list)
      if (
        n instanceof Element &&
        (n.matches(FIND_PROSE_SELECTOR) ||
          n.querySelector(FIND_PROSE_SELECTOR) !== null)
      )
        return true;
  return false;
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
  observer.observe(root, CONTENT_WATCH);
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

/** Queues a re-count for a host whose source's text changed; nothing else
 *  re-counts one. Does nothing unless the bar is open on this scope. */
export function recountScope(id: string) {
  if (snapshot.openOn === id) queueRecount();
}

/** Runs a re-count still waiting for its frame: until it does, the change that
 *  queued it may have moved or collapsed every range. */
function settleRecount() {
  if (recountQueuedFor === snapshot.session) recount();
}

/**
 * Opens the bar on `id` (or re-focuses it when already open there) on the last
 * query: the match `rerun` picks for `dir` is current and, once the row
 * has mounted, revealed as the bar's Next reveals one: a match in view moves
 * only where showing the row moves it.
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
  const scope = scopes.get(id);
  observe(scope?.source() ? null : (scope?.root ?? null));
  rerun(id, dir ?? 1);
}

function closeBar(land: boolean, reason: CloseReason = "forced") {
  const id = snapshot.openOn;
  if (id === null) return;
  const scope = scopes.get(id);
  const pane = scope?.pane ?? null;
  const source = scope?.source();
  const bar = pane?.querySelector(`[${FIND_BAR_ATTR}]`);
  // A host arm that renders no row has already removed the bar, and the
  // focus it held with it: lost focus then counts as the bar's.
  const heldFocus = bar ? bar.contains(document.activeElement) : focusIsLost();
  // A landing on the match needs a range, which a source has none of.
  const landOnMatch =
    land && reason !== "forced" && !source
      ? (scope?.landOnMatch() ?? null)
      : null;
  if (landOnMatch) settleRecount();
  const shown = land && pane?.isConnected && isRendered(pane) ? pane : null;
  // Escape pressed in the pane but not in the bar leaves focus and caret where
  // they are, as one from the dialog around it does: only the bar's own Escape
  // and its close button land on the match.
  const at = document.activeElement;
  const stays =
    landOnMatch !== null &&
    reason === "escape" &&
    shown?.contains(at) &&
    !bar?.contains(at);
  const match = shown && !stays ? ranges[snapshot.current] : undefined;
  // Lands before the ranges go, since the reveal reads them: a match scrolled
  // away would otherwise be selected unseen. A landing that refused moves
  // nothing.
  const landed = match !== undefined && (landOnMatch?.(match) ?? false);
  if (landed) reveal(id, snapshot.current);
  disconnect();
  painter()?.clear();
  source?.clear();
  ranges = [];
  pendingReveal = null;
  const back = opener;
  opener = null;
  set({ openOn: null, count: 0, current: -1, session: {} });
  if (!shown || stays || landed) return;
  // A pane whose root must not take focus names where focus lands instead.
  const landing = scope?.landing() ?? shown;
  if (reason === "forced") {
    // The row unmounts in the commit this close schedules, so focus held in
    // the bar is about to be lost; focus anywhere else stays where it is.
    if (heldFocus) landInView(landing, scope?.revealInScrollHost, shown);
    return;
  }
  // An opener the reveal scrolled out of view would hold focus off screen, and
  // scrolling it back would move the reader off the match: the landing takes
  // focus instead. An opener that stopped being focusable (a temporary
  // tabindex removed on blur) refuses silently and falls through the same way.
  if (
    back instanceof HTMLElement &&
    back.isConnected &&
    isRendered(back) &&
    inView(back) &&
    focusTaken(back)
  )
    return;
  landInView(landing, scope?.revealInScrollHost, shown);
}

/** Focuses `el` without scrolling and ignores an Enter still held from the
 *  close button's press; whether it now holds focus. An element in an inert
 *  subtree is refused here, as a browser refuses it. */
function focusTaken(el: HTMLElement): boolean {
  return !el.closest("[inert]") && focusGuarded(el);
}

/** The landing while in view, else the first in view that takes focus among
 *  the scrolling hosts the reveal may have moved, nearest first (so a nested
 *  pane's own host wins over the column around it), else the landing anyway:
 *  this landing never scrolls, so focus goes to what is on screen. */
function landInView(
  landing: HTMLElement,
  revealInScrollHost: boolean | undefined,
  pane: HTMLElement,
) {
  if (inView(landing) && focusTaken(landing)) return;
  if (revealInScrollHost)
    for (const host of scrollHostsOf(pane))
      if (inView(host) && focusTaken(host)) return;
  focusTaken(landing);
}

/** Closes the bar wherever it is open. Where the host has a `landOnMatch`,
 *  Escape in the bar and the close button land on the current match, scrolling
 *  it into view, and Escape elsewhere in the pane moves nothing. With no match,
 *  or a landing that refuses, those two return focus as a host without
 *  `landOnMatch` does: to the opener while it is in view, else to what
 *  `landInView` picks. A forced close only takes focus the bar lost. */
export function close(reason: CloseReason) {
  closeBar(true, reason);
}

/** Escape in a control of the half that stands outside its pane: closes the bar
 *  open there and leaves the focus where it is. False = none is open. */
export function closeBeside(at: Element): boolean {
  const id = snapshot.openOn;
  if (id === null || !isInHalf(id, at) || !scopeAnswers(id)) return false;
  if (floatingLayerOpen(at)) return false;
  closeBar(false);
  return true;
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
  if (id !== null) rerun(id, 1, "bar");
}

/** `from` "bar": the press was on the bar's own button, wherever focus is.
 *  With no match there is nothing to step to, but a row in use still shows. */
export function step(dir: 1 | -1, from?: "bar") {
  const id = snapshot.openOn;
  if (id === null || !scopeAnswers(id)) return;
  settleRecount();
  if (snapshot.count === 0) {
    reveal(id, -1, from);
    return;
  }
  const current = stepIndex(snapshot.current, snapshot.count, dir);
  paint(scopes.get(id), current);
  set({ current });
  reveal(id, current, from);
}

/** Shows the current match again as the bar's Next would, without a step: for a
 *  host whose own layout change moved it. Does nothing unless the bar is open on
 *  this scope; with no match it only runs a waiting re-count. */
export function revealCurrent(id: string) {
  if (snapshot.openOn !== id) return;
  settleRecount();
  if (snapshot.current >= 0) reveal(id, snapshot.current, "bar");
}

/** Re-runs the search over changed content: keeps the current match where
 *  a source can tell which it is, else the ordinal, and never scrolls.
 *  Content with no body left keeps the bar open on no matches, so a body that
 *  returns a frame later is counted again. */
export function recount() {
  const id = snapshot.openOn;
  if (id === null) return;
  const scope = scopes.get(id);
  const count = search(scope);
  const was = snapshot.current;
  const asked = count > 0 && was >= 0;
  const now = asked ? scope?.source()?.carry?.(was) : undefined;
  const current = carryIndex(now ?? was, count);
  paint(scope, current);
  set({ count, current });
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
