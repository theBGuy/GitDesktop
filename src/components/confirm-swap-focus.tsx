import { type KeyboardEvent, type ReactNode, type Ref, useState } from "react";
import {
  SWAP_NODE_ATTR,
  successorCandidates,
  swapStopsOf,
} from "@/components/confirm-successors";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  outermostScrollHostOrPane,
  revealElement,
  wholeInView,
} from "@/features/find/find-dom";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { cn } from "@/lib/utils";

export type SwapFocusRef = (
  node: HTMLElement | null,
) => (() => void) | undefined;

/** Form-swap keys skip the successor marker: a row's Edit or Deliveries control
 *  must not outrank its Delete as where focus lands after a neighbor's delete. */
const FORM_SWAP_PREFIX = "form:";

/** The swap key a section's Add control shares with its create form's exits. */
export const NEW_FORM_SWAP_KEY = `${FORM_SWAP_PREFIX}new`;

/** The swap key a row's form opener shares with the exits of the view it
 *  opens; distinct from the row's own confirm key. */
export function rowFormSwapKey(
  kind: "edit" | "deliveries",
  id: string | number,
): string {
  return `${FORM_SWAP_PREFIX}${kind}:${id}`;
}

/** The swap key an inline form or detail view's exits leave under: the row
 *  control that opened it while that row is still listed, else the section's
 *  Add control, since a row deleted meanwhile leaves no claimant. */
export function formExitSwapKey(rowKey: string, listed: boolean): string {
  return listed ? rowKey : NEW_FORM_SWAP_KEY;
}

function onBody(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}

const FALLBACK_SELECTOR = "[data-confirm-fallback]";

/**
 * Marks the first descendant matching `selector` as a confirm-swap stop, for
 * triggers rendered by components that take no DOM props. Attach to the ROW;
 * it marks at attach time, so the trigger must render with the row.
 */
export function markSwapStop(selector: string) {
  return (node: HTMLElement | null) => {
    node?.querySelector(selector)?.setAttribute(SWAP_NODE_ATTR, "");
  };
}

/** Where focus goes when a leaving node took its row or container with it,
 *  captured at ref cleanup while the DOM still holds that node. */
interface Successors {
  row: Element | null;
  /** The rows before `row` in its section, nearest first. */
  before: Element[];
  section: Element | null;
  host: Element | null;
}

function successorsOf(node: Element): Successors {
  const row = node.closest("[data-confirm-row]");
  const section =
    node.closest("[data-confirm-section]") ?? row?.parentElement ?? null;
  const rows =
    row === null || section === null
      ? []
      : Array.from(section.querySelectorAll("[data-confirm-row]"));
  const at = row === null ? -1 : rows.indexOf(row);
  return {
    row,
    before: at > 0 ? rows.slice(0, at).reverse() : [],
    section,
    host: node.closest("[data-confirm-host]"),
  };
}

/** Room past a revealed landing's edge for the vendored Button's 1px focus
 *  ring; a landing already whole in view moves nothing at any margin. */
const LANDING_MARGIN = 2;

/** Shows a focus landing through every scroll host above it, each moving only
 *  as far as needed. Landings focus with `preventScroll`: native focus
 *  scrolling also moves overflow-hidden clip boxes and the window. */
export function revealFocusLanding(el: HTMLElement) {
  revealElement(el, outermostScrollHostOrPane(el), LANDING_MARGIN);
}

/** Each landed element's live held-Enter guard, removed by its release. */
const heldEnterGuards = new WeakMap<HTMLElement, () => void>();

/** Swallows an Enter still held from the press that moved focus to `el`, until a
 *  fresh key or a focusout. Listens on the parent to run before capture listeners
 *  on `el` (xterm's) but after the key trackers on the document and window. A key
 *  elsewhere under it also releases: removing `el` may fire no focusout. */
function guardHeldEnter(el: HTMLElement) {
  heldEnterGuards.get(el)?.();
  // Kept, so a release still finds it once `el` has been moved or removed.
  const host = el.parentElement ?? el;
  const onKeyDown = (e: globalThis.KeyboardEvent) => {
    const onEl = e.target instanceof Node && el.contains(e.target);
    if (!onEl || !e.repeat) release();
    else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const release = () => {
    host.removeEventListener("keydown", onKeyDown, true);
    el.removeEventListener("focusout", release);
    if (heldEnterGuards.get(el) === release) heldEnterGuards.delete(el);
  };
  host.addEventListener("keydown", onKeyDown, true);
  el.addEventListener("focusout", release);
  heldEnterGuards.set(el, release);
}

/**
 * THE way a programmatic landing focuses: focuses `el` without native scroll
 * (which also moves overflow-hidden clip boxes and the window), reveals it
 * through every scroll host above it, and ignores an Enter still held from the
 * press that caused the landing until `el` sees a fresh key. Returns whether
 * focus is on `el`: false when it is detached or can't take focus now.
 */
export function landFocus(el: Element | null | undefined): boolean {
  if (!focusGuarded(el)) return false;
  revealFocusLanding(el);
  return true;
}

/** landFocus without the reveal: focuses `el` with `preventScroll` and guards
 *  it against a held Enter. Returns whether focus is on `el`. */
export function focusGuarded(
  el: Element | null | undefined,
): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  el.focus({ preventScroll: true });
  if (document.activeElement !== el) return false;
  guardHeldEnter(el);
  return true;
}

/**
 * The step after a scroll this app makes in a view: when it left the focused
 * element inside `scope` (scope included) not wholly in view, focus moves to
 * `destination`, which the scroll just showed, so it is focused like
 * {@link landFocus} but not revealed (revealing a destination taller than the
 * column would undo the scroll). Without one, or when it can't take focus, the
 * focused element is revealed like a landing, through every scroll host above
 * it, since a column above `scope` can clip it too. `scope` only decides whose
 * focus this is: focus outside it, or wholly in view, is left alone.
 */
export function keepFocusInView(
  scope: Element | null | undefined,
  destination?: Element | null,
) {
  const active = scope?.ownerDocument.activeElement;
  if (!scope || !active || !scope.contains(active) || wholeInView(active))
    return;
  if (destination && focusGuarded(destination)) return;
  if (active instanceof HTMLElement) revealFocusLanding(active);
}

function focusSuccessor({ row, before, section, host }: Successors) {
  const sectionConnected = section?.isConnected ?? false;
  successorCandidates<Element>({
    rows:
      row === null || section === null
        ? []
        : Array.from(section.querySelectorAll("[data-confirm-row]")),
    before,
    connected: (el) => el.isConnected,
    stopsOf: swapStopsOf<Element>,
    sectionConnected,
    sectionFallbacks:
      section === null
        ? []
        : Array.from(section.querySelectorAll(FALLBACK_SELECTOR)),
    // A section that left with the node can't hold the landing, so the host's
    // own fallbacks stand in for it before the host itself.
    hostFallbacks:
      sectionConnected || host === null
        ? []
        : Array.from(host.querySelectorAll(FALLBACK_SELECTOR)),
    host,
  }).some(landFocus);
}

/**
 * The successor landing for a row that may leave while focus is away from it
 * (a prompt holds it): captures from `node` now, as a swap ref's cleanup does,
 * and the returned call lands in the same order, so a row a refetch drops lands
 * where a confirmed delete of it would, the host included once its section left.
 */
export function captureSuccessorLanding(node: Element): () => void {
  const successors = successorsOf(node);
  return () => focusSuccessor(successors);
}

/** The `onKeyDown` of a dialog opener that Base UI returns focus to on close:
 *  an auto-repeated Enter is one still held from the press that closed the
 *  dialog, so it must not reopen it (preventing the keydown cancels a button's
 *  Enter click). A landing this app makes goes through {@link landFocus}. */
export function ignoreHeldEnter(e: KeyboardEvent) {
  if (e.key === "Enter" && e.repeat) e.preventDefault();
}

function createConfirmSwapFocus() {
  let armed: string | number | null = null;
  // A node whose focus went nowhere (natively disabled under focus) dropped it
  // to <body> with no landing, and still owns it until it leaves.
  let stranded: HTMLElement | null = null;
  const refs = new Map<string | number, SwapFocusRef>();
  return (key: string | number = ""): SwapFocusRef => {
    let ref = refs.get(key);
    if (ref === undefined) {
      const marked = !String(key).startsWith(FORM_SWAP_PREFIX);
      ref = (node) => {
        if (node === null) return;
        if (marked) node.setAttribute(SWAP_NODE_ATTR, "");
        if (armed === key) {
          armed = null;
          if (onBody()) landFocus(node);
        }
        const onFocusOut = (e: FocusEvent) => {
          if (e.relatedTarget === null) stranded = node;
        };
        // A window blur also leaves with no target, but focus comes back here.
        const onFocusIn = () => {
          if (stranded === node) stranded = null;
        };
        node.addEventListener("focusout", onFocusOut);
        node.addEventListener("focusin", onFocusIn);
        // Ref cleanup runs before React removes the node, while focus and the
        // node's neighbors are still readable. A swap claims within its own
        // commit, so a leave still unclaimed at the microtask took its row or
        // container along. A microtask, not an rAF: it runs ahead of Base UI's
        // focusout fallback to the popup, which an rAF loses to.
        return () => {
          node.removeEventListener("focusout", onFocusOut);
          node.removeEventListener("focusin", onFocusIn);
          if (marked) node.removeAttribute(SWAP_NODE_ATTR);
          const owned =
            node.contains(document.activeElement) ||
            (stranded === node && onBody());
          if (stranded === node) stranded = null;
          if (!owned) return;
          armed = key;
          const successors = successorsOf(node);
          queueMicrotask(() => {
            if (armed !== key) return;
            armed = null;
            if (onBody()) focusSuccessor(successors);
          });
        };
      };
      refs.set(key, ref);
    }
    return ref;
  };
}

/**
 * Keeps focus across a `confirming ? <InlineConfirm/> : <trigger/>` swap: pass
 * the same `swapFocus(key)` as the trigger's `ref` and InlineConfirm's
 * `swapFocusRef`, keyed per row when one hook serves a list. Moves focus only
 * when the leaving side held it (or had dropped it to `<body>`, unclaimed) and
 * focus still sits on `<body>`, inside the swap's own commit — ahead of Base
 * UI's dialog fallback — so a pointer user who clicked elsewhere is never
 * pulled back.
 *
 * A leave nothing claims (its row or container left too) lands on a successor,
 * found from DOM markers: the next `data-confirm-row`'s swap control (the row
 * itself first when it carries `data-confirm-swap`), else the previous one's
 * (rows without one are skipped), else the first focusable
 * `data-confirm-fallback` in the `data-confirm-section`, else, when that
 * section left too, one in the `data-confirm-host`, else the list or form
 * host. Mark the row root, the section root, and its fallback controls.
 *
 * An inline form that renders INSTEAD of its list has no successor to find, so
 * it hands off by key: the hook lives in the component owning the swap, and the
 * opening control (Add under {@link NEW_FORM_SWAP_KEY}, a row's Edit under
 * {@link rowFormSwapKey}) shares one `swapFocus(key)` with every exit of the
 * view it opens, which leave under {@link formExitSwapKey}.
 */
export function useConfirmSwapFocus() {
  const [swapFocus] = useState(createConfirmSwapFocus);
  return swapFocus;
}

/**
 * The confirm half of an inline confirm-delete affordance: a `Cancel` button and
 * a (usually destructive) action button with a pending spinner, optionally
 * preceded by a prompt. The parent owns the `confirming` state and renders this in
 * the confirming branch in place of its normal trigger — so the reset-on-cancel /
 * on-success and the row layout stay with the parent, but the repeated button
 * markup lives in one place.
 */
export function InlineConfirm({
  prompt,
  promptClassName,
  cancelLabel = "Cancel",
  cancelVariant = "ghost",
  actLabel,
  actVariant = "destructive",
  size = "sm",
  pending = false,
  heldReason,
  swapFocusRef,
  onCancel,
  onAct,
}: {
  prompt?: ReactNode;
  /** e.g. `mr-auto` to push the buttons to the right in a footer layout. */
  promptClassName?: string;
  cancelLabel?: ReactNode;
  cancelVariant?: "ghost" | "outline";
  actLabel: ReactNode;
  actVariant?: "destructive" | "default";
  /** Both buttons' size. */
  size?: "sm" | "xs";
  pending?: boolean;
  /** Why the act button is held, as its hover text and accessible description.
   *  Unset leaves it held only while `pending`. */
  heldReason?: string;
  /** The `useConfirmSwapFocus` ref this confirm swaps with its trigger under. */
  swapFocusRef?: Ref<HTMLButtonElement>;
  onCancel: () => void;
  onAct: () => void;
}) {
  return (
    <>
      {prompt != null && (
        <span className={cn("text-muted-foreground", promptClassName)}>
          {prompt}
        </span>
      )}
      {/* Both buttons report a leave; Cancel attaches first in tree order, so
          it is the one that claims an incoming hand-off. */}
      <Button
        ref={swapFocusRef}
        size={size}
        variant={cancelVariant}
        onClick={onCancel}
      >
        {cancelLabel}
      </Button>
      {/* One node whether or not a reason holds it, so a focused act button
          survives the reason coming and going. Pending holds by reason too,
          so the press keeps focus through the write instead of dropping it. */}
      <DisabledReasonButton
        ref={swapFocusRef}
        size={size}
        variant={actVariant}
        disabled={pending || heldReason !== undefined}
        reason={heldReason ?? (pending ? ACT_PENDING_REASON : undefined)}
        onClick={onAct}
      >
        {pending && <Spinner data-icon="inline-start" />}
        {actLabel}
      </DisabledReasonButton>
    </>
  );
}
