import { CaretDownIcon, CaretRightIcon, PlusIcon } from "@phosphor-icons/react";
import {
  Fragment,
  type KeyboardEventHandler,
  type ReactElement,
  type ReactNode,
  type Ref,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useFindFromFilter } from "@/features/find/use-find-scope";
import { ForgeNotReady } from "@/features/repository/ForgeNotReady";
import { focusIsLost } from "@/lib/focus-lost";
import {
  type ListFilterScroll,
  revealRow,
  scrollAreaViewport,
  useListScroll,
} from "@/lib/stores/list-scroll";
import type { ListScrollKey } from "@/lib/stores/ui";
import { isUnread } from "@/lib/unread-store";
import { cn } from "@/lib/utils";
import { ListCapNote, LoadMoreRow } from "./LoadMoreRow";
import {
  DEGRADED_ACTION_CLASS,
  type ListNoticeCause,
  listNotice,
  offlinePendingMessage,
  type RemoteSectionState,
  resolveRemoteSection,
} from "./remote-section-state";

/** The section arms a list scroll position may be restored over: rows, or the
 *  settled empty copy. Skeleton, offline and error arms are not. */
export const SCROLL_SETTLED: ReadonlySet<RemoteSectionState> = new Set([
  "rows",
  "rows-degraded",
  "rows-offline",
  "empty",
]);

/** The "New ▾" dropdown's items (GitHub + local, plus an optional third for a
 *  linked Jira project on the issues panel). */
export interface NewMenuConfig {
  ghLabel: string;
  ghDisabled: boolean;
  ghReason?: string;
  onGh: () => void;
  localLabel: string;
  onLocal: () => void;
  /** Optional Jira create item — present only when a Jira project is linked AND
   *  the user can create issues in it (permission-gated at the call site). */
  jiraLabel?: string;
  onJira?: () => void;
}

/** The list row's box — worn by real rows and pinned strips alike, so a strip
 *  standing in for a row swaps slot-for-slot with it. */
const ROW_CLASS = "block w-full border-b px-3 py-2 text-left";
function rowClass(active: boolean) {
  return cn(
    ROW_CLASS,
    active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
  );
}

/** A collapsible section header: a caret + the label, plus a count when
 *  collapsed so hidden content stays discoverable. Keeps the calm header
 *  typography (text-xs text-muted-foreground); the caret + count carry the
 *  collapsed state (never color alone). */
function SectionHeader(props: {
  label: ReactNode;
  collapsed: boolean;
  onToggle: () => void;
  /** Shown only when collapsed and non-null (omitted while a remote section is
   *  pending/not-ready, where the count would be wrong) — unless `showCount` is
   *  "always", which the review-state subsections use so an empty group still
   *  reads "(0)" rather than looking like a header with a missing body. */
  count?: number;
  showCount?: "collapsed" | "always";
  /** Hover text explaining a header whose label can't carry its own meaning. */
  title?: string;
  className?: string;
}) {
  const {
    label,
    collapsed,
    onToggle,
    count,
    showCount = "collapsed",
    title,
    className,
  } = props;
  const Caret = collapsed ? CaretRightIcon : CaretDownIcon;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      title={title}
      className={cn(
        "flex w-full cursor-pointer items-center gap-1 px-3 text-xs text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      <Caret className="size-3 shrink-0" />
      <span>{label}</span>
      {(collapsed || showCount === "always") && count != null && (
        <span className="tabular-nums">({count})</span>
      )}
    </button>
  );
}

/** Keeps focus off `<body>` when a Retry leaves the DOM under the user's focus:
 *  a refresh lands, a pressed retry parks offline, or a pane swaps to its
 *  loading skeleton. `retryShown` must be true exactly while the Retry carrying
 *  `retryRef` is mounted; `retryRef` may sit on the Retry itself or on a box
 *  around a caller-supplied one. `hostRef` goes on a focusable element that
 *  survives the swap: a `tabIndex={-1}` box, or a persistent control such as
 *  the list's driving search input. It is a callback, so a host handed over
 *  imperatively (Explore's layout effect) is captured once and must outlive
 *  the Retry's owner. Only the shown→hidden edge rescues, and only when focus
 *  sat inside THIS ref's node as it left (read in the ref cleanup, which React
 *  runs just before removing the node), so a sibling losing its Retry in the
 *  same commit can't claim focus it never had; preventScroll keeps the
 *  viewer's scroll position. */
export function useRetryFocusRescue(retryShown: boolean) {
  const host = useRef<HTMLElement | null>(null);
  const retryWasShown = useRef(retryShown);
  const retryHeldFocus = useRef(false);
  const hostRef = useCallback((node: HTMLElement | null) => {
    host.current = node;
  }, []);
  const retryRef = useCallback(
    (node: HTMLElement | null) => () => {
      retryHeldFocus.current =
        node !== null && node.contains(document.activeElement);
    },
    [],
  );
  useLayoutEffect(() => {
    const was = retryWasShown.current;
    retryWasShown.current = retryShown;
    if (!was || retryShown) return;
    const owned = retryHeldFocus.current;
    retryHeldFocus.current = false;
    if (owned && document.activeElement === document.body)
      host.current?.focus({ preventScroll: true });
  }, [retryShown]);
  return { hostRef, retryRef };
}

// A landing host's own ring would paint under its rows and scroll off-screen, so
// the visible frame draws an inset overlay ring, matched on its own focus-visible
// or a `data-landing-host` descendant's, never on a focused row inside the host.
// Forced colors drop box-shadow, so there the overlay draws an outline instead.
export const LANDING_RING_CLASS =
  "after:pointer-events-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset has-[[data-landing-host]:focus-visible]:after:ring-2 has-[[data-landing-host]:focus-visible]:after:ring-ring has-[[data-landing-host]:focus-visible]:after:ring-inset forced-colors:focus-visible:after:outline-2 forced-colors:focus-visible:after:-outline-offset-2 forced-colors:has-[[data-landing-host]:focus-visible]:after:outline-2 forced-colors:has-[[data-landing-host]:focus-visible]:after:-outline-offset-2";

/** The in-flow line a list section or detail pane shows while it draws cached
 *  content its last read couldn't replace: a failed refresh, a read parked
 *  offline, a failed Load more. The words carry the state, never color alone.
 *  Mount it whenever the section renders: the live region only announces text
 *  that arrives after it is in the DOM, so a healthy section keeps it empty
 *  and sr-only (never display:none, which drops it from the a11y tree). The
 *  actions sit outside the region so they aren't read as part of the status.
 *  The box holding Retry and any `extraAction` unmounts when a refresh lands,
 *  or when a pressed retry parks offline with no `extraAction` beside it, so
 *  the always-mounted wrapper is the landing spot that keeps focus off
 *  `<body>` when focus was inside that box. */
export function DegradedListNotice(props: {
  noun: string;
  degraded: boolean;
  onRetry?: () => void;
  /** Replaces the default refresh-failed sentence (offline, a failed Load
   *  more, a detail pane's "last loaded version"). */
  message?: string;
  /** Replaces the Retry button's default "Retry loading {noun}" name. */
  retryLabel?: string;
  /** A second recovery action beside Retry, e.g. a reconnect. */
  extraAction?: ReactNode;
  /** Spacing for the visible line; the healthy state ignores it. */
  className?: string;
}) {
  const {
    noun,
    degraded,
    onRetry,
    message,
    retryLabel,
    extraAction,
    className,
  } = props;
  const actionsShown =
    degraded && (onRetry !== undefined || extraAction != null);
  const { hostRef, retryRef } = useRetryFocusRescue(actionsShown);
  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className={
        degraded
          ? cn(
              "flex flex-wrap items-center gap-x-1.5 px-3 pb-1 text-[11px] text-muted-foreground outline-none",
              className,
            )
          : "sr-only outline-none"
      }
    >
      <p role="status">
        {degraded
          ? (message ??
            `Couldn't refresh ${noun} — showing the last loaded results.`)
          : null}
      </p>
      {/* display:contents keeps both actions items of the row's flex; the box
          exists only so the rescue can see focus inside either one. */}
      {actionsShown && (
        <span ref={retryRef} className="contents">
          {onRetry && (
            <button
              type="button"
              aria-label={retryLabel ?? `Retry loading ${noun}`}
              onClick={onRetry}
              className={DEGRADED_ACTION_CLASS}
            >
              Retry
            </button>
          )}
          {extraAction}
        </span>
      )}
    </div>
  );
}

/** The state segments a panel offers: values in order, a label per value, and
 *  the segment group's accessible name. */
export interface StateOptions<S extends string> {
  values: readonly S[];
  labels: Record<S, string>;
  groupLabel: string;
}

/** The issue panels' Open | Closed pair. Read through a cast to the caller's S,
 *  which is sound only while every caller omitting `stateOptions` has an S of
 *  exactly "open" | "closed" (today IssuesPanel alone). */
const OPEN_CLOSED_OPTIONS: StateOptions<"open" | "closed"> = {
  values: ["open", "closed"],
  labels: { open: "Open", closed: "Closed" },
  groupLabel: "Issue state",
};

/** Hides the New button's label below the header's 277px content width (the
 *  288px sidebar floor), where three state segments plus New and the filter
 *  button overflow one line. CSS-only, so the button and its focus persist. */
const NEW_ICON_ONLY = "@max-[277px]/gd-prhead:*:data-[slot=new-label]:hidden";

/**
 * The master-detail list scaffold shared by the PR and issue panels: a state
 * tab toolbar + New menu + filter slot, a search input, and a Local / GitHub
 * two-section list with the GitHub-ready/pending ladder. The row button chrome
 * (and thus the `data-row` keys arrow-key nav depends on) is baked in here; each
 * panel supplies only the inner row content via render props.
 */
export function ConversationListPanel<
  L,
  R,
  S extends string,
  J = never,
  P = never,
>(props: {
  repoPath: string;
  /** ForgeNotReady's `feature` (e.g. "pull requests"). */
  feature: string;
  // toolbar
  stateFilter: S;
  onStateFilter: (s: S) => void;
  /** Opt-in state segments. Omitted, the issue panels' Open | Closed pair
   *  renders. More than two compacts the New button on a narrow sidebar. */
  stateOptions?: StateOptions<S>;
  newMenu: NewMenuConfig;
  filterSlot: ReactNode;
  /** Extra list controls, rendered at the right of the SEARCH row rather than
   *  the scope row above it: the search row always renders and its flexing input
   *  absorbs the width, while the scope row is optional and hides itself when
   *  empty. Omit (the default) and nothing renders. */
  toolbarActions?: ReactNode;
  /** Optional All | Mine | … scope switch, rendered first on the toolbar's scope
   *  row. Omit (the default) and nothing renders, so a provider without
   *  server-side scope filters keeps the old toolbar. */
  presetControl?: ReactNode;
  /** Optional Fork | Upstream lens switch, rendered after the preset switch on
   *  the toolbar's scope row. Omit (the default) and nothing renders, so panels
   *  without a lens are unaffected. */
  lensControl?: ReactNode;
  // search
  filterRef: Ref<HTMLInputElement>;
  filterText: string;
  onFilterText: (s: string) => void;
  // keyboard nav over the whole list
  onListKeyDown: KeyboardEventHandler;
  // local section
  /** The query behind the local rows. Required so no caller can drop it: without an
   *  answer the section must not say that there are none. */
  localRead: {
    data: unknown;
    errorUpdateCount: number;
    refetch: () => unknown;
  };
  stateLocal: L[];
  visibleLocal: L[];
  localKey: (item: L) => string;
  isLocalActive: (item: L) => boolean;
  onSelectLocal: (item: L) => void;
  renderLocalRow: (item: L) => ReactNode;
  /** Optional right-click wrapper for a local row — receives the row's `<button>`
   *  element and returns it wrapped in a context menu. Omit (the default) to
   *  render the row bare, unchanged. The row keeps its `data-row` key + onClick,
   *  so selection and arrow-key nav are unaffected. */
  localRowContextMenu?: (item: L, row: ReactElement) => ReactNode;
  archivedLocalCount: number;
  showArchived: boolean;
  onToggleArchived: () => void;
  /** Collapse state for the two sections. When collapsed the section body
   *  unmounts entirely — the caller MUST also drop that section's rows from its
   *  arrow-key registry so no invisible row stays selectable. */
  localCollapsed: boolean;
  remoteCollapsed: boolean;
  onToggleLocal: () => void;
  onToggleRemote: () => void;
  // remote (provider) section
  ghPending: boolean;
  /** The forge probe has failed at least once. A retry after that flips error
   *  card ↔ skeleton on each refetch, so its skeleton drops to 1 row. */
  ghProbeFailed: boolean;
  ghReady: boolean;
  /** The provider's display name for the section header (default "GitHub"). */
  remoteLabel?: string;
  /** Replaces the ForgeNotReady ladder in the not-ready branch when the host
   *  can't support this feature at all (e.g. Bitbucket's retired issue tracker),
   *  so the section explains the platform reality instead of prompting a
   *  connection that would never surface anything. */
  remoteNotReadySlot?: ReactNode;
  listPending: boolean;
  stateRemote: R[];
  visibleRemote: R[];
  remoteKey: (item: R) => string;
  isRemoteActive: (item: R) => boolean;
  onSelectRemote: (item: R) => void;
  onRemoteHover: (item: R) => void;
  renderRemoteRow: (item: R) => ReactNode;
  /** Skeleton rows while the forge probe and then the list load (PR=2,
   *  issue=3), one count for both, so a load whose probe hasn't failed never
   *  grows at the probe→list flip. The row COUNT, not lines; see
   *  `skeletonRowLines`. */
  remoteSkeletonRows: number;
  /** Lines per skeleton row: match the panel's real row layout (three-line
   *  PR rows vs two-line issue rows); `remoteSkeletonRows` sets the count. */
  skeletonRowLines?: 2 | 3;
  /** The remote list fetch failed. With no rows to draw, `remoteErrorSlot`
   *  replaces the empty state so a failed load doesn't read as "no items"; with
   *  cached rows, they stay on screen under a degraded notice. */
  remoteError?: boolean;
  /** Rendered in place of the remote list on error when no rows are drawn
   *  (e.g. a Retry prompt); cached rows keep rendering under the degraded
   *  notice. */
  remoteErrorSlot?: ReactNode;
  /** The degraded notice's Retry; omit and the notice renders without one. */
  remoteRetry?: () => void;
  /** The remote list's read is parked waiting for a connection (react-query's
   *  `isPaused`): cached rows stay under an offline notice, and with none the
   *  section says it's offline instead of showing skeletons. */
  remotePaused?: boolean;
  /** The remote list's read has a fetch in flight. Over an earlier failure it
   *  hasn't settled, so neither the failure notice nor `remoteErrorSlot` draws
   *  until it lands (a reconnect resumes an errored read with `isError` still
   *  set). Required so no caller can drop the axis and flash the error. */
  remoteFetching: boolean;
  /** The drawn remote rows are placeholder rows loaded for ANOTHER view (a
   *  state tab or filter switch still loading), not this list's own. */
  remotePlaceholder?: boolean;
  /** A grown "Load more" page failed and the list is back on the rows it had
   *  (`useLoadMoreGuard`); the notice's Retry calls `onRetryLoadMore`. */
  loadMoreFailed?: boolean;
  onRetryLoadMore?: () => void;
  /** A muted line under the remote header, above its rows — e.g. why a requested
   *  grouping couldn't be applied. Omit (the default) and nothing renders. */
  remoteNote?: ReactNode;
  /** Rows pinned at the TOP of the remote section, above every ladder branch
   *  (rows, groups, skeletons, the error slot, the empty copy) and hidden with
   *  the section — a strip holding running creates' places. Each item wears the
   *  same row box as a remote row and `rowId` decides its semantics: a string
   *  makes it a REAL row, selectable and carrying that `data-row` key, so the
   *  caller MUST register the same ids in this array's order ahead of its remote
   *  rows; null keeps the item presentational, with no key and nothing
   *  focusable. While any pinned row is present the bare "No open X." empty copy
   *  is suppressed (a section can't report none directly under a strip making
   *  one); the "match the filter" variant still renders, being true beside it.
   *  Omit (the default) and nothing changes. */
  remotePinned?: {
    items: P[];
    key: (item: P) => string;
    rowId: (item: P) => string | null;
    isActive: (item: P) => boolean;
    onSelect: (item: P) => void;
    onHover: (item: P) => void;
    render: (item: P) => ReactNode;
  };
  /** Splits the remote rows into collapsible subsections, rendered in array order
   *  in place of the flat list. Omit (the default) and the flat list renders
   *  exactly as before. Every row keeps its `data-row` key, so the caller's
   *  arrow-key registry must span the VISIBLE groups in this same order — a
   *  collapsed group's body is unmounted and its rows must leave the registry. */
  remoteGroups?: {
    key: string;
    label: string;
    /** Hover text for the header, where the label alone can't carry it. */
    title?: string;
    count: number;
    collapsed: boolean;
    onToggle: () => void;
    items: R[];
  }[];
  // empty-state nouns
  localNoun: string;
  remoteNoun: string;
  /** Optional THIRD section, rendered after the remote section (the issue panel's
   *  linked Jira project). All props optional — omit the whole `jira` object and
   *  the section (and its header) don't render, so the PR panel is unaffected.
   *  Rows carry `data-row="jira:<key>"` so the shared arrow-key nav spans them. */
  jira?: {
    /** Section header, e.g. "Jira · PROJ". */
    header: ReactNode;
    /** Right-aligned header affordance (e.g. a "View in Jira" link). */
    headerAction?: ReactNode;
    pending: boolean;
    isError: boolean;
    /** The Jira read is parked waiting for a connection. */
    paused?: boolean;
    /** The Jira read has a fetch in flight, as `remoteFetching`. */
    fetching?: boolean;
    /** Rendered in place of the list on error when no rows are cached (e.g. a
     *  Reconnect prompt); cached rows keep rendering under a degraded notice. */
    errorSlot?: ReactNode;
    items: J[];
    itemKey: (item: J) => string;
    isActive: (item: J) => boolean;
    onSelect: (item: J) => void;
    renderRow: (item: J) => ReactNode;
    skeletonRows: number;
    /** Empty-state teaching copy when the linked project has no matching issues. */
    emptyLabel: ReactNode;
  };
  /** The Jira section's degraded-notice Retry. */
  jiraRetry?: () => void;
  /** A second action on the Jira degraded notice, beside Retry. Jira errors
   *  carry no typed auth kind, so a caller offers its reconnect here too. Shown
   *  only for a failed refresh: offline, a credential action is the wrong fix. */
  jiraDegradedAction?: ReactNode;
  /** "Load more" for the REMOTE section: true when the remote list filled its
   *  requested limit (more may exist server-side). Renders a focusable row at the
   *  very bottom of the list; `onLoadMore` bumps the caller's limit, `loadingMore`
   *  holds it busy (still focusable) while the remote list fetches, a grown
   *  page or a refresh. Omit `hasMore` (the default) to render no row. */
  hasMore?: boolean;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  /** How many remote items are currently loaded (shown in the row). */
  remoteCount?: number;
  /** The settled remote read stopped at its provider's horizon: a static note
   *  takes the Load more row's slot whatever `hasMore` says, since another page
   *  would re-read the same horizon. */
  remoteCapped?: boolean;
  /** A line of the feature panel's own between the search row and the list, outside the
   *  scroller, so that one that comes late moves no stored scroll offset. */
  noticeSlot?: ReactNode;
  /** Create dialogs etc. rendered after the list. */
  children?: ReactNode;
  /** The detail pane's item key: `detailKeyOf` of RepositoryView's deferred
   *  selection (null = nothing shown). When it turns null with focus lost, the
   *  list host takes focus; omitted, the list takes none when its detail closes
   *  (a Retry's rescue still lands on the same host). */
  detailKey?: string | null;
  /** The sidebar tab whose scroll position the list keeps per repository tab;
   *  omitted, it keeps none. */
  scrollTab?: ListScrollKey;
  /** An open from outside owns this visit's first position (the pull request
   *  and issue aligns): the list restores no stored offset (a new visit starts
   *  at the top, a settled one stays where it is), and the align scrolls to
   *  its row when the list draws it. */
  scrollArrival?: boolean;
  /** The feature panel's filter for the list's scroll; omitted, no filter change
   *  moves the list. */
  scrollFilter?: {
    /** Every control that narrows the rows. Each choice that can be unknown is
     *  a part of its own, null while the panel can't name it and never left
     *  out; the rest may share one. */
    key: ListFilterScroll["key"];
    /** False while rows of another filter are still on screen. */
    drawn: boolean;
    /** `data-row` of the highlighted row (`local:<id>`, `remote:<number>`,
     *  `jira:<key>`), drawn or not; null while it is about to move, or with none. */
    row: string | null;
  };
  /** The forge probe answered, so its not-ready arm is a settled answer; a
   *  failed probe lands on the same arm and is not. */
  remoteProbeAnswered?: boolean;
  /** The remote list's error is permanent (issues disabled, a refused filter),
   *  so its error arm is a settled answer; a transient one is not. */
  remoteErrorSettled?: boolean;
}) {
  const {
    stateFilter,
    onStateFilter,
    stateOptions = OPEN_CLOSED_OPTIONS as unknown as StateOptions<S>,
    newMenu,
    filterSlot,
    toolbarActions,
    presetControl,
    lensControl,
    filterRef,
    filterText,
    onFilterText,
    onListKeyDown,
    localRead,
    stateLocal,
    visibleLocal,
    localKey,
    isLocalActive,
    onSelectLocal,
    renderLocalRow,
    localRowContextMenu,
    archivedLocalCount,
    showArchived,
    onToggleArchived,
    localCollapsed,
    remoteCollapsed,
    onToggleLocal,
    onToggleRemote,
    ghPending,
    ghProbeFailed,
    ghReady,
    remoteLabel = "GitHub",
    remoteNotReadySlot,
    listPending,
    repoPath,
    feature,
    stateRemote,
    visibleRemote,
    remoteKey,
    isRemoteActive,
    onSelectRemote,
    onRemoteHover,
    renderRemoteRow,
    remoteSkeletonRows,
    skeletonRowLines = 2,
    remoteError,
    remoteErrorSlot,
    remoteRetry,
    remotePaused,
    remoteFetching,
    remotePlaceholder,
    loadMoreFailed,
    onRetryLoadMore,
    remoteNote,
    remotePinned,
    remoteGroups,
    localNoun,
    remoteNoun,
    jira,
    jiraRetry,
    jiraDegradedAction,
    hasMore,
    onLoadMore,
    loadingMore,
    remoteCount,
    remoteCapped,
    noticeSlot,
    children,
    detailKey,
    scrollTab,
    scrollArrival,
    scrollFilter,
    remoteProbeAnswered,
    remoteErrorSettled,
  } = props;
  const findFromFilter = useFindFromFilter();

  const remoteRow = (item: R) => (
    <button
      type="button"
      key={remoteKey(item)}
      data-row={`remote:${remoteKey(item)}`}
      className={rowClass(isRemoteActive(item))}
      onClick={() => onSelectRemote(item)}
      onMouseEnter={() => onRemoteHover(item)}
    >
      {renderRemoteRow(item)}
    </button>
  );

  // Pinned rows share the remote rows' box and `data-row` namespace, so a strip
  // standing in for a real row hands its selection and focus straight over when
  // the real one arrives. The presentational arm is the same box with no button
  // semantics at all — never a lookalike with a dead handler.
  const pinnedBody = remotePinned?.items.map((item) => {
    const id = remotePinned.rowId(item);
    return id === null ? (
      <div key={remotePinned.key(item)} className={ROW_CLASS}>
        {remotePinned.render(item)}
      </div>
    ) : (
      <button
        type="button"
        key={remotePinned.key(item)}
        data-row={`remote:${id}`}
        className={rowClass(remotePinned.isActive(item))}
        onClick={() => remotePinned.onSelect(item)}
        onMouseEnter={() => remotePinned.onHover(item)}
      >
        {remotePinned.render(item)}
      </button>
    );
  });

  // Subsection headers indent one step under the provider header; the rows keep
  // the flat list's chrome so a grouped and an ungrouped list read the same.
  const remoteBody = remoteGroups
    ? remoteGroups.map((group) => (
        <Fragment key={group.key}>
          <SectionHeader
            label={group.label}
            title={group.title}
            collapsed={group.collapsed}
            onToggle={group.onToggle}
            count={group.count}
            showCount="always"
            className="pt-2 pb-1 pl-6"
          />
          {!group.collapsed && group.items.map(remoteRow)}
        </Fragment>
      ))
    : visibleRemote.map(remoteRow);

  // The empty-state line, or null where the pinned slot contradicts it: a
  // section saying it has no open pull requests directly under a strip that is
  // creating one is a flat contradiction. The FILTERED variant is unaffected —
  // "none match the filter" stays true beside a status strip.
  // The empty copy names the tab's LABEL, never its wire value ("unmerged" is
  // labelled Closed).
  const stateWord = stateOptions.labels[stateFilter].toLowerCase();
  const compactNew = stateOptions.values.length > 2;
  const remoteEmptyCopy = (() => {
    if (stateRemote.length > 0) return `No ${remoteNoun} match the filter.`;
    if (pinnedBody != null && pinnedBody.length > 0) return null;
    return `No ${stateWord} ${remoteNoun}.`;
  })();

  // Keyed on the DRAWN rows, the same set the caller's arrow-key registry walks.
  const remoteState = resolveRemoteSection({
    ghPending,
    ghReady,
    listPending,
    error: remoteError ?? false,
    rowCount: visibleRemote.length,
    paused: remotePaused,
    fetching: remoteFetching,
  });
  const remoteNotice = listNotice({
    noun: remoteNoun,
    failed: remoteState === "rows-degraded",
    offline: remoteState === "rows-offline",
    placeholder: remotePlaceholder ?? false,
    // Both degraded rungs are reached only with rows drawn.
    hasRows: true,
    loadMoreFailed: loadMoreFailed ?? false,
  });
  // Offline mounts no Retry: a retry while offline parks again at once, and
  // reconnecting resumes the read by itself.
  const remoteNoticeRetry: Record<ListNoticeCause, (() => void) | undefined> = {
    refresh: remoteRetry,
    "load-more": onRetryLoadMore,
    offline: undefined,
  };
  // ForgeNotReady's and the error slot's Retries reset a never-loaded read to
  // pending, swapping the card for skeletons. Keyed on the card being mounted,
  // a superset of its Retry: the edge still rescues only a Retry that held focus.
  const remoteRescue = useRetryFocusRescue(
    !remoteCollapsed &&
      (remoteState === "not-ready" || remoteState === "error"),
  );
  // Closing the detail unmounts whatever held focus there; the list is where
  // the keyboard continues. Runs in the commit that unmounts it (the key is the
  // deferred one the pane renders from), and takes only focus that was lost.
  // A clear made while the tab is hidden is seen on its next show (layout
  // effects replay then), so the list takes lost focus at that landing.
  const listHost = useRef<HTMLDivElement | null>(null);
  const { hostRef: rescueHostRef } = remoteRescue;
  // Mirrors the Load more row's mount condition below exactly, so the row
  // leaving under focus for any reason (a page ending the list or landing
  // capped, say) hands focus to the list.
  const loadMoreRescue = useRetryFocusRescue(
    !remoteCapped && !!hasMore && !!onLoadMore,
  );
  const { hostRef: loadMoreHostRef } = loadMoreRescue;
  const setListHost = useCallback(
    (node: HTMLDivElement | null) => {
      listHost.current = node;
      rescueHostRef(node);
      loadMoreHostRef(node);
    },
    [rescueHostRef, loadMoreHostRef],
  );
  const lastDetailKey = useRef(detailKey);
  useLayoutEffect(() => {
    const was = lastDetailKey.current;
    lastDetailKey.current = detailKey;
    if (was == null || detailKey !== null) return;
    if (focusIsLost()) listHost.current?.focus({ preventScroll: true });
  }, [detailKey]);
  const remoteContent = ((): ReactNode => {
    switch (remoteState) {
      case "offline":
        return (
          <p className="px-3 py-4 text-xs text-muted-foreground">
            {offlinePendingMessage(remoteNoun)}
          </p>
        );
      case "gh-skeleton":
        return (
          <ListRowSkeletons
            rows={ghProbeFailed ? 1 : remoteSkeletonRows}
            lines={skeletonRowLines}
            name={remoteNoun}
          />
        );
      case "not-ready":
        return (
          remoteNotReadySlot ?? (
            <ForgeNotReady
              repoPath={repoPath}
              feature={feature}
              retryRef={remoteRescue.retryRef}
            />
          )
        );
      case "list-skeleton":
        return (
          <ListRowSkeletons
            rows={remoteSkeletonRows}
            lines={skeletonRowLines}
            name={remoteNoun}
          />
        );
      case "error":
        return (
          // The slot's Retry is the caller's markup, so the box around it is
          // what records whether focus left with it.
          <div ref={remoteRescue.retryRef}>
            {remoteErrorSlot ?? (
              <p className="px-3 py-4 text-xs text-muted-foreground">
                Couldn't load {remoteNoun}.
              </p>
            )}
          </div>
        );
      case "empty":
        return (
          remoteEmptyCopy && (
            <p className="px-3 py-4 text-xs text-muted-foreground">
              {remoteEmptyCopy}
            </p>
          )
        );
      case "rows":
      case "rows-degraded":
      case "rows-offline":
        return remoteBody;
    }
  })();
  // The Jira section has no forge gate of its own, so it enters the ladder at
  // the list rung.
  const jiraState =
    jira &&
    resolveRemoteSection({
      ghPending: false,
      ghReady: true,
      listPending: jira.pending,
      error: jira.isError,
      rowCount: jira.items.length,
      paused: jira.paused,
      fetching: jira.fetching,
    });
  const scrollRoot = useRef<HTMLDivElement | null>(null);
  const filterScroll: ListFilterScroll | undefined = scrollFilter && {
    key: scrollFilter.key,
    drawn: scrollFilter.drawn,
    reveal: () => {
      const viewport = scrollAreaViewport(scrollRoot.current);
      if (scrollFilter.row === null || viewport === null) return false;
      // A pinned strip can share its row's key and renders before the list row, so
      // the last match is the one to reveal.
      const rows = viewport.querySelectorAll(
        `[data-row="${CSS.escape(scrollFilter.row)}"]`,
      );
      return revealRow(viewport, rows[rows.length - 1]);
    },
  };
  useListScroll({
    repoPath,
    tab: scrollTab ?? null,
    scroller: () => scrollAreaViewport(scrollRoot.current),
    // A forge that answered "not ready" (no remote, signed out, unsupported) is
    // settled; the same arm after a failed probe is not. So is a permanent list
    // error. Jira is a separate host: its error arm settles, so a broken link
    // never holds the list's restore.
    ready:
      (remoteCollapsed ||
        SCROLL_SETTLED.has(remoteState) ||
        (remoteState === "not-ready" && remoteProbeAnswered === true) ||
        (remoteState === "error" && remoteErrorSettled === true)) &&
      (jiraState === undefined ||
        jiraState === "error" ||
        SCROLL_SETTLED.has(jiraState)),
    arrival: scrollArrival,
    filter: filterScroll,
  });
  const jiraNotice = listNotice({
    noun: "Jira issues",
    failed: jiraState === "rows-degraded",
    offline: jiraState === "rows-offline",
    placeholder: false,
    hasRows: true,
    loadMoreFailed: false,
  });
  const jiraContent = ((): ReactNode => {
    if (!jira) return null;
    switch (jiraState) {
      case "offline":
        return (
          <p className="px-3 py-4 text-xs text-muted-foreground">
            {offlinePendingMessage("Jira issues")}
          </p>
        );
      case "error":
        return (
          jira.errorSlot ?? (
            <p className="px-3 py-4 text-xs text-muted-foreground">
              Couldn't load Jira issues.
            </p>
          )
        );
      case "empty":
        return (
          <p className="px-3 py-4 text-xs text-muted-foreground">
            {jira.emptyLabel}
          </p>
        );
      case "rows":
      case "rows-degraded":
      case "rows-offline":
        return jira.items.map((item) => (
          <button
            type="button"
            key={jira.itemKey(item)}
            data-row={`jira:${jira.itemKey(item)}`}
            className={rowClass(jira.isActive(item))}
            onClick={() => jira.onSelect(item)}
          >
            {jira.renderRow(item)}
          </button>
        ));
      default:
        // Jira rows are three-line (status chips · title · key/updated),
        // unlike this panel's own two-line issue rows — and chip-led with all
        // three lines flush, so no meta indent.
        return (
          <ListRowSkeletons
            rows={jira.skeletonRows}
            lines={3}
            name="Jira issues"
            indent={false}
          />
        );
    }
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The named container sits on this box because a container can't query
          itself, so the row below can't be its own. */}
      <div className={cn("border-b p-2", compactNew && "@container/gd-prhead")}>
        <div className="flex flex-wrap items-center gap-1">
          {/* Toolbar SEGMENTS run px-1.5 rather than the xs default px-2 — the
              scope row's five segments (the three scopes plus the fork lens pair)
              overflow the sidebar's default width by a pixel otherwise. The two
              switchers match this. display:contents keeps each segment an item
              of the row's flex, so they wrap one by one as before. */}
          <span
            role="group"
            aria-label={stateOptions.groupLabel}
            className="contents"
          >
            {stateOptions.values.map((s) => (
              <Button
                key={s}
                variant={stateFilter === s ? "secondary" : "ghost"}
                size="xs"
                className="px-1.5"
                aria-pressed={stateFilter === s}
                onClick={() => onStateFilter(s)}
              >
                {stateOptions.labels[s]}
              </Button>
            ))}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                compactNew ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label="New"
                    title="New"
                    className={cn("ml-auto", NEW_ICON_ONLY)}
                  >
                    <PlusIcon data-icon="inline-start" />
                    <span data-slot="new-label">New</span>
                    <CaretDownIcon data-icon="inline-end" />
                  </Button>
                ) : (
                  <Button variant="ghost" size="xs" className="ml-auto">
                    <PlusIcon data-icon="inline-start" />
                    New
                    <CaretDownIcon data-icon="inline-end" />
                  </Button>
                )
              }
            />
            <DropdownMenuContent align="end" className="min-w-56 max-w-80">
              {/* A disabled row's reason rides its label, and only there: a title
                  repeating it would be announced twice. */}
              <DropdownMenuItem
                disabled={newMenu.ghDisabled}
                title={newMenu.ghDisabled ? undefined : newMenu.ghReason}
                className={MENU_HELD_ROW_CLASS}
                onClick={newMenu.onGh}
              >
                {newMenu.ghLabel}
                {newMenu.ghDisabled &&
                  newMenu.ghReason &&
                  ` — ${newMenu.ghReason}`}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={newMenu.onLocal}>
                {newMenu.localLabel}
              </DropdownMenuItem>
              {newMenu.jiraLabel && newMenu.onJira && (
                <DropdownMenuItem onClick={newMenu.onJira}>
                  {newMenu.jiraLabel}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {filterSlot}
        </div>
        {/* Both scope controls render null on providers/repos that can't offer
            them, so this row must strip itself when empty — keep them BARE
            children: a wrapper element would defeat `empty:hidden`.
            With the Fork/Upstream pair, the five segments need 309.2px at
            px-1.5 (7.2px per glyph); below a 316px header (headroom for font
            load and rounding) the switchers' compact arm drops them to px-1 and
            shows Needs review as Review, 246px at the 271px floor. CSS-only,
            keyed on `group/scope` here and the lens switch's data-slot. */}
        <div className="group/scope mt-1 flex flex-wrap items-center gap-1 empty:hidden">
          {presetControl}
          {lensControl}
        </div>
      </div>
      {/* The search row hosts the extra controls: it always renders and its
          flexing input absorbs the width, whereas the scope row above is
          optional and hides itself when both controls render null. */}
      <div className="flex items-center gap-1 border-b p-2">
        <Input
          ref={filterRef}
          value={filterText}
          onChange={(e) => onFilterText(e.target.value)}
          onKeyDown={findFromFilter}
          placeholder="Search by title, #, author, or label"
          className="h-7 min-w-0 flex-1"
          autoComplete="off"
        />
        {toolbarActions}
      </div>
      {noticeSlot}
      {/* overflow-hidden: the vendored ScrollArea Root is upstream-faithful
          (`relative` only), so without containment the list's natural height
          leaks into the document once it exceeds the viewport (a window
          scrollbar over a black void). The Viewport still scrolls internally. */}
      <ScrollArea
        ref={scrollRoot}
        className={cn("min-h-0 flex-1 overflow-hidden", LANDING_RING_CLASS)}
      >
        <div
          // The host every remote arm swaps inside, so a Retry's focus lands
          // here, where the arrow keys still reach the list's nav.
          ref={setListHost}
          tabIndex={-1}
          data-landing-host
          className="outline-none"
          onKeyDown={onListKeyDown}
        >
          <SectionHeader
            label="Local"
            collapsed={localCollapsed}
            onToggle={onToggleLocal}
            count={
              localRead.data === undefined ? undefined : visibleLocal.length
            }
            className="pt-2 pb-1"
          />
          {!localCollapsed && (
            <>
              <DegradedListNotice
                noun={`local ${localNoun}`}
                degraded={isUnread(localRead)}
                message={`Couldn't load your local ${localNoun}.`}
                onRetry={() => void localRead.refetch()}
                className="py-2 text-xs"
              />
              {isUnread(localRead) ? null : visibleLocal.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {localRead.data === undefined
                    ? "Loading…"
                    : stateLocal.length > 0
                      ? `No local ${localNoun} match the filter.`
                      : `No ${stateWord} local ${localNoun}.`}
                </p>
              ) : (
                visibleLocal.map((item) => {
                  const row = (
                    <button
                      type="button"
                      data-row={`local:${localKey(item)}`}
                      className={rowClass(isLocalActive(item))}
                      onClick={() => onSelectLocal(item)}
                    >
                      {renderLocalRow(item)}
                    </button>
                  );
                  // The context-menu wrapper renders the same `<button>` as its
                  // trigger (no extra DOM node), so `data-row` stays intact for
                  // arrow-key nav. Bare row when no wrapper is supplied.
                  return (
                    <Fragment key={localKey(item)}>
                      {localRowContextMenu
                        ? localRowContextMenu(item, row)
                        : row}
                    </Fragment>
                  );
                })
              )}
              {archivedLocalCount > 0 && (
                <button
                  type="button"
                  onClick={onToggleArchived}
                  className="cursor-pointer px-3 py-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  {showArchived
                    ? "Hide archived"
                    : `Show archived (${archivedLocalCount})`}
                </button>
              )}
            </>
          )}

          <SectionHeader
            label={remoteLabel}
            collapsed={remoteCollapsed}
            onToggle={onToggleRemote}
            // Omit the count while the remote section is pending/not-ready — a
            // count then would be wrong or misleading; show it only once the
            // list is loaded.
            count={
              ghReady && !ghPending && !listPending
                ? visibleRemote.length
                : undefined
            }
            className="pt-3 pb-1"
          />
          {!remoteCollapsed && remoteNote && (
            <p className="px-3 pb-1 text-[11px] text-muted-foreground">
              {remoteNote}
            </p>
          )}
          {!remoteCollapsed && (
            <DegradedListNotice
              noun={remoteNoun}
              degraded={remoteNotice !== null}
              message={remoteNotice?.message}
              retryLabel={remoteNotice?.retryLabel}
              onRetry={
                remoteNotice ? remoteNoticeRetry[remoteNotice.cause] : undefined
              }
            />
          )}
          {!remoteCollapsed && pinnedBody}
          {!remoteCollapsed && remoteContent}

          {jira && (
            <>
              <div className="flex items-center gap-1 px-3 pt-3 pb-1">
                <p className="text-xs text-muted-foreground">{jira.header}</p>
                {jira.headerAction && (
                  <span className="ml-auto">{jira.headerAction}</span>
                )}
              </div>
              <DegradedListNotice
                noun="Jira issues"
                degraded={jiraNotice !== null}
                message={jiraNotice?.message}
                retryLabel={jiraNotice?.retryLabel}
                onRetry={
                  jiraNotice?.cause === "refresh" ? jiraRetry : undefined
                }
                extraAction={
                  jiraState === "rows-degraded" ? jiraDegradedAction : undefined
                }
              />
              {jiraContent}
            </>
          )}

          {/* "Load more" for the remote section, at the very bottom of the list.
              Only the remote list paginates (local + Jira load in full). */}
          {remoteCapped ? (
            <ListCapNote count={remoteCount ?? 0} noun={remoteNoun} />
          ) : (
            hasMore &&
            onLoadMore && (
              <LoadMoreRow
                rescueRef={loadMoreRescue.retryRef}
                count={remoteCount ?? 0}
                loading={loadingMore ?? false}
                onLoadMore={onLoadMore}
              />
            )
          )}
        </div>
      </ScrollArea>

      {children}
    </div>
  );
}
