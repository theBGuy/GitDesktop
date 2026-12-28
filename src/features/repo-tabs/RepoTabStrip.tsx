import { Popover } from "@base-ui/react/popover";
import { PlusIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefCallback,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  RemoveRepoDialog,
  RepoAliasDialog,
} from "@/features/repository/RepoDialogs";
import { RepoList } from "@/features/repository/RepoList";
import { useOpenRepoLabel } from "@/features/repository/use-open-repo-label";
import {
  announceApp,
  appAnnouncementSnapshot,
  subscribeAppAnnouncement,
} from "@/lib/app-announce";
import { clipTitle } from "@/lib/clip-title";
import {
  openContextMenuFromKey,
  suppressContextMenu,
} from "@/lib/context-menu";
import { normPath } from "@/lib/git/path";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useReopenHint } from "@/lib/last-checkout/hint";
import { useMenuKeyFollowUpCanceller } from "@/lib/menu-key-follow-up";
import {
  useCurrentTab,
  useCurrentTabSettled,
  useRepoTabs,
} from "@/lib/repo-tabs/hooks";
import {
  getRepoTabs,
  onRepoTabRetargeted,
  onRepoTabsChange,
  type RepoTabEntry,
  tabForPath,
} from "@/lib/repo-tabs/store";
import type { RecentRepo } from "@/lib/settings/api";
import { settingsKeys, useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { useContainerWidth } from "@/lib/use-container-width";
import { cn } from "@/lib/utils";
import {
  changedFilesLabel,
  closeTabLabel,
  KEEP_TEXT,
  keepLabel,
  MISSING_FOLDER,
  NOT_WATCHED,
  opensInWorktreeLabel,
  PLUS_LABEL,
  provisionalSlotText,
  retargetedNotice,
  TAB_STRIP_LABEL,
  tabDotText,
  tabMarksText,
  worktreeLabel,
} from "./strings";
import {
  cellOf,
  dropHeldActivation,
  FOCUS_RING,
  itemKeyOf,
  stripItem,
  trackActivationKeys,
} from "./strip-focus";
import {
  createLandingQueue,
  type Landing,
  type LandingQueue,
} from "./strip-landings";
import { TabOverflowMenu } from "./TabOverflowMenu";
import { TabRowMenuItems } from "./TabRowMenu";
import { useLatchedWatchedTabs, useTabMarks } from "./tab-marks";
import {
  countMarkText,
  foldTabs,
  rovingTarget,
  type TabMark,
  type TabView,
  tabViews,
} from "./tab-model";
import {
  noteRetarget,
  releaseCellKeys,
  useTabOpenState,
} from "./tab-open-state";
import { useTabDrag } from "./use-tab-drag";
import { useOpenTab, useTabCommands } from "./use-tab-open";
import { WorktreeGlyph } from "./WorktreeGlyph";

/** Every tab cell's and the provisional slot's width: equal by construction and
 *  never sized by content. The rem values are tab-model's TAB_MIN_REM (6),
 *  SLOT_MIN_REM (6) and a 10rem basis and cap; the fold arithmetic reads them. */
export const TAB_CELL_CLASS = "min-w-24 max-w-40 flex-[1_1_10rem]";
/** The + button: tab-model's PLUS_REM (2). */
const PLUS_CLASS = "w-8";

/** A drop's insertion bar on the cell the lifted tab would take the place of:
 *  its leading edge when moving left, its trailing edge when moving right. Drawn
 *  as a pseudo-element, so nothing shifts while a tab is lifted. */
const DROP_EDGE_CLASS: Record<"left" | "right", string> = {
  left: "after:absolute after:inset-y-0 after:left-0 after:w-0.5 after:bg-foreground",
  right:
    "after:absolute after:inset-y-0 after:right-0 after:w-0.5 after:bg-foreground",
};

let rootRemPx: number | null = null;
/** The root font size in px, for the fold's rem constants, read once: the app
 *  zooms the webview and nothing writes the root font size. */
function rootRem(): number {
  if (rootRemPx === null) {
    const px = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    rootRemPx = Number.isFinite(px) && px > 0 ? px : 16;
  }
  return rootRemPx;
}

/** The tab's name as its cell shows it, any disambiguating suffix included. */
const shownName = (view: TabView) =>
  view.suffix === null ? view.name : `${view.name} ${view.suffix}`;

/** Row items that are not tabs. */
const ROW_CONTROLS = new Set(["more", "keep", "plus"]);

const repoKey = (path: string | null) =>
  path === null ? null : normPath(path);

/** The strip's landing queue over the row and column refs, read when a move
 *  runs; `listed` reads the tab store's own snapshot. */
function stripLandingQueue(
  nav: { readonly current: HTMLElement | null },
  column: { readonly current: Element | null },
): LandingQueue {
  return createLandingQueue({
    nav: () => nav.current,
    column: () => column.current,
    listed: (id) => getRepoTabs().some((t) => t.identity === id),
  });
}

/** Base UI 1.10.0's close reasons for a user's dismissal of a menu
 *  (`internals/reason-parts.mjs`). */
const DISMISS_REASONS: ReadonlySet<string> = new Set([
  "escape-key",
  "outside-press",
]);

/** A keyboard-focusable strip control inside a cell: positioned only while
 *  keyboard-focused, so its inset ring then paints over the cell's `before:` top
 *  bar, and otherwise the bar paints over its hover tint. */
const CELL_CONTROL_CLASS = "focus-visible:relative";
const CELL_STATE_CLASS: Record<"current" | "idle", string> = {
  current:
    "bg-background font-medium text-foreground before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-foreground",
  idle: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
};
const WORKTREE_LABEL: Record<"current" | "idle", (name: string) => string> = {
  current: worktreeLabel,
  idle: opensInWorktreeLabel,
};
const ROVING_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);
const isRovingKey = (
  key: string,
): key is "ArrowLeft" | "ArrowRight" | "Home" | "End" => ROVING_KEYS.has(key);

function TabCell({
  view,
  current,
  busy,
  missing,
  mark,
  unwatched,
  notWatchedId,
  lifted,
  dropEdge,
  tabIndex,
  repoPath,
  currentWorktree,
  onPick,
  onClose,
}: {
  view: TabView;
  current: boolean;
  busy: boolean;
  missing: boolean;
  /** The watcher's marks; null for a tab with none to show, such as the current
   *  tab, an opening one, a missing one, one past the cap, or a watched one
   *  before its watcher's first write. */
  mark: TabMark | null;
  /** Hidden and past the watch cap: described by the strip's shared span. */
  unwatched: boolean;
  notWatchedId: string;
  lifted: boolean;
  dropEdge: "left" | "right" | null;
  tabIndex: number;
  repoPath: string | null;
  currentWorktree: string | null;
  onPick: () => void;
  onClose: () => void;
}) {
  const descId = useId();
  // The open repository's tab asks about nothing (the hook answers null there by
  // design); it shows the header's worktree instead. Held while this tab opens,
  // so a landing's record write can't reflow it under the spinner.
  const hint = useReopenHint(current ? "" : view.rowPath, repoPath, busy);
  const state = current ? "current" : "idle";
  const worktree = current ? currentWorktree : (hint?.name ?? null);
  const count = mark?.count ?? 0;
  const dot =
    mark === null ? null : tabDotText(mark.unread, mark.tasksFinished);
  // At most one description, in this order: the missing folder, past the cap,
  // the marks. The first and last use the cell's own span.
  const ownText = missing ? MISSING_FOLDER : tabMarksText(mark);
  const describedBy = (() => {
    switch (true) {
      case missing:
        return descId;
      case unwatched:
        return notWatchedId;
      case ownText !== null:
        return descId;
      default:
        return undefined;
    }
  })();
  return (
    <div
      data-strip-cell={view.identity}
      data-lifted={lifted || undefined}
      className={cn(
        TAB_CELL_CLASS,
        "relative flex items-stretch border-r",
        CELL_STATE_CLASS[state],
        lifted && "opacity-50",
        dropEdge !== null && DROP_EDGE_CLASS[dropEdge],
      )}
    >
      <button
        type="button"
        data-strip-item={view.identity}
        tabIndex={tabIndex}
        aria-current={current ? "page" : undefined}
        aria-busy={busy || undefined}
        aria-describedby={describedBy}
        title={unwatched ? NOT_WATCHED : undefined}
        onClick={onPick}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-1.5 pl-2 text-left",
          CELL_CONTROL_CLASS,
          FOCUS_RING,
        )}
      >
        {busy && <Spinner className="size-3 shrink-0" aria-hidden />}
        {/* Keyed by identity: clipTitle sets `title` on the node, so a cell
            re-pointed to another repository must not keep the old one's.
            Beside a suffix the two share the free width evenly, and what one
            doesn't need goes to the other. */}
        <span
          key={view.identity}
          className={cn(
            "min-w-0 flex-1 truncate",
            view.suffix !== null && "max-w-max",
          )}
          onMouseEnter={clipTitle(view.name)}
        >
          {view.name}
        </span>
        {/* A space in the text, so the name reads "name suffix" however an
            engine joins the two spans; a flex container renders no box for
            white space alone. */}
        {view.suffix !== null && (
          <>
            {" "}
            <span
              key={view.identity}
              className="ml-auto min-w-0 max-w-max flex-1 truncate font-normal text-muted-foreground"
              onMouseEnter={clipTitle(view.suffix)}
            >
              {view.suffix}
            </span>
          </>
        )}
        {worktree !== null && (
          <WorktreeGlyph label={WORKTREE_LABEL[state](worktree)} />
        )}
        {missing && (
          <span
            className="shrink-0 text-warning"
            title={MISSING_FOLDER}
            aria-hidden
          >
            <WarningIcon className="size-3" weight="bold" aria-hidden />
          </span>
        )}
        {count > 0 && (
          <span
            className="shrink-0 tabular-nums text-muted-foreground"
            title={changedFilesLabel(count)}
            aria-hidden
          >
            {countMarkText(count)}
          </span>
        )}
        {dot !== null && (
          <span
            className="size-1.5 shrink-0 rounded-full bg-primary"
            title={dot}
            aria-hidden
          />
        )}
      </button>
      {/* `hidden`, not sr-only: the describedby reference still reads it. */}
      {ownText !== null && (
        <span id={descId} hidden>
          {ownText}
        </span>
      )}
      <button
        type="button"
        tabIndex={-1}
        aria-label={closeTabLabel(shownName(view))}
        onClick={onClose}
        className={cn(
          "flex w-6 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground",
          FOCUS_RING,
        )}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

function ProvisionalSlot({
  label,
  worktreeName,
  keeping,
  tabIndex,
  onKeep,
}: {
  label: string;
  worktreeName: string | null;
  keeping: boolean;
  tabIndex: number;
  onKeep: () => void;
}) {
  return (
    <div
      data-strip-slot
      aria-current="page"
      className={cn(
        TAB_CELL_CLASS,
        "relative flex items-center gap-1.5 border-r border-dashed pl-2",
        CELL_STATE_CLASS.current,
        // Dark themes only (`dark:` matches `.dark`, which the slate variant
        // also sets): `border` there falls below 3:1, while light keeps it.
        "dark:border-muted-foreground",
      )}
    >
      <span className="sr-only">{provisionalSlotText(label)}</span>
      <span
        aria-hidden
        className="min-w-0 flex-1 truncate italic"
        onMouseEnter={clipTitle(label)}
      >
        {label}
      </span>
      {worktreeName !== null && (
        <WorktreeGlyph label={worktreeLabel(worktreeName)} />
      )}
      <button
        type="button"
        data-strip-item="keep"
        tabIndex={tabIndex}
        aria-busy={keeping || undefined}
        aria-label={keepLabel(label)}
        title={keepLabel(label)}
        onClick={onKeep}
        className={cn(
          "shrink-0 self-stretch px-2 font-normal text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          CELL_CONTROL_CLASS,
          FOCUS_RING,
        )}
      >
        {KEEP_TEXT}
      </button>
    </div>
  );
}

/** A tab re-pointed from one identity to another since the row last committed. */
interface Retarget {
  from: string;
  to: string;
}

function TabRow({
  tabs,
  navRef,
  landings,
  retargetsRef,
  onAliasRepo,
  onRemoveRepo,
}: {
  tabs: readonly RepoTabEntry[];
  navRef: RefCallback<HTMLElement>;
  landings: LandingQueue;
  /** Read by the layout effects only; the last of them clears it. */
  retargetsRef: RefObject<Retarget[]>;
  onAliasRepo: (repo: RecentRepo) => void;
  onRemoveRepo: (repo: RecentRepo) => void;
}) {
  const repoPath = useUiStore((s) => s.repoPath);
  const recents = useSettings().data?.recentRepos;
  const current = useCurrentTab();
  const settled = useCurrentTabSettled();
  const marks = useTabMarks();
  // The same latch hook as the watcher host (an instance of its own), so "not
  // watched" agrees with the watcher set while an open resolves, unless this
  // mounts mid-open: its latch then takes its own first answer while the host's
  // keeps its earlier set.
  const { watched, excluded } = useLatchedWatchedTabs(
    tabs,
    current?.identity ?? null,
    settled,
  );
  const watchedKeys = new Set(watched.map((t) => normPath(t.identity)));
  const excludedKey = excluded === null ? null : normPath(excluded);
  const notWatchedId = useId();
  const { label, worktreeName, pickerCurrentPath } = useOpenRepoLabel();
  const { opening, missing, cellKey } = useTabOpenState();
  const openTab = useOpenTab();
  const { keepOpenRepo, closeTab, closeOtherTabs, moveTab } = useTabCommands();
  const views = tabViews(tabs, recents);
  // The item last focused; the roving Tab stop follows it while it exists.
  const [cursor, setCursor] = useState<string | null>(null);
  // Every repository a Keep press is adding, under normPath: Keep is busy, and a
  // repeat press ignored, while the open repository is one of them. The ref
  // answers a second press made before the state renders.
  const [keepingAt, setKeepingAt] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepingNow = useRef(new Set<string>());
  const keeping = repoPath !== null && keepingAt.has(normPath(repoPath));
  // The tab a successful Keep hands focus to and the repository it was pressed
  // in, consumed after the commit that renders it while that repository is open.
  const keepLanding = useRef<{ id: string; at: string } | null>(null);
  // The repository whose Keep failed after its tab showed: focus goes back to
  // Keep once it renders again.
  const [keepRefocusAt, setKeepRefocusAt] = useState<string | null>(null);
  const ownNav = useRef<HTMLElement | null>(null);
  // The + popover is open under the repository it opened in; a switch closes it.
  // Each opening is its own object, so an add closes only the opening it began in.
  const [plusAt, setPlusAt] = useState<{
    repoPath: string | null;
    opening: object;
  } | null>(null);
  if (plusAt !== null && plusAt.repoPath !== repoPath) setPlusAt(null);
  const plusOpen = plusAt !== null;
  const plusOpening = plusAt?.opening ?? null;

  const showSlot = repoPath !== null && settled && current === null;
  const [measureRef, width] = useContainerWidth<HTMLElement>();
  const order = views.map((v) => v.identity);
  const { visible, folded } = foldTabs({
    width,
    rem: rootRem(),
    count: views.length,
    currentIndex: current === null ? -1 : order.indexOf(current.identity),
    hasSlot: showSlot,
  });
  const shownViews = visible.flatMap((i) => views[i] ?? []);
  const foldedViews = folded.flatMap((i) => views[i] ?? []);
  const visibleIds = shownViews.map((v) => v.identity);
  const foldedIds = foldedViews.map((v) => v.identity);
  const isUnwatched = (identity: string) => {
    const key = normPath(identity);
    return (
      !missing.has(identity) && !watchedKeys.has(key) && key !== excludedKey
    );
  };
  const anyShownUnwatched = shownViews.some((v) => isUnwatched(v.identity));
  const foldedUnwatched = new Set(foldedIds.filter(isUnwatched));
  const foldedMarks = new Map(
    foldedViews.flatMap((v) => {
      const mark = marks.get(normPath(v.identity));
      return mark === undefined ? [] : [[v.identity, mark] as const];
    }),
  );
  const items = [
    ...visibleIds,
    ...(foldedViews.length > 0 ? ["more"] : []),
    ...(showSlot ? ["keep"] : []),
    "plus",
  ];
  const stop = (() => {
    if (cursor !== null && items.includes(cursor)) return cursor;
    if (current !== null && visibleIds.includes(current.identity))
      return current.identity;
    return items[0];
  })();
  const tabIndexOf = (key: string) => (key === stop ? 0 : -1);

  // The item that had focus last: kept when its node unmounts (no blur reaches
  // React then), forgotten on a real blur out of the row.
  const focusedItem = useRef<string | null>(null);
  const shownItems = useRef<readonly string[]>([]);
  // The full tab order as the previous commit drew it.
  const lastOrder = useRef<readonly string[]>([]);
  // A held follow-up's release: a menu's runs a frame after its close
  // completes, a drop's a frame after the commit that moved its tab.
  const followUp = useRef<(() => void) | null>(null);
  // The row menu's Close tab, held only once its tab has left the order: the
  // commit that removes it unmounts the focused menu row, and a hold made
  // earlier would be replaced by that commit's own close offer.
  const menuClose = useRef<{
    closing: string;
    before: readonly string[];
    anywhere: boolean;
  } | null>(null);
  // True from a row menu's open until its close completes, read in the event
  // that opens the next menu (render state can commit after Base UI's store).
  const menuUp = useRef(false);
  // The open menu was opened inside the last one's exit: Base UI's return then
  // points at an element from the first open, so its follow-ups land on its own
  // tab from wherever focus is, and a plain dismissal holds one too.
  const reopened = useRef(false);
  // Focus sat on the open menu's own tab: a close or fold removes that element,
  // and Base UI can then return focus to an older popup's control, often outside
  // the row, so the menu's close and move follow-ups land from wherever focus is.
  const ownTabFocused = useRef(false);

  // One landing per commit: every offer is computed (each keeps its own
  // bookkeeping), then the first the queue accepts wins, in this order. The
  // queue decides where focus may be taken from; the offers decide what is due.
  // Declared before the effect that advances `lastOrder`, which it reads.
  useLayoutEffect(() => {
    // A re-pointed tab is the same item under its new identity, before any
    // offer reads the cursor or the focused item.
    const repointed = retargetsRef.current;
    let cursorNow = cursor;
    for (const { from, to } of repointed) {
      if (focusedItem.current === from) focusedItem.current = to;
      if (cursorNow === from) cursorNow = to;
    }
    if (cursorNow !== cursor) setCursor(cursorNow);
    const nav = ownNav.current;
    const keptOffer = (): Landing | null => {
      const arm = keepLanding.current;
      if (arm === null) return null;
      if (repoPath === null || normPath(repoPath) !== normPath(arm.at)) {
        keepLanding.current = null;
        return null;
      }
      if (stripItem(nav, arm.id) !== null) {
        keepLanding.current = null;
        return { kind: "kept", id: arm.id };
      }
      if (
        stripItem(nav, "keep") === null &&
        !tabs.some((t) => t.identity === arm.id)
      )
        keepLanding.current = null;
      return null;
    };
    const keepReturnOffer = (): Landing | null => {
      const at = keepRefocusAt;
      if (at === null) return null;
      // Dropped, focusing nothing, once the open repository has a tab or is no
      // longer the pressed one.
      if (
        current !== null ||
        repoPath === null ||
        normPath(repoPath) !== normPath(at)
      ) {
        setKeepRefocusAt(null);
        return null;
      }
      if (stripItem(nav, "keep") === null) return null;
      setKeepRefocusAt(null);
      return { kind: "keep-return" };
    };
    // A folded tab, "N more" or Keep that left with focus on it; a tab that left
    // without folding was closed, which is the close offer's.
    const itemLeftOffer = (): Landing | null => {
      const before = shownItems.current;
      shownItems.current = items;
      const id = focusedItem.current;
      if (id === null || !before.includes(id) || items.includes(id))
        return null;
      focusedItem.current = null;
      return foldedIds.includes(id) || ROW_CONTROLS.has(id)
        ? { kind: "item-left", id }
        : null;
    };
    const listed = new Set(order);
    // A re-pointed identity left the order without closing a tab: its cell
    // stayed, and focus lost elsewhere in that commit is not the strip's.
    const replaced = new Set(repointed.map((r) => r.from));
    const closedOffer = (): Landing | null => {
      const before = lastOrder.current;
      const closing = before.find((id) => !listed.has(id) && !replaced.has(id));
      return closing === undefined ? null : { kind: "closed", closing, before };
    };
    const offers = [
      keptOffer(),
      keepReturnOffer(),
      itemLeftOffer(),
      closedOffer(),
    ];
    for (const offer of offers)
      if (offer !== null && landings.enqueue(offer)) break;
    const close = menuClose.current;
    if (close !== null && !listed.has(close.closing)) {
      menuClose.current = null;
      followUp.current = landings.hold(
        { kind: "menu-closed", closing: close.closing, before: close.before },
        close.anywhere,
      );
    }
  });

  // The row menu's tab, read from the event that opened it and forgotten once
  // its close completes; the menu stays open only while that tab is listed.
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuTab, setMenuTab] = useState<string | null>(null);
  // True from the menu's open until its close finished (focus returned).
  const [menuShown, setMenuShown] = useState(false);
  const armMenuKeyFollowUp = useMenuKeyFollowUpCanceller();
  const menuIndex = menuTab === null ? -1 : order.indexOf(menuTab);

  // A held follow-up of a move, a drop or a menu close is released into the
  // queue once the menu is gone; the frame outlasts the closing menu's own
  // focus return, which the hold keeps from dropping it.
  useLayoutEffect(() => {
    const release = followUp.current;
    if (release === null || menuShown) return;
    followUp.current = null;
    requestAnimationFrame(release);
  });

  useLayoutEffect(() => {
    const repointed = retargetsRef.current;
    retargetsRef.current = [];
    if (menuOpen && menuTab !== null && menuIndex === -1) {
      let shows = menuTab;
      for (const { from, to } of repointed) if (from === shows) shows = to;
      if (shows === menuTab)
        // The menu's tab left the list (another window closed it): the menu
        // closes, and focus then lands by the close rule.
        followUp.current = landings.hold(
          { kind: "menu-closed", closing: menuTab, before: lastOrder.current },
          reopened.current || ownTabFocused.current,
        );
      // Re-pointed: Base UI returns focus to the kept cell when it had it. A
      // reopened menu's return points at the first open's element, so it holds.
      else if (reopened.current)
        followUp.current = landings.hold({ kind: "tab", id: shows }, true);
      setMenuOpen(false);
    }
    lastOrder.current = order;
  });

  const { drag, onPointerDown, onClickCapture } = useTabDrag({
    nav: ownNav,
    order,
    onDrop: (identity, toIndex) => {
      followUp.current = landings.hold({ kind: "tab", id: identity });
      moveTab(identity, toIndex);
    },
  });
  const dragFrom = drag === null ? -1 : order.indexOf(drag.identity);
  const dropEdgeOf = (identity: string): "left" | "right" | null => {
    if (drag === null || drag.to === null || drag.to === dragFrom) return null;
    if (order[drag.to] !== identity) return null;
    return drag.to < dragFrom ? "left" : "right";
  };

  // The + trigger and its palette action open the picker the same way.
  const openPlus = () => {
    // Opening a popup makes any pending landing stale.
    landings.drop();
    setPlusAt({ repoPath: useUiStore.getState().repoPath, opening: {} });
  };

  // The palette's tab writes act on the open repository's tab, enabled by the
  // row menu's rules for it; each run reads the tab and the list again, since
  // the palette dispatches after it closes.
  const currentIndex = current === null ? -1 : order.indexOf(current.identity);
  const liveCurrent = () => {
    const live = getRepoTabs();
    const tab = tabForPath(useUiStore.getState().repoPath);
    const index =
      tab === null ? -1 : live.findIndex((t) => t.identity === tab.identity);
    return { tab, index, count: live.length };
  };
  const moveCurrent = (delta: 1 | -1) => {
    const { tab, index, count } = liveCurrent();
    const toIndex = index + delta;
    if (tab === null || index === -1 || toIndex < 0 || toIndex >= count) return;
    // A moved cell is re-inserted, which drops its focus: land it as a drop does.
    followUp.current = landings.hold({ kind: "tab", id: tab.identity });
    moveTab(tab.identity, toIndex);
  };
  useHotkeyAction("open-repo-in-new-tab", openPlus);
  useHotkeyAction(
    "close-other-repo-tabs",
    () => {
      const { tab, count } = liveCurrent();
      if (tab !== null && count > 1) closeOtherTabs(tab.identity);
    },
    current !== null && order.length > 1,
  );
  useHotkeyAction(
    "move-repo-tab-left",
    () => moveCurrent(-1),
    currentIndex > 0,
  );
  useHotkeyAction(
    "move-repo-tab-right",
    () => moveCurrent(1),
    currentIndex !== -1 && currentIndex < order.length - 1,
  );

  const keep = async () => {
    const pressedAt = useUiStore.getState().repoPath;
    if (pressedAt === null) return;
    const pressedKey = normPath(pressedAt);
    if (keepingNow.current.has(pressedKey)) return;
    keepingNow.current.add(pressedKey);
    setKeepingAt(new Set(keepingNow.current));
    const tab = await keepOpenRepo();
    keepingNow.current.delete(pressedKey);
    setKeepingAt(new Set(keepingNow.current));
    const live = useUiStore.getState().repoPath;
    // Pinned to the press: after a switch the tab is still added, focus stays.
    // A late add hands focus nowhere: it may still save, or fail much later.
    if (live === null || normPath(live) !== normPath(pressedAt)) return;
    if (tab === "failed") setKeepRefocusAt(pressedAt);
    else if (tab !== null && tab !== "late")
      keepLanding.current = { id: tab.identity, at: pressedAt };
  };

  const tabOf = (identity: string) =>
    tabs.find((t) => t.identity === identity) ?? null;

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // Chords belong to the window listener (Go back, the tab chords).
    if (hasChordModifier(e)) return;
    // Portaled popups bubble here through React: act on the row's own keys only.
    if (!e.currentTarget.contains(e.target as Node)) return;
    // A held key would press whichever strip button focus lands on next.
    if (dropHeldActivation(e)) return;
    const key = itemKeyOf(e.target);
    if (key === null) return;
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      // Only a tab has a menu; elsewhere in the row the key opens nothing.
      e.preventDefault();
      // The row reads its tab off the event's target.
      if (cellOf(e.target) !== null && e.target instanceof Element) {
        openContextMenuFromKey(e.target);
        if (e.key === "ContextMenu") armMenuKeyFollowUp();
      }
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      const identity = cellOf(e.target);
      if (identity === null || e.repeat) return;
      e.preventDefault();
      closeTab(identity);
      return;
    }
    if (!isRovingKey(e.key)) return;
    e.preventDefault();
    const next = items[rovingTarget(e.key, items.indexOf(key), items.length)];
    if (next !== undefined) stripItem(e.currentTarget, next)?.focus();
  };

  const onFocus = (e: FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (!(e.target instanceof HTMLElement)) return;
    const key = e.target.dataset.stripItem;
    if (key !== undefined) {
      setCursor(key);
      focusedItem.current = key;
    }
  };

  // A real blur out of the row: the node is still there and focus went outside
  // the row or nowhere. The browser blurs a removed node too, but React does
  // not deliver that blur during the commit that removes it.
  const onBlur = (e: FocusEvent<HTMLElement>) => {
    const row = e.currentTarget;
    const from = e.target as Node;
    if (!row.contains(from) || !from.isConnected) return;
    if (e.relatedTarget instanceof Node && row.contains(e.relatedTarget))
      return;
    focusedItem.current = null;
  };

  // A right-click (or the Menu key's native follow-up) on the row outside a
  // tab opens no menu; one from a portaled popup is that popup's own.
  const onContextMenu = (e: MouseEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (cellOf(e.target) === null) suppressContextMenu(e);
  };

  const onMouseDown = (e: MouseEvent<HTMLElement>) => {
    // A middle press closes on its auxclick; never start autoscroll.
    if (
      e.button === 1 &&
      e.currentTarget.contains(e.target as Node) &&
      cellOf(e.target) !== null
    )
      e.preventDefault();
  };

  const onAuxClick = (e: MouseEvent<HTMLElement>) => {
    if (e.button !== 1 || !e.currentTarget.contains(e.target as Node)) return;
    const identity = cellOf(e.target);
    if (identity === null) return;
    e.preventDefault();
    closeTab(identity);
  };

  return (
    <nav
      ref={(el) => {
        ownNav.current = el;
        navRef(el);
        measureRef(el);
      }}
      aria-label={TAB_STRIP_LABEL}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
      onMouseDown={onMouseDown}
      onAuxClick={onAuxClick}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onClickCapture={onClickCapture}
      className={cn(
        "flex h-7.5 shrink-0 items-stretch overflow-hidden border-b bg-muted/40 text-xs select-none",
        drag !== null && "cursor-grabbing",
      )}
    >
      <ContextMenu
        open={menuOpen && menuIndex !== -1}
        onOpenChange={(open, details) => {
          if (!open) {
            setMenuOpen(false);
            // A reopened menu's dismissal (Escape or an outside press) lands
            // on its own tab; an item's own hold replaces this. Any other close,
            // keyboard traversal out of the menu included, is Base UI's to land.
            if (
              DISMISS_REASONS.has(details.reason) &&
              reopened.current &&
              followUp.current === null &&
              menuTab !== null
            )
              followUp.current = landings.hold(
                { kind: "tab", id: menuTab },
                true,
              );
            return;
          }
          // Every opening route carries its event: a right-click, the keyboard's
          // synthetic contextmenu, and a touch long-press (its touchstart, as no
          // contextmenu fires for it).
          const identity = cellOf(details.event?.target ?? null);
          if (identity === null) {
            details.cancel();
            return;
          }
          // Any pending landing is stale once a menu opens; a reopen also drops
          // the earlier menu's close completion, so its follow-up would
          // otherwise run when this menu closes.
          landings.drop();
          followUp.current = null;
          menuClose.current = null;
          reopened.current = menuUp.current;
          ownTabFocused.current = cellOf(document.activeElement) === identity;
          menuUp.current = true;
          setMenuTab(identity);
          setMenuOpen(true);
          setMenuShown(true);
        }}
        onOpenChangeComplete={(open) => {
          if (open) return;
          menuUp.current = false;
          setMenuShown(false);
          setMenuTab(null);
        }}
      >
        <ContextMenuTrigger className="contents">
          {shownViews.map((view) => {
            const isCurrent = current?.identity === view.identity;
            const isMissing = missing.has(view.identity);
            const unwatched = isUnwatched(view.identity);
            const busy = opening?.identity === view.identity;
            return (
              <TabCell
                key={cellKey(view.identity)}
                view={view}
                current={isCurrent}
                busy={busy}
                missing={isMissing}
                mark={
                  isCurrent || isMissing || unwatched || busy
                    ? null
                    : (marks.get(normPath(view.identity)) ?? null)
                }
                unwatched={unwatched}
                notWatchedId={notWatchedId}
                lifted={drag?.identity === view.identity}
                dropEdge={dropEdgeOf(view.identity)}
                tabIndex={tabIndexOf(view.identity)}
                repoPath={repoPath}
                currentWorktree={isCurrent ? worktreeName : null}
                onPick={() => {
                  const tab = tabOf(view.identity);
                  if (tab !== null) void openTab(tab, { via: "tab" });
                }}
                onClose={() => closeTab(view.identity)}
              />
            );
          })}
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-48">
          {menuTab !== null && menuIndex !== -1 && (
            <TabRowMenuItems
              index={menuIndex}
              count={order.length}
              onClose={() => {
                menuClose.current = {
                  closing: menuTab,
                  before: order,
                  anywhere: reopened.current || ownTabFocused.current,
                };
                closeTab(menuTab);
              }}
              onCloseOthers={() => {
                followUp.current = landings.hold(
                  { kind: "tab", id: menuTab },
                  reopened.current,
                );
                closeOtherTabs(menuTab);
              }}
              onMove={(toIndex) => {
                followUp.current = landings.hold(
                  { kind: "moved", id: menuTab },
                  reopened.current || ownTabFocused.current,
                );
                moveTab(menuTab, toIndex);
              }}
            />
          )}
        </ContextMenuContent>
      </ContextMenu>
      {/* One span for every past-cap cell, outside them all, so a cell keeps
          one description of its own. */}
      {anyShownUnwatched && (
        <span id={notWatchedId} hidden>
          {NOT_WATCHED}
        </span>
      )}
      {foldedViews.length > 0 && (
        <TabOverflowMenu
          views={foldedViews}
          openingId={opening?.identity ?? null}
          missing={missing}
          marks={foldedMarks}
          unwatched={foldedUnwatched}
          repoPath={repoPath}
          tabIndex={tabIndexOf("more")}
          onPick={(identity) => {
            const tab = tabOf(identity);
            if (tab !== null) void openTab(tab, { via: "overflow" });
          }}
          onOpenChange={(open) => {
            if (open) landings.drop();
          }}
        />
      )}
      {showSlot && (
        <ProvisionalSlot
          label={label}
          worktreeName={worktreeName}
          keeping={keeping}
          tabIndex={tabIndexOf("keep")}
          onKeep={() => void keep()}
        />
      )}
      <Popover.Root
        open={plusOpen}
        onOpenChange={(open) => {
          if (open) openPlus();
          else setPlusAt(null);
        }}
      >
        <Popover.Trigger
          render={
            <button
              type="button"
              data-strip-item="plus"
              tabIndex={tabIndexOf("plus")}
              aria-label={PLUS_LABEL}
              title={PLUS_LABEL}
              className={cn(
                PLUS_CLASS,
                "flex shrink-0 items-center justify-center text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                FOCUS_RING,
              )}
            >
              <PlusIcon className="size-3.5" />
            </button>
          }
        />
        <Popover.Portal>
          <Popover.Positioner
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Popover.Popup className="w-80 rounded-none bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10">
              <RepoList
                pick="new-tab"
                currentPath={pickerCurrentPath}
                onOpened={() =>
                  setPlusAt((at) =>
                    at !== null && at.opening === plusOpening ? null : at,
                  )
                }
                onAliasRepo={(repo) => {
                  setPlusAt(null);
                  onAliasRepo(repo);
                }}
                onRemoveRepo={(repo) => {
                  setPlusAt(null);
                  onRemoveRepo(repo);
                }}
              />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </nav>
  );
}

/** `sentence` after `earlier`, which gets a full stop when it has no closing
 *  punctuation, so the two are spoken as two sentences. */
function afterEarlier(earlier: string | null, sentence: string): string {
  if (!earlier) return sentence;
  const closed = /[.!?]$/.test(earlier) ? earlier : `${earlier}.`;
  return `${closed} ${sentence}`;
}

/**
 * The repository tab strip above every screen. Renders no row while there are no
 * tabs, but stays mounted: it owns the focus landing when the last tab goes.
 */
export function RepoTabStrip() {
  const tabs = useRepoTabs();
  const nav = useRef<HTMLElement | null>(null);
  // The root column the row was mounted in, kept after the row unmounts.
  const column = useRef<Element | null>(null);
  const previous = useRef<readonly string[]>([]);
  // Dialogs live outside the popover: closing it unmounts its contents.
  const [aliasTarget, setAliasTarget] = useState<RecentRepo | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RecentRepo | null>(null);

  // The row is handed this queue: its close landing must outlive the row.
  const [landings] = useState(() => stripLandingQueue(nav, column));
  const retargets = useRef<Retarget[]>([]);
  const queryClient = useQueryClient();

  // A switch of repository drops a pending landing inside the store's own
  // `set`, before any commit or keyup can run it. A re-point moves the cell's
  // key in the same task as the list delivery, so the cell keeps its node.
  useEffect(() => {
    const stopKeys = trackActivationKeys();
    const stopQueue = landings.start();
    const unsubscribe = useUiStore.subscribe((next, prev) => {
      if (repoKey(next.repoPath) !== repoKey(prev.repoPath)) landings.drop();
    });
    // The announcer holds one message, so a re-point's sentence would replace
    // one spoken just before it (a board card's arrival): it is said first.
    // Remembered until the next microtask checkpoint and within this mount, which
    // covers the arrival and the re-point it causes, since both run in one
    // synchronous landing; the strip's own sentences never count.
    let earlier: string | null = null;
    let speaking = false;
    const stopHeard = subscribeAppAnnouncement(() => {
      if (speaking) return;
      if (earlier === null)
        queueMicrotask(() => {
          earlier = null;
        });
      earlier = appAnnouncementSnapshot().text;
    });
    const stopRetargets = onRepoTabRetargeted(({ from, to }) => {
      noteRetarget(from.identity, to.identity);
      retargets.current.push({ from: from.identity, to: to.identity });
      const recents = queryClient.getQueryData<{
        recentRepos?: RecentRepo[];
      }>(settingsKeys.settings)?.recentRepos;
      const [was, now] = tabViews([from, to], recents);
      if (was === undefined || now === undefined) return;
      const sentence = retargetedNotice(shownName(was), shownName(now));
      speaking = true;
      try {
        announceApp(afterEarlier(earlier, sentence));
      } finally {
        speaking = false;
      }
    });
    // The store delivers a re-point's list before its event, so a release run
    // at the delivery would drop a carry a chained re-point is about to move
    // on: it runs after the task, against the list as it is then.
    const stopRelease = onRepoTabsChange(() =>
      queueMicrotask(() =>
        releaseCellKeys(getRepoTabs().map((t) => t.identity)),
      ),
    );
    return () => {
      stopRelease();
      stopRetargets();
      stopHeard();
      unsubscribe();
      stopQueue();
      stopKeys();
    };
  }, [landings, queryClient]);

  // The row offers its own close landing; this one is only for the last tab,
  // whose close unmounts the row.
  useLayoutEffect(() => {
    const before = previous.current;
    const ids = tabs.map((t) => t.identity);
    previous.current = ids;
    if (ids.length > 0) return;
    const closing = before[0];
    if (closing !== undefined)
      landings.enqueue({ kind: "closed", closing, before });
  }, [tabs, landings]);

  const navRef: RefCallback<HTMLElement> = (el) => {
    nav.current = el;
    if (el?.parentElement) column.current = el.parentElement;
  };

  return (
    <>
      {tabs.length > 0 && (
        <TabRow
          tabs={tabs}
          navRef={navRef}
          landings={landings}
          retargetsRef={retargets}
          onAliasRepo={setAliasTarget}
          onRemoveRepo={setRemoveTarget}
        />
      )}
      <RepoAliasDialog
        key={aliasTarget?.path ?? "none"}
        repo={aliasTarget}
        onClose={() => setAliasTarget(null)}
      />
      <RemoveRepoDialog
        repo={removeTarget}
        onClose={() => setRemoveTarget(null)}
      />
    </>
  );
}
