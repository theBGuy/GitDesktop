import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
  FunnelIcon,
  TreeViewIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type AriaRole,
  createContext,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { usePanelActive } from "@/components/panel-portal";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import type { DetailRailFilter } from "@/components/use-file-list-filter";
import { revealElement } from "@/features/find/find-dom";
import { useFindFromFilter } from "@/features/find/use-find-scope";
import {
  CLAIM_HOLD_SELECTOR,
  DIALOG_CLAIM_MS,
  focusIsLost,
} from "@/lib/focus-lost";
import {
  eventToBinding,
  firesInEditable,
  hasChordModifier,
  hasModifier,
  isEditableTarget,
  isTypeaheadKey,
  isTypeaheadTarget,
} from "@/lib/hotkeys/binding";
import {
  useEffectiveBindings,
  useHotkeyAction,
  useOwnsChord,
} from "@/lib/hotkeys/hotkeys";
import type { AppSettings } from "@/lib/settings/api";
import {
  type FileListViewMode,
  useToggleFileListViewMode,
} from "@/lib/settings/file-list-view-mode";
import {
  settingsKeys,
  useSettings,
  useSettingsFieldWriter,
} from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";
import { useContainerWidth } from "@/lib/use-container-width";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";

// Below this the surrounding pane can't hold the 288px rail plus a diff wide
// enough to read, so the rail is forced to its strip whatever the preference,
// and opening it there stacks it above the diff.
const RAIL_MIN_CONTAINER_PX = 512;

const TREE_TOGGLE_TITLES: Record<FileListViewMode, string> = {
  tree: "Show files as a flat list",
  list: "Group files by directory",
};

/** The caret points where the list goes: sideways beside the diff, down and up
 *  where it opens above it. */
const CARET_GLYPHS: Record<
  "side" | "stack",
  { closed: typeof CaretRightIcon; open: typeof CaretRightIcon }
> = {
  side: { closed: CaretRightIcon, open: CaretLeftIcon },
  stack: { closed: CaretDownIcon, open: CaretUpIcon },
};

/** The nearest popup at or above `el` that does not contain `rail`: a rail
 *  inside a dialog (the stashes dialog) is not waiting on its own dialog. */
function popupOutside(el: Element, rail: Element): Element | null {
  let popup = el.closest(CLAIM_HOLD_SELECTOR);
  while (popup !== null && popup.contains(rail))
    popup = popup.parentElement?.closest(CLAIM_HOLD_SELECTOR) ?? null;
  return popup;
}

/** A tree flip this rail issued while it held focus: `origin` is the rail node
 *  focus sat on or left from. Live while `performance.now() < until`, or while
 *  its landing waits out a popup (`waiting`). */
interface FlipArm {
  to: FileListViewMode;
  origin: Element;
  until: number;
  waiting: boolean;
}

// Names the landmark when the caller's own label belongs to a list role nested
// inside it — one name per element, or landmark navigation announces it twice.
const LANDMARK_LABEL = "File list";

// A filter rail's strip box, shared by both branches so the caret keeps one
// vertical position as the rail toggles: the diff path row's `py-1.5` around an
// `h-7` line (41px with the expanded strip's border).
const FILTER_BOX_Y = "py-1.5";

// The scope of a filter rail that unmounted this commit with its field focused,
// for a same-scope rail mounting in that commit (an agent session's two views
// swap in one slot) to take the field over. Written and read only in layout
// effects; a microtask clears it, so an <Activity> hide (no same-scope rail
// shows in that commit) leaves nothing for a later show.
let fieldHandoff: string | null = null;

// Width of the row the rail sits in; `null` until measured, and outside a
// DetailRailRow. Unknown reads as "wide" so the rail never flashes collapsed.
const RailWidthContext = createContext<number | null>(null);

/** Whether a row this wide is too narrow for a rail beside the diff. */
function isNarrowRow(width: number | null): boolean {
  return width !== null && width < RAIL_MIN_CONTAINER_PX;
}

// A narrow row's local "list is open", never persisted. The row owns it, so its
// own layout and the rail's change in one commit. Outside a row it stays closed.
const RailTransientOpenContext = createContext<{
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
}>({ open: false, setOpen: () => undefined });

// The row's slot for its filter rail's "focus the filter"; null outside a row.
const RailFocusFilterContext = createContext<Dispatch<
  SetStateAction<(() => void) | null>
> | null>(null);

/** The file noun the counts share; it follows the list's TOTAL, never the
 *  match count. */
function fileNoun(n: number): string {
  return n === 1 ? "1 file" : `${n} files`;
}

/** The open file's row, else (tree mode) the collapsed folder row hiding it. */
function openRowSelector(filter: DetailRailFilter | undefined): string | null {
  const path = filter?.openRowPath;
  if (path) return `[data-path="${CSS.escape(path)}"]`;
  const dir = filter?.tree?.openRowDir ?? null;
  return dir === null ? null : `[data-tree-dir="${CSS.escape(dir)}"]`;
}

/**
 * The rail + detail row. Measures itself so `DetailRail` can decide whether the
 * pane has room for the file list — the measurement has to live on the row, not
 * the rail, since the rail's own width is the thing being decided.
 *
 * Narrow with its list open, the row turns into a column. The rail must be the
 * row's `<aside>` and come first in DOM order; while stacked, every other child
 * gets a zero minimum height, or its content would push it past the row.
 */
export function DetailRailRow({ children }: { children: ReactNode }) {
  const [measureRef, width] = useContainerWidth<HTMLDivElement>();
  const [open, setOpen] = useState(false);
  const narrow = isNarrowRow(width);
  // Guarded state-during-render reset, the idiom of ui/dialog.tsx and
  // confirm-dialog-host.tsx: the open state must be gone before the row can
  // narrow again, or the list would come back open.
  if (!narrow && open) setOpen(false);
  const stacked = narrow && open;
  // State, not a ref: the row's tab stop follows whether a filter rail is in it.
  const [focusFilter, setFocusFilter] = useState<(() => void) | null>(null);
  const bindings = useEffectiveBindings();
  const binding = bindings.get("focus-filter") ?? null;
  const ownsChord = useOwnsChord();
  // Focus anywhere in the row (rail or diff) sends the filter shortcut to this
  // rail's field, under the global listener's guards (a subset of what it would
  // dispatch, so a key a child already consumed stays that child's); the
  // listener then skips the prevented event. A chord several actions share
  // belongs to its first holder, as in the listener.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (focusFilter === null || binding === null || e.repeat) return;
    if (e.defaultPrevented) return;
    // React bubbles through portals: a dialog a row action opened is not the row.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target))
      return;
    if (eventToBinding(e) !== binding) return;
    if (!ownsChord("focus-filter", binding)) return;
    if (isEditableTarget(e.target) && !firesInEditable(binding)) return;
    if (
      !hasModifier(binding) &&
      isTypeaheadKey(binding) &&
      isTypeaheadTarget(e.target)
    )
      return;
    e.preventDefault();
    focusFilter();
  };
  return (
    <div
      ref={measureRef}
      // Focusable only around a filter rail: a click on plain diff text then
      // leaves focus inside the row, where the shortcut is answered.
      tabIndex={focusFilter ? -1 : undefined}
      // Nothing here may change the row's own width: it decides `narrow`, so a
      // width that moved with the layout would oscillate at the threshold. In a
      // parent that is itself a row, `min-w-0` stops a long path widening it.
      className={cn(
        "flex min-h-0 flex-1",
        stacked && "min-w-0 flex-col [&>:not(aside)]:min-h-0",
        focusFilter && "outline-none",
      )}
      onKeyDown={onKeyDown}
    >
      <RailWidthContext value={width}>
        <RailTransientOpenContext value={{ open, setOpen }}>
          <RailFocusFilterContext value={setFocusFilter}>
            {children}
          </RailFocusFilterContext>
        </RailTransientOpenContext>
      </RailWidthContext>
    </div>
  );
}

// The tab-wide `focus-filter` answer. Mounted only when claimed: a registered
// but disabled handler still makes the window listener swallow the chord. Under
// an open modal it answers only from inside that modal (dispatchShortcut), so a
// rail behind one never expands or takes focus.
function FocusFilterClaim({ run }: { run: () => void }) {
  useHotkeyAction("focus-filter", run, usePanelActive());
  return null;
}

/**
 * The collapsible file-list rail shared by the diff detail views. Two state
 * layers: the persisted `diffFileListCollapsed` preference governs while the
 * row has room, and a narrow row forces the strip. An explicit expand there is
 * local, never written back, stacks the list above the diff, and drops when the
 * row regains room. A `filter` puts its field in the strip, outside the
 * caller's role element.
 */
export function DetailRail({
  ariaLabel,
  className,
  role,
  filter,
  children,
}: {
  ariaLabel: string;
  className?: string;
  role?: AriaRole;
  /** The file filter, from `useFileListFilter`. Absent: no field, no rescue. */
  filter?: DetailRailFilter;
  children: ReactNode;
}) {
  const rowWidth = useContext(RailWidthContext);
  const { open: transientOpen, setOpen: setTransientOpen } = useContext(
    RailTransientOpenContext,
  );
  const registerFocusFilter = useContext(RailFocusFilterContext);
  const settings = useSettings();
  // A failed write that restores kills a field claim: no later expand is the
  // one the claim waited for. The callbacks read refs and an effect event
  // declared below, so each stays an arrow.
  const flipCollapsed = useSettingsFieldWriter("diffFileListCollapsed", {
    onRestore: (restored) => {
      fieldClaim.current = null;
      rollbackCollapsePref(restored);
    },
    onError: toastError,
  });
  const queryClient = useQueryClient();
  const panelActive = usePanelActive();
  const findFromFilter = useFindFromFilter();
  const railRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The expanded-ness a focus-carrying toggle asked for, or null when nothing is
  // pending: each branch renders a different button node, so without the move
  // focus drops to <body>. Armed on a committed flip, and on a rejected write's
  // rollback only while the rail holds focus AND the row is still wide (a narrow
  // rollback can't produce the transition the arm waits for). Every `expanded`
  // or `narrow` commit consumes the arm, so it can't linger to fire on a later
  // width crossing, pulling focus into a rail the user never touched.
  const refocus = useRef<boolean | null>(null);
  // "Focus the field once the expanding commit renders it": its own slot, never
  // a second meaning of `refocus`. Armed only by a "focus the filter" pressed
  // while the rail is collapsed (a persisted flip, or a narrow row's transient
  // expand); cleared by the caret, a failed write's restore and the
  // hide/unmount cleanup; consumed by the same commits as `refocus`.
  // It holds the element focused at the press, and the field takes focus only
  // from that element or from <body> (the expansion removed it): a focus move
  // made before the expanding commit is the user's, and stays.
  const fieldClaim = useRef<Element | null>(null);
  // The last node inside the rail that took focus, for the rescue effect.
  const heldNode = useRef<HTMLElement | null>(null);
  const wasActive = useRef(filter?.active ?? false);
  const treeToggleRef = useRef<HTMLButtonElement>(null);
  // Armed by this rail's own tree flip while it held focus, consumed by the
  // commit that renders the flipped mode; see the landing effect.
  const flipArm = useRef<FlipArm | null>(null);
  const flipFrame = useRef<number | null>(null);
  // The popup that took focus from a rail node, and that node: a flip can run
  // while a menu or popover still holds focus, or a palette with no opener to
  // hand focus back to.
  const tookBy = useRef<{ popup: Element; node: HTMLElement } | null>(null);
  const toggleMode = useToggleFileListViewMode();
  const treeMode = filter?.tree?.mode;

  const narrow = isNarrowRow(rowWidth);
  const expanded = narrow
    ? transientOpen
    : !settings.data?.diffFileListCollapsed;
  const stacked = narrow && expanded;
  const caretGlyphs = CARET_GLYPHS[narrow ? "stack" : "side"];

  // Rejected-write rollback as an effect event so `narrow` is read at rejection
  // time, not capture time: a rollback landing while the row is narrow can't
  // transition `expanded` (the strip is width-forced), so arming there would
  // leave a live arm for a later width crossing to fire as a focus steal.
  // Re-armed for the rollback's own commit, only while the rail still holds
  // focus — a user who has moved on must not have it stolen back.
  const rollbackCollapsePref = useEffectEvent((restoredCollapsed: boolean) => {
    refocus.current =
      !narrow && railRef.current?.contains(document.activeElement)
        ? !restoredCollapsed
        : null;
  });

  // The persisted flip, shared by the caret and "focus the filter". The helper
  // patches the cache before persisting, so the rail flips in this commit and
  // the focus move lands on the button that replaced the one focus was on. A
  // false return means no settings are cached or the cache already holds this
  // flip. In the latter case, only the caller's focus arm can remain pending
  // for that commit.
  const flipCollapsePref = (held: boolean) => {
    const current = settings.data;
    if (!current) return;
    refocus.current = held ? current.diffFileListCollapsed : null;
    flipCollapsed(!current.diffFileListCollapsed);
  };

  const toggle = () => {
    const held = Boolean(railRef.current?.contains(document.activeElement));
    refocus.current = null;
    fieldClaim.current = null;
    if (narrow) {
      refocus.current = held ? !transientOpen : null;
      setTransientOpen((prev) => !prev);
      return;
    }
    flipCollapsePref(held);
  };
  // Only the visible tab's rail answers the action: <Activity> keeps hidden
  // panels mounted, and its effect teardown is deferred.
  useHotkeyAction("toggle-diff-file-list", toggle, panelActive);

  // The toggle's press and the action, one handler: the open file is pinned
  // before the re-order, and focus is armed to land only for a rail that held
  // it (directly, or through the popup that took it from a rail node).
  const toggleTree = () => {
    const tree = filter?.tree;
    if (tree === undefined) return;
    // Before the settings load the flip is a no-op, so nothing is pinned either.
    if (queryClient.getQueryData(settingsKeys.settings) === undefined) return;
    const active = document.activeElement;
    const took = tookBy.current;
    let origin: Element | null = null;
    if (active !== null && railRef.current?.contains(active)) origin = active;
    else if (
      active !== null &&
      took !== null &&
      took.popup.isConnected &&
      took.popup.contains(active)
    )
      origin = took.node;
    tree.pinOpen();
    const to = toggleMode();
    if (to === null) return;
    if (flipFrame.current !== null) cancelAnimationFrame(flipFrame.current);
    flipFrame.current = null;
    flipArm.current =
      origin === null
        ? null
        : {
            to,
            origin,
            until: performance.now() + DIALOG_CLAIM_MS,
            waiting: false,
          };
  };
  useHotkeyAction(
    "toggle-file-list-tree",
    toggleTree,
    panelActive && filter?.tree !== undefined && settings.data !== undefined,
  );

  // Expanded: focus and select the field (a second press re-selects). Collapsed:
  // expand the way the caret would, and let the expanding commit focus it.
  const focusFilter = () => {
    if (expanded) {
      fieldRef.current?.focus();
      fieldRef.current?.select();
      return;
    }
    fieldClaim.current = document.activeElement ?? document.body;
    if (narrow) setTransientOpen(true);
    else flipCollapsePref(false);
  };
  const focusFilterRef = useLatestRef(focusFilter);
  // The filter records an open path only while the rail reports itself
  // mounted, even when collapsed. A state setter, so this runs on mount,
  // unmount and an <Activity> hide or show.
  const reportShown = filter?.reportShown;
  useLayoutEffect(() => {
    if (reportShown === undefined) return;
    reportShown(true);
    return () => reportShown(false);
  }, [reportShown]);
  const hasFilter = filter !== undefined;
  useLayoutEffect(() => {
    if (!hasFilter || registerFocusFilter === null) return;
    // An updater returning the function: a bare function argument would run.
    registerFocusFilter(() => () => focusFilterRef.current());
    return () => registerFocusFilter(null);
  }, [hasFilter, registerFocusFilter]);

  // Rides the commit that actually renders the new branch — a frame scheduled
  // from the handler could still beat react-query's notify-batched re-render.
  // `narrow` is a trigger, not a read: a ResizeObserver width update can batch
  // with the flip, leaving `expanded` still, and an arm left unconsumed there
  // would fire on the next widening instead.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `narrow` is the trigger — a width crossing must consume a pending arm even when `expanded` holds still.
  useLayoutEffect(() => {
    const claimed = fieldClaim.current;
    const pending = refocus.current;
    fieldClaim.current = null;
    refocus.current = null;
    if (claimed !== null && expanded) {
      const active = document.activeElement;
      if (active === document.body || active === claimed) {
        fieldRef.current?.focus();
        fieldRef.current?.select();
      }
      return;
    }
    if (pending === null) return;
    if (pending === expanded) toggleRef.current?.focus();
  }, [expanded, narrow]);

  // A hide or unmount drops what a later show would otherwise replay: effect
  // setups re-run on an <Activity> show. No other effect here may clear these
  // in its cleanup, which runs before that effect's next setup. The cleanup
  // runs before React removes the rail's DOM, so the field is still focused
  // then; the setup takes a same-scope handoff only when focus fell to <body>.
  const handoffScope = useLatestRef(filter?.scope ?? null);
  useLayoutEffect(() => {
    const scope = handoffScope.current;
    if (scope !== null && fieldHandoff === scope) {
      fieldHandoff = null;
      if (document.activeElement === document.body) {
        const field = fieldRef.current;
        if (field) {
          field.focus();
          field.setSelectionRange(field.value.length, field.value.length);
        } else toggleRef.current?.focus();
      }
    }
    return () => {
      fieldClaim.current = null;
      heldNode.current = null;
      flipArm.current = null;
      tookBy.current = null;
      if (flipFrame.current !== null) cancelAnimationFrame(flipFrame.current);
      flipFrame.current = null;
      const leaving = handoffScope.current;
      const field = fieldRef.current;
      if (
        leaving === null ||
        field === null ||
        document.activeElement !== field
      )
        return;
      fieldHandoff = leaving;
      queueMicrotask(() => {
        fieldHandoff = null;
      });
    };
  }, []);

  // What the stacked reveal below last revealed for; null: nothing yet.
  const revealedFor = useRef<string | null>(null);

  // Turning the filter off by any route brings the open row back into view;
  // change-only, so a mount or an <Activity> re-show scrolls nothing. Stacked,
  // the effect below reveals it: scrollIntoView would move outer columns too.
  useLayoutEffect(() => {
    const active = filter?.active ?? false;
    if (wasActive.current === active) return;
    wasActive.current = active;
    if (active) return;
    if (stacked) {
      revealedFor.current = null;
      return;
    }
    const selector = openRowSelector(filter);
    if (selector === null) return;
    listRef.current
      ?.querySelector<HTMLElement>(selector)
      ?.scrollIntoView({ block: "nearest" });
  });

  // Stacked, the open row is revealed in the list box alone when this key changes,
  // never when folding swaps the row. A clear resets it, since the row may have
  // matched all along. Unsettled rows can be another entity's: they are revealed
  // once, only from null (just opened or cleared), then the settled key reveals.
  const openRow = stacked ? openRowSelector(filter) : null;
  const unsettled = filter?.settled === false;
  let revealKey: string | null = null;
  if (openRow !== null)
    revealKey = unsettled
      ? "unsettled"
      : JSON.stringify([filter?.tree?.mode, filter?.entity, filter?.openPath]);
  useLayoutEffect(() => {
    if (revealedFor.current === revealKey) return;
    if (stacked && unsettled && revealedFor.current !== null) return;
    revealedFor.current = revealKey;
    const list = listRef.current;
    if (openRow === null || list === null) return;
    const row = list.querySelector(openRow);
    if (row) revealElement(row, list, 0);
  });

  // After this rail's own tree flip, in the commit that renders it and then once
  // a frame while a popup outside the rail holds focus (a menu or popover that
  // held it at dispatch, or a palette with no opener to hand focus back to; one
  // that has it hands focus back before it dispatches): lost focus, or focus
  // parked on a popup containing the rail, lands on the tree toggle; focus
  // elsewhere in the rail stays (a row that kept focus scrolls into view), and
  // focus outside the rail goes to the toggle only once `origin` is gone (Base
  // UI handed it to an earlier popup's opener). Each frame that sees such a
  // popup hold focus re-arms DIALOG_CLAIM_MS, so the bound runs from the last of
  // them, since a menu or dialog stays open as long as the user keeps it; a
  // frame delayed past the bound as the popup closes ends the arm unlanded.
  // Declared before the removal rescue, which stands down while the arm is live;
  // a waiting arm stays live until its frame loop ends it.
  const flipLive = () => {
    const arm = flipArm.current;
    if (arm === null) return false;
    if (arm.waiting || performance.now() < arm.until) return true;
    flipArm.current = null;
    return false;
  };
  useLayoutEffect(() => {
    const arm = flipArm.current;
    if (arm === null || !flipLive() || arm.waiting) return;
    if (arm.to !== treeMode) {
      // The write patched the cache before persisting. If the cache no longer
      // holds the target (a failed write's restore, another window's value or
      // no cached settings), end the arm so the removal rescue below can
      // handle this commit.
      const cached = queryClient.getQueryData<AppSettings>(
        settingsKeys.settings,
      );
      if (cached?.fileListViewMode !== arm.to) flipArm.current = null;
      return;
    }
    arm.until = performance.now() + DIALOG_CLAIM_MS;
    const classify = (): "wait" | "end" => {
      const toggleEl = treeToggleRef.current;
      const rail = railRef.current;
      if (!toggleEl || !rail) return "end";
      const active = document.activeElement;
      const popupHeld =
        active !== null &&
        !focusIsLost() &&
        popupOutside(active, rail) !== null;
      if (popupHeld) {
        arm.until = performance.now() + DIALOG_CLAIM_MS;
        return "wait";
      }
      if (performance.now() >= arm.until) return "end";
      if (
        focusIsLost() ||
        (active !== null &&
          active.matches(CLAIM_HOLD_SELECTOR) &&
          active.contains(rail))
      ) {
        toggleEl.focus();
        return "end";
      }
      if (active === null) return "end";
      if (rail.contains(active)) {
        if (listRef.current?.contains(active))
          active.scrollIntoView({ block: "nearest" });
        return "end";
      }
      if (!arm.origin.isConnected) toggleEl.focus();
      return "end";
    };
    const run = () => {
      flipFrame.current = null;
      if (flipArm.current !== arm) return;
      if (classify() === "wait") {
        arm.waiting = true;
        flipFrame.current = requestAnimationFrame(run);
      } else flipArm.current = null;
    };
    run();
  });

  // A zero-file list keeps the caller's own list area: nothing is hidden there.
  const nothingMatches =
    filter !== undefined &&
    filter.active &&
    filter.matchCount === 0 &&
    filter.totalCount > 0;

  // A focused node the rail removed (a row the list dropped, the field on a
  // width collapse) or hid inside the list while nothing matches lands on the
  // field, else the caret. Only from <body> or that hidden node: a row action's
  // portalled menu or dialog keeps focus. Runs after the arm above.
  useLayoutEffect(() => {
    // This rail's own flip lands its focus through the effect above.
    if (flipLive()) return;
    const node = heldNode.current;
    if (node === null) return;
    const hidden = node.isConnected;
    if (hidden && !(nothingMatches && listRef.current?.contains(node))) return;
    heldNode.current = null;
    const active = document.activeElement;
    if (
      !filter ||
      !panelActive ||
      (active !== document.body && !(hidden && active === node))
    )
      return;
    (fieldRef.current ?? toggleRef.current)?.focus();
  });

  const focusCapture = filter
    ? {
        onFocusCapture: (e: FocusEvent<HTMLElement>) => {
          // React bubbles focus through portals: a row action's menu or dialog
          // is not the rail.
          if (e.currentTarget.contains(e.target)) {
            heldNode.current = e.target;
            tookBy.current = null;
          }
        },
        onBlurCapture: (e: FocusEvent<HTMLElement>) => {
          const to = e.relatedTarget;
          if (e.currentTarget.contains(e.target) && to instanceof Element) {
            const popup = popupOutside(to, e.currentTarget);
            if (popup !== null) tookBy.current = { popup, node: e.target };
          }
          // A window deactivation blurs a node that stays the active element;
          // only a real focus move (the node no longer active) releases it.
          if (
            e.target === heldNode.current &&
            e.target.isConnected &&
            document.activeElement !== e.target
          )
            heldNode.current = null;
        },
      }
    : {};
  const claim = filter?.claimFocusFilter ? (
    <FocusFilterClaim run={focusFilter} />
  ) : null;

  if (!expanded) {
    const caretBox = (
      <div className="flex h-7 shrink-0 items-center">
        <Button
          ref={toggleRef}
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-expanded="false"
          aria-label="Expand file list"
          title="Expand file list"
          onClick={toggle}
        >
          <caretGlyphs.closed />
        </Button>
      </div>
    );
    const funnelLabel = filter
      ? `Show the file list (filter applied: ${filter.matchCount} of ${fileNoun(filter.totalCount)})`
      : "";
    return (
      <aside
        ref={railRef}
        aria-label={role ? LANDMARK_LABEL : ariaLabel}
        className={cn(
          "flex w-7 shrink-0 flex-col items-center border-r",
          className,
        )}
        {...focusCapture}
      >
        {claim}
        {/* Same box as the expanded header strip, so the button doesn't shift
            vertically as the rail toggles. */}
        {filter ? (
          <div className={cn("shrink-0", FILTER_BOX_Y)}>{caretBox}</div>
        ) : (
          caretBox
        )}
        {filter?.active ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={funnelLabel}
            title={funnelLabel}
            onClick={focusFilter}
          >
            <FunnelIcon weight="fill" className="text-primary" />
          </Button>
        ) : null}
      </aside>
    );
  }

  const collapseCaret = (
    <Button
      ref={toggleRef}
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-expanded="true"
      aria-label="Collapse file list"
      title="Collapse file list"
      onClick={toggle}
    >
      <caretGlyphs.open />
    </Button>
  );
  // The x and the empty state's button unmount as the text empties, so focus
  // moves to the field (the same node throughout) in the same handler.
  const clearFilter = () => {
    filter?.setText("");
    fieldRef.current?.focus();
  };
  const focusRow = (path: string) =>
    listRef.current
      ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)
      ?.focus();
  const onFieldKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Bound chords (Go back's Alt+arrow) reach the window listener untouched.
    if (!filter || hasChordModifier(e)) return;
    if (e.key === "Enter") {
      // A held Enter that activated the x, `Clear filter` or the funnel repeats
      // into the field once they move focus here; a repeat picks nothing. An
      // unsettled list is another identity's placeholder: no key picks from it.
      if (
        e.nativeEvent.isComposing ||
        e.repeat ||
        !filter.settled ||
        filter.firstPath === null
      )
        return;
      e.preventDefault();
      filter.onPick(filter.firstPath);
      focusRow(filter.firstPath);
      return;
    }
    if (e.key === "ArrowDown") {
      // Shift+Arrow Down extends the text selection. While composing, WebKit
      // sends the real key, and Down walks the IME's candidates.
      if (e.shiftKey || e.nativeEvent.isComposing) return;
      // The open file is hidden under a collapsed folder: land on that folder
      // row and pick nothing.
      const hiddenDir =
        filter.openRowPath === null ? (filter.tree?.openRowDir ?? null) : null;
      if (hiddenDir !== null) {
        e.preventDefault();
        listRef.current
          ?.querySelector<HTMLElement>(
            `[data-tree-dir="${CSS.escape(hiddenDir)}"]`,
          )
          ?.focus();
        return;
      }
      const path =
        filter.openRowPath ?? (filter.settled ? filter.firstPath : null);
      if (path === null) return;
      e.preventDefault();
      if (filter.openRowPath === null) filter.onPick(path);
      focusRow(path);
      return;
    }
    if (e.key === "Escape") {
      // An empty field leaves Escape to whatever owns it next; while composing
      // it cancels the composition, not the filter. A held Escape's repeats are
      // swallowed whatever the text, so one hold never clears and then closes.
      if (e.nativeEvent.isComposing) return;
      if (e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (filter.text === "") return;
      e.preventDefault();
      e.stopPropagation();
      filter.setText("");
    }
  };

  return (
    <aside
      ref={railRef}
      aria-label={role ? LANDMARK_LABEL : ariaLabel}
      data-rail-stacked={stacked ? "" : undefined}
      // Stacked, the cap's floor covers the filter strip and one file row.
      className={cn(
        "flex shrink-0 flex-col",
        stacked ? "max-h-[max(40%,4.5rem)] border-b" : "w-72 border-r",
        className,
      )}
      {...focusCapture}
    >
      {claim}
      {filter ? (
        // `pl-1` + the group's border + the input's `pl-[7px]` put the field's
        // text column on the rows' 12px inset; `pr-0.5` keeps the caret put.
        <div
          className={cn(
            "flex shrink-0 items-center gap-1 border-b pl-1 pr-0.5",
            FILTER_BOX_Y,
          )}
        >
          {/* The field's own handler leaves chorded presses alone, so the
              filter chord pressed again here reaches find. */}
          <InputGroup className="h-7 flex-1" onKeyDown={findFromFilter}>
            <InputGroupInput
              ref={fieldRef}
              value={filter.text}
              onChange={(e) => filter.setText(e.target.value)}
              onKeyDown={onFieldKeyDown}
              placeholder="Filter"
              aria-label="Filter changed files"
              autoComplete="off"
              spellCheck={false}
              className="h-full pl-[7px]"
            />
            <InputGroupAddon align="inline-end" className="font-normal">
              <InputGroupText className="tabular-nums">
                {filter.active
                  ? `${filter.matchCount} of ${filter.totalCount}`
                  : fileNoun(filter.totalCount)}
              </InputGroupText>
              {filter.text !== "" ? (
                <InputGroupButton
                  size="icon-xs"
                  aria-label="Clear filter"
                  title="Clear filter"
                  onClick={clearFilter}
                >
                  <XIcon />
                </InputGroupButton>
              ) : null}
            </InputGroupAddon>
          </InputGroup>
          {filter.tree ? (
            <Button
              ref={treeToggleRef}
              type="button"
              variant={filter.tree.mode === "tree" ? "secondary" : "outline"}
              size="icon-sm"
              aria-pressed={filter.tree.mode === "tree"}
              aria-label="Directory tree view"
              title={TREE_TOGGLE_TITLES[filter.tree.mode]}
              onClick={toggleTree}
            >
              <TreeViewIcon />
            </Button>
          ) : null}
          {collapseCaret}
        </div>
      ) : (
        <div className="flex h-7 shrink-0 items-center justify-end gap-2 border-b px-0.5">
          {collapseCaret}
        </div>
      )}
      {nothingMatches ? (
        <div
          className={cn(
            "px-2 text-center text-xs text-muted-foreground",
            stacked ? "min-h-0 overflow-y-auto py-1" : "py-8",
          )}
        >
          <p>No files match the filter</p>
          <button
            type="button"
            onClick={clearFilter}
            className="mt-1 cursor-pointer font-medium underline underline-offset-2 hover:no-underline"
          >
            Clear filter
          </button>
        </div>
      ) : null}
      {/* The caller's role (e.g. listbox) belongs on the list itself — the
          strip above is not one of its options. Hidden, never unmounted, while
          nothing matches: a row action's open dialog lives in there. */}
      <div
        ref={listRef}
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          nothingMatches && "hidden",
        )}
        role={role}
        aria-label={role ? ariaLabel : undefined}
      >
        {children}
      </div>
    </aside>
  );
}

interface FilterStatusState {
  text: string;
  /** Whether the filter was active at the last settled render. */
  active: boolean;
  /** The list total at the last settled render. */
  total: number;
  /** The count of files hidden by kept folds at the last settled render.
   *  The blank arm keeps the previous count. */
  folded: number;
}

/** A clear's text: kept folds come back with it, so it says how many files
 *  they hide rather than claiming every file shows. */
function clearedText(total: number, folded: number): string {
  if (folded === 0)
    return total === 1 ? "Showing 1 file" : `Showing all ${total} files`;
  if (total === 1) return "1 file, in a collapsed folder";
  return folded === 1
    ? `${total} files, 1 in a collapsed folder`
    : `${total} files, ${folded} in collapsed folders`;
}

function nextFilterStatus(
  prev: FilterStatusState,
  filter: DetailRailFilter,
): FilterStatusState {
  const total = filter.totalCount;
  const folded = filter.foldedCount;
  // The empty arms show no field, so a persisted text there announces nothing.
  if (total === 0) return { text: "", active: filter.active, total, folded };
  if (filter.active) {
    return {
      text: `Showing ${filter.matchCount} of ${fileNoun(total)}`,
      active: true,
      total,
      folded,
    };
  }
  if (prev.active) {
    return { text: clearedText(total, folded), active: false, total, folded };
  }
  // At rest: a clear's text holds until the next filter, but only while its
  // counts are still true; blanking a polite region announces nothing.
  if (prev.total === total && prev.folded === folded) return prev;
  return { text: "", active: false, total, folded };
}

/**
 * The filter's polite, visually hidden status. The consumer renders ONE, outside
 * every `aria-busy` element it renders itself (a busy region's updates may go
 * unannounced), mounted before any text arrives.
 */
export function DetailRailFilterStatus({
  filter,
  blank = false,
}: {
  filter: DetailRailFilter;
  /** The consumer's error arm is shown. The status empties and forgets the
   *  filter, so a list that settles later announces its counts once; other
   *  non-list arms keep the text, which the next settled list replaces. */
  blank?: boolean;
}) {
  const [status, setStatus] = useState<FilterStatusState>({
    text: "",
    active: false,
    total: 0,
    folded: 0,
  });
  // Guarded render-time adjustment, recomputed only on a settled list: a
  // placeholder's rows are another identity's, so its counts are never
  // announced, and an edge crossed meanwhile lands on the next settled render.
  // The guard compares every field, so the render after a store stores nothing.
  if (blank || filter.settled) {
    const next = blank
      ? { text: "", active: false, total: status.total, folded: status.folded }
      : nextFilterStatus(status, filter);
    if (
      next.text !== status.text ||
      next.active !== status.active ||
      next.total !== status.total ||
      next.folded !== status.folded
    )
      setStatus(next);
  }
  return (
    <span role="status" className="sr-only" data-file-filter-status="">
      {status.text}
    </span>
  );
}
