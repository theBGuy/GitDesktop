import {
  CaretDownIcon,
  CaretRightIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type TouchEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { useRelativeNow } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { useAgentNumbers } from "@/features/agent/agentNumber";
import type { SessionSummary } from "@/features/agent/contract";
import {
  ensureWatching,
  groupOf,
  type SessionGroup,
  sessionLabel,
  useAgentStore,
  useSessionGroups,
} from "@/features/agent/store";
import { useNamesTaken } from "@/features/agent/store/branch-row";
import { openNewSession } from "@/features/agent/store/entry";
import {
  askedBy,
  byNewest,
  sideChatsByParent,
  sideNewsOf,
  waitingAsked,
} from "@/features/agent/store/side";
import { askedName } from "@/features/agent/store/use-asked";
import { useBranchFollow } from "@/features/agent/store/use-branch-follow";
import { agentShown } from "@/features/agent/words/copy";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { SnapshotMark } from "@/features/diff/snapshot-mark";
import { useFindFromFilter } from "@/features/find/use-find-scope";
import { useReconcileLocalPrs } from "@/features/pulls/useReconcileLocalPrs";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import {
  openContextMenuFromKey,
  suppressContextMenu,
} from "@/lib/context-menu";
import { presentError } from "@/lib/error-summary";
import {
  bindingKey,
  hasChordModifier,
  hasModifier,
  isImeKeydown,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { useMenuKeyFollowUpCanceller } from "@/lib/menu-key-follow-up";
import { usePrAuditByBranch } from "@/lib/pulls/audit";
import { useListFilter } from "@/lib/stores/list-filters";
import { revealRow, useListScroll } from "@/lib/stores/list-scroll";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { cn } from "@/lib/utils";
import { ImportLine } from "./ImportLine";
import { pickFound } from "./pick";
import { RowMenuItems } from "./RowMenu";
import { ScheduleLine } from "./ScheduleLine";
import { rowClock, SessionRow } from "./SessionRow";
import {
  type ConversationSearch,
  matchesRow,
  useConversationSearch,
} from "./search";
import { createTypeahead, findTyped } from "./typeahead";
import { useHeldPlace } from "./use-held-place";
import { findRow, rowOf, useRowFocus } from "./use-row-focus";
import { useRowHotkeys } from "./use-row-hotkeys";

const HEADING_CLASS =
  "px-3 pt-[9px] pb-1 text-[11px] leading-4 font-medium text-muted-foreground";

/** Said on the row that leads there. */
const whereFound = (one: SessionSummary): string =>
  askedBy(one) === null
    ? "In a side chat"
    : `In what it asked ${agentShown(one)}`;

/** Every session of a repository in one list: what waits for the user first, then what
 *  works, what is ready, what is snoozed and what is over. */
export function AgentSidebar({ repoPath }: { repoPath: string }) {
  const listState = useAgentStore((s) => s.listState);
  const listError = useAgentStore((s) => s.listError);
  const activeId = useAgentStore((s) => s.activeId);
  const isImporting = useAgentStore((s) => s.importState?.running ?? false);
  const groups = useSessionGroups(repoPath);
  const sideChats = sideChatsByParent(useAgentStore((s) => s.summaries));
  const now = useRelativeNow();
  useEffect(() => {
    void ensureWatching();
  }, []);

  const [query, setQuery] = useListFilter(repoPath, "sessionsSearch");
  const text = query.trim();
  const search = useConversationSearch(text);
  const numbers = useAgentNumbers((s) => s.numbers);
  const [folded, setFolded] = useState(false);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const isHit = (one: SessionSummary) =>
    search.found.has(one.id) || matchesRow(one, text, numbers[one.id]);
  /** The conversation beside a session that the search found in its place, by the session. */
  const found = new Map<string, SessionSummary>();
  if (text)
    for (const { id } of groups.flatMap(({ rows }) =>
      rows.filter((one) => !isHit(one)),
    )) {
      const one = sideChats.get(id)?.toSorted(byNewest).find(isHit);
      if (one) found.set(id, one);
    }
  const pick = (id: string) => pickFound(id, found.get(id)?.id);
  const shown = shownGroups(groups, {
    folded,
    staysShown: (summary) =>
      summary.pinned ||
      summary.id === activeId ||
      // A side chat's news changes no group and no count, so only this row leads there.
      sideNewsOf(sideChats.get(summary.id)) !== null ||
      // Its age took it there under the user's hands, so the fold waits for the focus.
      (summary.id === focusedId && groupOf(summary, now) !== "earlier"),
    matches: text
      ? // A hit in a side chat, which has no row, counts for the session that leads to it.
        (summary) => isHit(summary) || found.has(summary.id)
      : null,
  });
  const rows = shown.flatMap((group) => group.rows);
  const ids = rows.map(({ id }) => id);

  useReconcileLocalPrs(repoPath);
  useBranchFollow(repoPath);
  const audited = groups.flatMap(({ rows }) =>
    rows.filter(({ kept, workspace }) => kept && workspace.branch !== ""),
  );
  const audits = usePrAuditByBranch(repoPath, audited.length > 0);
  const taken = useNamesTaken(repoPath, audited, audited.length > 0);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Ahead of `useListScroll`: both write the offset, and a filter's move must come last.
  const heldPlace = useHeldPlace(() => listRef.current, isImporting);
  const scrollFilter = {
    key: text,
    // The title matches are this text's rows, so nothing waits for the conversations.
    drawn: true,
    reveal: () =>
      revealRow(
        listRef.current,
        findRow(listRef.current, activeId ?? undefined),
      ),
  };
  useListScroll({
    repoPath,
    tab: "agent",
    scroller: () => listRef.current,
    ready: listState === "ready",
    filter: scrollFilter,
  });
  const { lastId, onFocus, onBlur } = useRowFocus({
    list: () => listRef.current,
    ids,
    visit: useRepoVisitKey(repoPath),
    first: ids.find((id) => id === activeId) ?? ids[0],
    fallback: () => searchRef.current,
    onHold: setFocusedId,
  });
  const findFromFilter = useFindFromFilter();
  const failed = listState === "failed";
  const loadRetry = useRetryFocusRescue(failed);
  const searchRetry = useRetryFocusRescue(search.state === "failed");

  useHotkeyAction("agent-new-session", () => openNewSession(repoPath));
  useHotkeyAction("agent-plan", () =>
    openNewSession(repoPath, { start: { access: "plan" } }),
  );
  useHotkeyAction("agent-research", () =>
    openNewSession(repoPath, { start: { access: "research" } }),
  );
  // A search looks past the fold, so there is nothing to flip.
  useHotkeyAction(
    "agent-toggle-list-tab",
    () => setFolded((was) => !was),
    !text,
  );
  useHotkeyAction("focus-filter", () => searchRef.current?.focus());
  useRowHotkeys(now);

  // The one tab stop among the rows.
  const stop = [activeId, lastId].find((id) => id !== null && ids.includes(id));
  const stopId = stop ?? ids[0];

  // The bare keys the user gave to actions: those stay the actions'.
  const takenKeys = new Set(
    [...useEffectiveBindings().values()].flatMap((binding) =>
      binding === null || hasModifier(binding) ? [] : [bindingKey(binding)],
    ),
  );
  const [typeahead] = useState(createTypeahead);
  const armMenuKeyFollowUp = useMenuKeyFollowUpCanceller();
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    // A menu item's Enter, still held, would press the row that got the focus back.
    ignoreHeldEnter(e);
    if (hasChordModifier(e) || isImeKeydown(e)) return;
    const row = rowOf(e.target);
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      if (!row) return;
      openContextMenuFromKey(row);
      if (e.key === "ContextMenu") armMenuKeyFollowUp();
      return;
    }
    // Focus can be on a row that isn't the open one, after a landing or a right-click.
    const from = row?.dataset.row ?? stop;
    const activeIndex = from ? ids.indexOf(from) : -1;
    if (row && e.key.length === 1 && e.key !== " ") {
      if (takenKeys.has(e.key.toLowerCase())) return;
      const at = findTyped(
        rows.map(sessionLabel),
        activeIndex,
        typeahead(e.key, e.timeStamp),
      );
      if (at < 0) return;
      pick(ids[at]);
      const found = findRow(e.currentTarget, ids[at]);
      found?.focus();
      found?.scrollIntoView({ block: "nearest" });
      return;
    }
    listKeyboardNav({
      items: ids,
      activeIndex,
      onActivate: pick,
      rowKey: (id) => id,
    })(e);
  }

  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuNow, setMenuNow] = useState(now);
  const menuSummary = useAgentStore((s) =>
    menuId === null ? undefined : s.summaries[menuId],
  );
  // A session that goes away takes its menu along, and so does its repository.
  if (menuOpen && menuSummary?.repoPath !== repoPath) setMenuOpen(false);
  const { waitClosed, onOpenChangeComplete } = useCloseSettled(menuOpen);
  function onContextMenu(e: MouseEvent) {
    const row = rowOf(e.target);
    if (!row) {
      suppressContextMenu(e);
      return;
    }
    // WebKit doesn't focus a pressed button, and the menu gives focus back to the row.
    row.focus({ preventScroll: true });
    setMenuId(row.dataset.row ?? null);
  }
  // A long press opens the menu from Base UI's own timer, with no `contextmenu` event.
  // Off the rows, stopping the touch keeps that timer from starting.
  function onTouchStart(e: TouchEvent) {
    const row = rowOf(e.target);
    if (row) setMenuId(row.dataset.row ?? null);
    else e.stopPropagation();
  }

  const retryLoad = (
    <Button
      ref={loadRetry.retryRef}
      size="xs"
      variant="outline"
      className="text-foreground"
      aria-label="Retry loading sessions"
      onClick={() => void ensureWatching()}
    >
      Retry
    </Button>
  );
  const body = (() => {
    switch (true) {
      case groups.length > 0 && rows.length > 0:
      case groups.length > 0 && !text:
        return (
          <>
            {failed && (
              <div className="flex items-start gap-2 border-b px-3 py-2">
                <LoadFailure error={listError} />
                {retryLoad}
              </div>
            )}
            {shown.flatMap((group) => [
              <GroupHeading
                key={`group:${group.key}`}
                group={group}
                fold={
                  group.key === "earlier" && !text
                    ? { folded, toggle: () => setFolded(!folded) }
                    : null
                }
              />,
              // Keyed over the whole list, so a row that changes groups keeps its
              // element, and with it the focus.
              ...group.rows.map((summary) => {
                const beside = sideChats.get(summary.id);
                const askedSince = waitingAsked(beside)?.since;
                const inPlace = found.get(summary.id);
                return (
                  <SessionRow
                    key={summary.id}
                    summary={summary}
                    clock={rowClock(summary, now, askedSince)}
                    askedSince={askedSince}
                    foundId={inPlace?.id}
                    foundIn={inPlace && whereFound(inPlace)}
                    audit={
                      summary.kept && !taken.includes(summary.id)
                        ? audits.get(summary.workspace.branch)
                        : undefined
                    }
                    side={sideNewsOf(beside)}
                    asked={askedName(beside)}
                    active={summary.id === activeId}
                    tabStop={summary.id === stopId}
                  />
                );
              }),
            ])}
          </>
        );
      case groups.length > 0:
        // The search line says so.
        return null;
      case failed:
        return (
          <Centered>
            <LoadFailure error={listError} />
            {retryLoad}
          </Centered>
        );
      // There may be some, and nobody knows it yet.
      case listState === "loading" || isImporting:
        return <ListRowSkeletons rows={6} lines={2} name="sessions" />;
      default:
        return (
          <Centered>
            <SparkleIcon aria-hidden className="size-7" />
            <div className="space-y-1">
              <p className="text-xs font-medium text-foreground">
                No sessions yet
              </p>
              <p>
                Ask for a change, a plan or an answer. Each session keeps its
                own conversation here.
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="text-foreground"
              onClick={() => openNewSession(repoPath)}
            >
              <PlusIcon />
              New
            </Button>
          </Centered>
        );
    }
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b py-2 pr-2 pl-3">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <MagnifyingGlassIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              ref={(node) => {
                searchRef.current = node;
                loadRetry.hostRef(node);
                searchRetry.hostRef(node);
              }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={findFromFilter}
              placeholder="Search sessions"
              aria-label="Search sessions"
              className="h-7 pl-7"
            />
          </div>
          <Button
            size="sm"
            variant={activeId === null ? "secondary" : "outline"}
            aria-current={activeId === null ? "true" : undefined}
            onClick={() => openNewSession(repoPath)}
          >
            <PlusIcon />
            New
          </Button>
        </div>
        <SearchLine
          search={search}
          empty={text !== "" && groups.length > 0 && rows.length === 0}
          retryRef={searchRetry.retryRef}
        />
      </div>
      <ContextMenu
        open={menuOpen}
        onOpenChange={(open) => {
          setMenuOpen(open);
          if (open) setMenuNow(now);
        }}
        onOpenChangeComplete={onOpenChangeComplete}
      >
        <ContextMenuTrigger
          render={
            <div
              ref={listRef}
              role="group"
              aria-label="Sessions"
              // Chromium makes a scroller without a focusable child a tab stop.
              tabIndex={-1}
              {...heldPlace.handlers}
              onContextMenuCapture={onContextMenu}
              onTouchStartCapture={onTouchStart}
              onKeyDown={onKeyDown}
              onFocus={onFocus}
              onBlur={onBlur}
              className={cn(
                "relative min-h-0 flex-1 overflow-y-auto py-1 outline-none",
                isImporting && "[overflow-anchor:none]",
              )}
            />
          }
        >
          <SnapshotMark
            // A heading that comes or goes moves the rows too.
            on={JSON.stringify([
              shown.map(({ key, rows }) => [key, ...rows.map(({ id }) => id)]),
              failed,
            ])}
            read={heldPlace.read}
          />
          {body}
        </ContextMenuTrigger>
        <ContextMenuContent
          className="min-w-44"
          finalFocus={() => findRow(listRef.current, menuId ?? undefined)}
        >
          {menuSummary && (
            <RowMenuItems
              summary={menuSummary}
              foundId={found.get(menuSummary.id)?.id}
              now={menuNow}
              waitClosed={waitClosed}
            />
          )}
        </ContextMenuContent>
      </ContextMenu>
      <ImportLine />
      <ScheduleLine repoPath={repoPath} />
    </div>
  );
}

type ShownGroup = SessionGroup & {
  /** What the heading counts: the folded rows too. */
  count: number;
};

/** The groups as drawn. A search looks past the fold; folded, "Earlier" still shows the
 *  rows that `staysShown` names. */
function shownGroups(
  groups: SessionGroup[],
  {
    folded,
    staysShown,
    matches,
  }: {
    folded: boolean;
    staysShown: (summary: SessionGroup["rows"][number]) => boolean;
    matches: ((summary: SessionGroup["rows"][number]) => boolean) | null;
  },
): ShownGroup[] {
  return groups.flatMap((group) => {
    if (matches) {
      const rows = group.rows.filter(matches);
      return rows.length > 0 ? [{ ...group, rows, count: rows.length }] : [];
    }
    const rows =
      folded && group.key === "earlier"
        ? group.rows.filter(staysShown)
        : group.rows;
    return [{ ...group, rows, count: group.rows.length }];
  });
}

function GroupHeading({
  group: { label, count },
  fold,
}: {
  group: ShownGroup;
  fold: { folded: boolean; toggle: () => void } | null;
}) {
  const words = (
    <>
      {label} <span className="font-normal tabular-nums">{count}</span>
    </>
  );
  if (!fold) return <h3 className={HEADING_CLASS}>{words}</h3>;
  const Caret = fold.folded ? CaretRightIcon : CaretDownIcon;
  return (
    <h3>
      <button
        type="button"
        aria-expanded={!fold.folded}
        onClick={fold.toggle}
        className={`${HEADING_CLASS} flex w-full items-center gap-1 text-left outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset`}
      >
        <span>{words}</span>
        <Caret aria-hidden className="ml-auto size-3 shrink-0" />
      </button>
    </h3>
  );
}

const NOTHING = "Nothing matches your search.";
/** `none` = what it says when no row is left. Until the conversations answered, nothing is
 *  known to be missing. */
const SEARCH_WORDS: Record<
  ConversationSearch["state"],
  { some: string; none: string }
> = {
  off: { some: "", none: NOTHING },
  searching: {
    some: "Searching the conversations…",
    none: "Searching the conversations…",
  },
  answered: { some: "", none: NOTHING },
  failed: {
    some: "Couldn't search the conversations.",
    none: "Couldn't search the conversations.",
  },
};

/** Keeps its place while the query is asked for, so an answer never moves the rows. */
function SearchLine({
  search: { state, retry },
  empty,
  retryRef,
}: {
  search: ConversationSearch;
  empty: boolean;
  retryRef: Ref<HTMLButtonElement>;
}) {
  return (
    <div
      className={
        state === "off" && !empty
          ? "sr-only"
          : "mt-1.5 flex min-h-6 items-center justify-between gap-2 text-[11px] text-muted-foreground"
      }
    >
      <p role="status">{SEARCH_WORDS[state][empty ? "none" : "some"]}</p>
      {state === "failed" && (
        <Button
          ref={retryRef}
          size="xs"
          variant="outline"
          className="text-foreground"
          aria-label="Retry search"
          onClick={retry}
        >
          Retry
        </Button>
      )}
    </div>
  );
}

function LoadFailure({ error }: { error: unknown }) {
  return (
    <div role="alert" className="min-w-0 flex-1 space-y-1 text-[11px]">
      <p className="font-medium text-foreground">
        Couldn't load your sessions.
      </p>
      <p className="break-words text-muted-foreground">
        {presentError(error).summary}
      </p>
    </div>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-3 p-6 text-center text-[11px] leading-relaxed text-muted-foreground">
      {children}
    </div>
  );
}
