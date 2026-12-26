import { Popover } from "@base-ui/react/popover";
import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  DotsThreeIcon,
  FlagIcon,
  TagIcon,
} from "@phosphor-icons/react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  ignoreHeldEnter,
  rowFormSwapKey,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DetailTitleRow } from "@/components/detail-title-row";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ForgeUserAvatar } from "@/components/forge-user-avatar";
import { LoadFailed } from "@/components/load-failed";
import { Markdown } from "@/components/markdown/markdown";
import type { MarkdownEditorHandle } from "@/components/markdown-editor";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { RelativeTime } from "@/components/relative-time";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { CommentComposer } from "@/features/conversations/CommentComposer";
import { CommentEditor } from "@/features/conversations/CommentEditor";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import { ConversationScrollArea } from "@/features/conversations/ConversationScrollArea";
import {
  detailNoticeMessage,
  emptyPickerCopy,
  offlinePendingMessage,
  refreshFailed,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import { useEditorCloseLanding } from "@/features/conversations/Thread";
import { useThreadJumpHotkeys } from "@/features/conversations/useThreadJumpHotkeys";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { useFindScope } from "@/features/find/use-find-scope";
import { JiraIssueSidebar } from "@/features/issues/JiraIssueSidebar";
import { ISSUE_SWITCH_LOADING_REASON } from "@/features/issues/RemoteIssueViewParts";
import { clipTitleFromText } from "@/lib/clip-title";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import { type PendingRepoWrite, pendingWriteMatching } from "@/lib/git/queries";
import type { ForgeUserRef } from "@/lib/git/types";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { formatHmDelta, isValidJiraDuration } from "@/lib/jira/duration";
import {
  type JiraWriteKind,
  type JiraWriteVars,
  useJiraAssign,
  useJiraComment,
  useJiraCommentDelete,
  useJiraCommentEdit,
  useJiraDeleteWorklog,
  useJiraIssue,
  useJiraLabels,
  useJiraLink,
  useJiraLogWork,
  useJiraPermissions,
  useJiraPriorities,
  useJiraSetLabels,
  useJiraSetOriginalEstimate,
  useJiraSetPriority,
  useJiraSetRemainingEstimate,
  useJiraTransition,
  useJiraTransitions,
  useJiraTransitionTo,
  useJiraUpdateWorklog,
  useJiraUserSearch,
  usePendingJiraWrites,
} from "@/lib/jira/queries";
import type { JiraLink } from "@/lib/jira/store";
import {
  type JiraComment,
  type JiraIssueDetails,
  type JiraStatusCategory,
  type JiraTimeTracking as JiraTimeTrackingData,
  type JiraTransitionResult,
  type JiraWorklog,
} from "@/lib/jira/types";
import {
  ACT_PENDING_REASON,
  COMMENT_EDIT_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
  pendingWriteReason,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { parseableDate } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { useKeyedEntityState } from "@/lib/use-keyed-entity-state";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";

/** Shown under a duration field, and as the reason its submit holds. */
const DURATION_FORMAT_REASON = "Enter a Jira duration like 3h 30m or 1d.";
/** The same pair of uses, for a worklog note emptied after it was set. */
const NOTE_REMOVED_REASON =
  "A note can't be removed once set — replace it, or delete this entry and log again.";

/** The `kind` write pending on `issueKey` (narrowed by `match`), read from the
 *  cache: the view and its keyed rows outlive or remount across an issue switch,
 *  so an observer would hold the wrong issue or release a write still running. */
function jiraHold<K extends JiraWriteKind>(
  writes: readonly PendingRepoWrite[],
  kind: K,
  issueKey: string,
  match: (vars: JiraWriteVars[K]) => boolean = () => true,
) {
  return pendingWriteMatching(
    writes,
    kind,
    (v: JiraWriteVars[K]) => v.issueKey === issueKey && match(v),
  );
}

/** The category icon + tone shared by the chip and every menu row (so meaning is
 *  never color-only). `done` → the closed/merged treatment; else open/success. */
function statusPresentation(category: JiraStatusCategory) {
  const done = category === "done";
  return {
    Icon: done ? CheckCircleIcon : CircleDashedIcon,
    tone: done ? "text-merged" : "text-success",
  };
}

/** The static status chip: category picks the open/closed icon+token, the REAL
 *  status name is the text. Used read-only, and as the trigger label inside the
 *  interactive StatusMenu. `interactive` adds the dropdown-affordance chevron. */
function StatusChip({
  category,
  name,
  interactive = false,
}: {
  category: JiraStatusCategory;
  name: string;
  interactive?: boolean;
}) {
  const { Icon, tone } = statusPresentation(category);
  return (
    <span className="inline-flex items-center gap-1 border px-1.5 py-0.5 text-[11px]">
      <Icon className={`size-3.5 shrink-0 ${tone}`} />
      {name}
      {interactive && <CaretDownIcon className="size-3 shrink-0 opacity-60" />}
    </span>
  );
}

/**
 * Interactive status picker: the chip becomes a DropdownMenu trigger, with
 * transitions fetched lazily on open (never on mount). Each item is a target
 * status; a self-transition back to the current status renders as a checked,
 * non-interactive row. Selecting fires the optimistic transition mutation. Only
 * rendered when `transitionIssues` is permitted (the static chip covers the rest).
 */
function StatusMenu({
  repoPath,
  link,
  issueKey,
  identity,
  category,
  name,
  heldReason,
  stale,
  transitionTo,
}: {
  repoPath: string;
  link: JiraLink;
  issueKey: string;
  /** The issue across repositories and Jira sites. The menu acts only for the
   *  one it opened on: a switch closes it. */
  identity: string;
  category: JiraStatusCategory;
  name: string;
  /** Why the picker is held (a write in flight or parked, offline, or the issue
   *  still loading); the trigger stays focusable and says so. */
  heldReason: string | undefined;
  /** `name` and `category` are a previously selected issue's: an open menu
   *  closes, and a pick while it animates out writes nothing. */
  stale: boolean;
  transitionTo: ReturnType<typeof useJiraTransitionTo>;
}) {
  // No `key` per issue instead: a remount would drop the trigger's focus. The
  // reset keeps a switch away and back from reopening the menu.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === identity && !stale;
  if (openFor !== null && !open) setOpenFor(null);
  const transitions = useJiraTransitions(repoPath, link, issueKey, open);

  async function apply(t: {
    id: string;
    toStatusName: string;
    toStatusCategory: JiraStatusCategory;
  }) {
    // The items stay pressable while the menu animates out.
    if (!open) return;
    // A transition held rather than parked, like a forge close: a parked one
    // would move the issue whenever the connection returns.
    if (refuseWhileOffline()) return;
    let result: JiraTransitionResult;
    try {
      result = await transitionTo.mutateAsync({
        issueKey,
        transitionId: t.id,
        toStatusName: t.toStatusName,
        toStatusCategory: t.toStatusCategory,
      });
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success(`${issueKey} · ${result.statusName}`);
  }

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => setOpenFor(next ? identity : null)}
    >
      <DropdownMenuTrigger
        aria-label={`Status: ${name}. Change status`}
        render={
          <DisabledReasonButton
            variant="ghost"
            disabled={heldReason !== undefined}
            reason={heldReason}
            // Strips the button chrome: the chip is the whole affordance.
            className="h-auto cursor-pointer p-0 font-normal hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent"
          />
        }
      >
        <StatusChip category={category} name={name} interactive />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        {/* Data first: loaded transitions outlive a failed or parked refetch,
            and a failure's retry row sits under them. */}
        {transitions.data === undefined ? (
          transitions.isPaused ? (
            <DropdownMenuItem disabled>
              {offlinePendingMessage("transitions")}
            </DropdownMenuItem>
          ) : refreshFailed(transitions) ? null : (
            <DropdownMenuItem disabled>Loading transitions…</DropdownMenuItem>
          )
        ) : transitions.data.length === 0 ? (
          <DropdownMenuItem disabled>No transitions available</DropdownMenuItem>
        ) : (
          transitions.data.map((t) => {
            const { Icon, tone } = statusPresentation(t.toStatusCategory);
            // A self-transition → checked, non-interactive current row.
            const isCurrent = t.toStatusName === name;
            if (isCurrent) {
              return (
                <DropdownMenuCheckboxItem key={t.id} checked disabled>
                  <Icon className={`size-3.5 shrink-0 ${tone}`} />
                  {t.toStatusName}
                </DropdownMenuCheckboxItem>
              );
            }
            return (
              <DropdownMenuItem key={t.id} onClick={() => void apply(t)}>
                <Icon className={`size-3.5 shrink-0 ${tone}`} />
                {t.toStatusName}
              </DropdownMenuItem>
            );
          })
        )}
        {refreshFailed(transitions) && (
          <DropdownMenuItem
            // Base UI item: onClick fires the action (Radix-style onSelect
            // TYPECHECKS — it's the DOM text-selection event — but never fires
            // on click); closeOnClick={false} keeps the menu open for retry.
            closeOnClick={false}
            onClick={() => transitions.refetch()}
          >
            Couldn't load transitions — retry
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A muted issue-type icon + name, part of the meta row. Jira serves a small
 *  square type glyph; rendered through the vendored Avatar primitives (the repo's
 *  image idiom) so it degrades to the type's initial when the glyph won't load. */
export function IssueTypeMeta({
  iconUrl,
  name,
}: {
  iconUrl: string;
  name: string;
}) {
  if (!name) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <Avatar size="sm" className="size-3.5 shrink-0 rounded-none">
        {iconUrl && <AvatarImage src={iconUrl} alt="" />}
        <AvatarFallback className="rounded-none text-[8px]">
          {name.charAt(0).toUpperCase()}
        </AvatarFallback>
      </Avatar>
      {name}
    </span>
  );
}

/** A sentinel `ForgeUserRef` for the "Unassign" row (folded into the items list
 *  so the combobox's render function handles it uniformly). Its id can't collide
 *  with a real Jira accountId. */
const UNASSIGN: ForgeUserRef = {
  id: "__gd_unassign__",
  label: "Unassign",
  avatarUrl: "",
  isBot: false,
};

/**
 * Single-assignee picker for the meta row (Jira issues have exactly one
 * assignee): a compact combobox whose debounced query drives `jira_user_search`
 * and whose results are arrow-key walkable (Base UI Combobox — no hand-rolled
 * roving nav), plus an "Unassign" entry. Selecting fires the optimistic assign
 * mutation; the trigger placeholder reflects the live (optimistically-patched)
 * assignee. Only rendered when `assignIssues` is permitted.
 */
export function JiraAssigneePicker({
  repoPath,
  link,
  issueKey,
  assignee,
  stale,
}: {
  repoPath: string;
  link: JiraLink;
  issueKey: string;
  assignee: ForgeUserRef | null;
  /** `assignee` belongs to a previously selected issue: the picker holds. */
  stale: boolean;
}) {
  const assign = useJiraAssign(repoPath, link);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query.trim(), 250);

  const users = useJiraUserSearch(link, issueKey, debounced, open);
  // Offer Unassign first when someone is assigned; search results follow. Drop
  // users the backend couldn't resolve an accountId for (id === "") — they're
  // unassignable, and picking one would POST `{accountId: ""}` → 400 (an empty
  // id also slips past the no-op guard when clearing).
  const items: ForgeUserRef[] = [
    ...(assignee ? [UNASSIGN] : []),
    ...(users.data ?? []).filter((u) => u.id !== ""),
  ];

  async function apply(next: ForgeUserRef | null) {
    setOpen(false);
    setQuery("");
    if (stale) return;
    // Skip a no-op assign (re-picking the current assignee, or clearing an
    // already-empty one) so we never fire a redundant PUT.
    if ((next?.id ?? null) === (assignee?.id ?? null)) return;
    try {
      await assign.mutateAsync({ issueKey, assignee: next });
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success(next ? `Assigned to ${next.label}` : "Unassigned");
  }

  return (
    <Combobox
      open={open}
      onOpenChange={setOpen}
      items={items}
      itemToStringLabel={(u: ForgeUserRef) => u.label}
      value={null}
      onValueChange={(u: ForgeUserRef | null) => {
        if (u) void apply(u.id === UNASSIGN.id ? null : u);
      }}
      inputValue={query}
      onInputValueChange={setQuery}
      openOnInputClick
    >
      {/* A disabled input swallows its own `title`, so the wrapper carries it. */}
      <div
        title={stale ? ISSUE_SWITCH_LOADING_REASON : undefined}
        className={cn("w-fit", stale && "cursor-not-allowed")}
      >
        <ComboboxInput
          className="w-48"
          placeholder={assignee ? assignee.label : "Assign…"}
          showTrigger
          disabled={stale}
        />
      </div>
      <ComboboxContent>
        <ComboboxEmpty>
          {/* A new search keeps the previous key's results as placeholder, which
              is no answer for this one: it reads as still loading, or offline
              when parked. */}
          {emptyPickerCopy(
            {
              data: users.isPlaceholderData ? undefined : users.data,
              isPending: users.isPending || users.isPlaceholderData,
              isError: users.isError,
              isPaused: users.isPaused,
              isFetching: users.isFetching,
            },
            {
              noun: "users",
              loading: "Searching…",
              loadFailed: "Couldn't search users.",
              empty: "No matching users.",
            },
          )}
        </ComboboxEmpty>
        <ComboboxList>
          {(item: ForgeUserRef) =>
            item.id === UNASSIGN.id ? (
              <ComboboxItem
                key={item.id}
                value={item}
                className="text-muted-foreground"
              >
                Unassign
              </ComboboxItem>
            ) : (
              <ComboboxItem key={item.id} value={item}>
                <ForgeUserAvatar user={item} ghHost={null} />
                <span className="truncate" onMouseEnter={clipTitleFromText}>
                  {item.label}
                </span>
              </ComboboxItem>
            )
          }
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

/**
 * Compact priority picker (meta row), mirroring StatusMenu: options fetched
 * lazily on open (never on mount), each row rendering the priority icon through
 * the vendored Avatar primitives (initial fallback, like IssueTypeMeta).
 * Selecting fires the optimistic set-priority mutation. Only rendered when
 * `editIssues` is permitted.
 */
export function JiraPriorityMenu({
  repoPath,
  link,
  issueKey,
  priorityName,
  stale,
}: {
  repoPath: string;
  link: JiraLink;
  issueKey: string;
  priorityName: string;
  /** `priorityName` belongs to a previously selected issue: the menu holds. */
  stale: boolean;
}) {
  const [open, setOpen] = useState(false);
  const priorities = useJiraPriorities(link, open);
  const setPriority = useJiraSetPriority(repoPath, link);
  const settingPriority = jiraHold(
    usePendingJiraWrites(repoPath, link.siteHost),
    "set-priority",
    issueKey,
  );

  async function apply(p: { id: string; name: string }) {
    if (stale) return;
    // Skip a no-op re-pick of the current priority.
    if (p.name === priorityName || settingPriority) return;
    try {
      await setPriority.mutateAsync({
        issueKey,
        priorityId: p.id,
        priorityName: p.name,
      });
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success(`${issueKey} · ${p.name}`);
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        aria-label={
          priorityName
            ? `Priority: ${priorityName}. Change priority`
            : "Set priority"
        }
        render={
          <DisabledReasonButton
            variant="ghost"
            disabled={stale || settingPriority !== undefined}
            reason={(() => {
              switch (true) {
                case stale:
                  return ISSUE_SWITCH_LOADING_REASON;
                case settingPriority !== undefined:
                  return pendingWriteReason(
                    settingPriority.paused,
                    ACT_PENDING_REASON,
                  );
                default:
                  return undefined;
              }
            })()}
            // Strips the button chrome to a bare inline label: no border box,
            // and the meta row's own text weight, wrapping and color.
            className="h-auto cursor-pointer gap-1 border-0 p-0 font-normal whitespace-normal hover:bg-transparent hover:text-inherit aria-expanded:bg-transparent aria-expanded:text-inherit dark:hover:bg-transparent"
          />
        }
      >
        <FlagIcon className="size-3 shrink-0 opacity-60" />
        {priorityName || "Priority…"}
        <CaretDownIcon className="size-3 shrink-0 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        {/* Data first, like StatusMenu's: retained priorities outlive a failed
            or parked refetch, with the retry row under them. */}
        {priorities.data === undefined ? (
          priorities.isPaused ? (
            <DropdownMenuItem disabled>
              {offlinePendingMessage("priorities")}
            </DropdownMenuItem>
          ) : refreshFailed(priorities) ? null : (
            <DropdownMenuItem disabled>Loading priorities…</DropdownMenuItem>
          )
        ) : priorities.data.length === 0 ? (
          <DropdownMenuItem disabled>No priorities available</DropdownMenuItem>
        ) : (
          priorities.data.map((p) => (
            <DropdownMenuCheckboxItem
              key={p.id}
              checked={p.name === priorityName}
              // Base UI checkbox item: onClick drives the mutation (onSelect never
              // fires) and it toggles its own check. closeOnClick because checkbox
              // items default to staying OPEN — priority is single-select.
              closeOnClick
              onClick={() => void apply(p)}
            >
              <Avatar size="sm" className="size-3.5 shrink-0 rounded-none">
                {p.iconUrl && <AvatarImage src={p.iconUrl} alt="" />}
                <AvatarFallback className="rounded-none text-[8px]">
                  {p.name.charAt(0).toUpperCase()}
                </AvatarFallback>
              </Avatar>
              {p.name}
            </DropdownMenuCheckboxItem>
          ))
        )}
        {refreshFailed(priorities) && (
          <DropdownMenuItem
            // Base UI item: onClick fires the action (onSelect never does, see
            // StatusMenu); closeOnClick={false} keeps the menu open for retry.
            closeOnClick={false}
            onClick={() => priorities.refetch()}
          >
            Couldn't load priorities — retry
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Jira-local labels editor. Jira labels are freeform, colorless STRINGS, so this
 * is a Popover with LabelsPopover's grammar (draft while open, commit ONE
 * set-labels mutation on close when changed) adapted to strings: a filter input
 * that doubles as a create field, a checkbox list from `useJiraLabels`, and an
 * "Add …" row. Whitespace input is rejected inline (Jira constraint) via a field
 * warning, never a dead disabled control. Only rendered when `editIssues`.
 */
export function JiraLabelsPopover({
  repoPath,
  link,
  issueKey,
  labels,
  stale,
}: {
  repoPath: string;
  link: JiraLink;
  issueKey: string;
  labels: string[];
  /** `labels` belong to a previously selected issue. The draft seeds from them
   *  and a close saves the whole set, so the editor holds until they agree. */
  stale: boolean;
}) {
  const [open, setOpen] = useState(false);
  const known = useJiraLabels(link, open);
  const setLabels = useJiraSetLabels(repoPath, link);
  const [draft, setDraft] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const portalContainer = usePanelPortalContainer();

  // Jira labels can't contain whitespace — reject inline rather than let a bad
  // "create" slip through (the backend would 400).
  const trimmed = query.trim();
  const hasWhitespace = /\s/.test(trimmed);

  // Roving arrow-key navigation across the traversable rows (the "Add…" create
  // row, when present, then each option row — matching visual order). Each row
  // carries `data-label-row` and `tabIndex={-1}`; we move DOM focus between them
  // rather than tracking an active index in state, so the list and the Input
  // stay a single Tab stop while arrows walk the rows (house list-nav rule).
  function rows(): HTMLElement[] {
    const el = listRef.current;
    if (!el) return [];
    return [...el.querySelectorAll<HTMLElement>("[data-label-row]")];
  }
  function focusRow(index: number) {
    const list = rows();
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(index, list.length - 1));
    list[clamped]?.focus();
  }
  /** ArrowUp/Down within the row list; ArrowUp from the first row returns to the
   *  Input. Returns true when it handled the key. */
  function onRowKeyDown(e: ReactKeyboardEvent, index: number): boolean {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(index + 1);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (index === 0) inputRef.current?.focus();
      else focusRow(index - 1);
      return true;
    }
    return false;
  }

  function toggle(name: string, on: boolean) {
    setDraft((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  // Commit-on-close (INCLUDING Escape) is deliberate — it mirrors the app's
  // labels idiom (conversations/LabelsPopover) and GitHub's own labels UX,
  // deliberately NOT the explicit Save/Discard grammar used elsewhere. If that
  // idiom ever changes, both editors change together.
  function handleOpenChange(o: boolean) {
    if (stale) {
      setOpen(false);
      return;
    }
    if (o) {
      setDraft(new Set(labels));
      setQuery("");
      setOpen(true);
      return;
    }
    setOpen(false);
    // Commit only when the set actually changed, so opening/closing without an
    // edit never fires a redundant replace.
    const applied = new Set(labels);
    const changed =
      draft.size !== applied.size || [...draft].some((n) => !applied.has(n));
    if (changed) {
      void setLabels
        .mutateAsync({ issueKey, labels: [...draft].sort() })
        .catch(toastError);
    }
  }

  // The known labels filtered by the query, plus any drafted labels not in the
  // known set (e.g. just-created ones, or labels already on the issue that the
  // first page didn't return) so a checked draft label is always visible.
  const options = useMemo(() => {
    const all = new Set<string>([...(known.data ?? []), ...draft]);
    const q = trimmed.toLowerCase();
    return [...all]
      .filter((n) => !q || n.toLowerCase().includes(q))
      .sort((a, b) => a.localeCompare(b));
  }, [known.data, draft, trimmed]);

  // A park is not a failure: it offers no retry, which would only park again.
  const labelsFailed = refreshFailed(known);

  // Offer to create the typed label when it's a valid, non-existing string.
  const canCreate =
    trimmed.length > 0 &&
    !hasWhitespace &&
    !options.some((n) => n.toLowerCase() === trimmed.toLowerCase());

  function create() {
    if (!canCreate) return;
    toggle(trimmed, true);
    setQuery("");
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Popover.Root open={open} onOpenChange={handleOpenChange}>
        <Popover.Trigger
          render={
            <DisabledReasonButton
              variant="ghost"
              size="xs"
              aria-label="Edit labels"
              disabled={stale}
              reason={ISSUE_SWITCH_LOADING_REASON}
            />
          }
        >
          <TagIcon data-icon="inline-start" />
          Labels
        </Popover.Trigger>
        <Popover.Portal container={portalContainer}>
          <Popover.Positioner
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Popover.Popup className="w-64 rounded-none bg-popover p-2 text-popover-foreground shadow-md ring-1 ring-foreground/10">
              <p className="px-1 pb-1.5 text-xs font-medium">Labels</p>
              <Input
                ref={inputRef}
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // An input method's Enter and Arrow Down act on its own candidates.
                  if (isImeKeydown(e)) return;
                  if (e.key === "Enter" && canCreate) {
                    e.preventDefault();
                    // A held Enter repeats the press that confirmed the word.
                    if (!e.repeat) create();
                    return;
                  }
                  // ArrowDown drops focus into the row list (create row first
                  // when present, else the first option).
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    focusRow(0);
                  }
                }}
                placeholder="Filter or add a label…"
                aria-label="Filter or add a label"
                aria-invalid={hasWhitespace}
                className="h-7"
              />
              {hasWhitespace && (
                <p className="px-1 pt-1 text-[11px] text-destructive">
                  Labels can't contain spaces.
                </p>
              )}
              <div ref={listRef}>
                {canCreate && (
                  <button
                    type="button"
                    data-label-row
                    tabIndex={-1}
                    onClick={create}
                    onKeyDown={(e) => {
                      // Enter/Space activate the create row (it's a <button>, so
                      // the browser already fires onClick for both — just guard
                      // the arrows here). Its index is 0 (it renders first).
                      onRowKeyDown(e, 0);
                    }}
                    className="mt-1 flex w-full cursor-pointer items-center gap-2 px-1 py-1.5 text-left text-xs outline-none hover:bg-muted/60 focus-visible:bg-muted/60"
                  >
                    <TagIcon className="size-3 shrink-0" />
                    Add “{trimmed}”
                  </button>
                )}
                <div className="mt-1 max-h-56 overflow-y-auto pb-2">
                  {/* A failure's retry row sits under the options instead. */}
                  {options.length === 0 && !canCreate && !labelsFailed && (
                    <p className="px-1 py-1 text-xs text-muted-foreground">
                      {known.data === undefined
                        ? known.isPaused
                          ? offlinePendingMessage("labels")
                          : "Loading labels…"
                        : trimmed
                          ? "No matching labels."
                          : "This site has no labels."}
                    </p>
                  )}
                  {options.map((name, i) => {
                    // Traversal index: the create row (when present) is 0, so the
                    // option rows follow it.
                    const rowIndex = (canCreate ? 1 : 0) + i;
                    const checked = draft.has(name);
                    return (
                      // Roving-focus row: a checkbox stays visible (semantics
                      // unchanged) but the ROW is the focusable, arrow-navigable
                      // element (tabIndex={-1}); Space/Enter toggles the draft.
                      <div
                        key={name}
                        data-label-row
                        role="checkbox"
                        aria-checked={checked}
                        tabIndex={-1}
                        onClick={() => toggle(name, !checked)}
                        onKeyDown={(e) => {
                          if (onRowKeyDown(e, rowIndex)) return;
                          if (
                            (e.key === " " || e.key === "Enter") &&
                            !hasChordModifier(e)
                          ) {
                            e.preventDefault();
                            toggle(name, !checked);
                          }
                        }}
                        className="flex cursor-pointer items-center gap-2 px-1 py-1.5 text-xs outline-none hover:bg-muted/60 focus-visible:bg-muted/60"
                      >
                        <Checkbox checked={checked} tabIndex={-1} aria-hidden />
                        <span className="flex-1 truncate" title={name}>
                          {name}
                        </span>
                      </div>
                    );
                  })}
                  {/* Data first: the options above outlive a failed refetch, and
                      its retry is the last row, reachable by arrows like them. */}
                  {labelsFailed && (
                    <button
                      type="button"
                      data-label-row
                      tabIndex={-1}
                      onClick={() => known.refetch()}
                      onKeyDown={(e) => {
                        onRowKeyDown(e, (canCreate ? 1 : 0) + options.length);
                      }}
                      className="flex w-full cursor-pointer items-center px-1 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
                    >
                      Couldn't load labels — retry
                    </button>
                  )}
                </div>
              </div>
              <p className="mt-1 border-t px-1 pt-1.5 text-[11px] text-muted-foreground">
                Changes apply when this closes.
              </p>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {labels.map((label) => (
        <span
          key={label}
          className="border px-1.5 py-0.5 text-[11px] text-muted-foreground"
        >
          {label}
        </span>
      ))}
    </div>
  );
}

/**
 * One comment in the detail's comment list. With permission it grows an
 * always-visible compact "⋯" menu (never hover-revealed): Edit swaps the body
 * for a MarkdownEditor pre-filled with the comment's markdown (mod+enter
 * submits); Delete confirms first. The menu is absent entirely when neither
 * permission is granted. Editing state is LOCAL, so a background refetch never
 * wipes an open draft.
 */
export function JiraCommentItem({
  repoPath,
  link,
  issueKey,
  comment,
  isOwn,
  canEditOwn,
  canDeleteOwn,
  canEditAll,
  canDeleteAll,
  stale = false,
}: {
  repoPath: string;
  /** `null` during the link-pending window (a cached detail can still render
   *  before the link query settles) — the read-only body/header always render;
   *  the edit/delete affordances are simply absent until a link is present. */
  link: JiraLink | null;
  issueKey: string;
  comment: JiraComment;
  isOwn: boolean;
  /** Edit the viewer's OWN comment (EDIT_OWN_COMMENTS). */
  canEditOwn: boolean;
  /** Delete the viewer's OWN comment (DELETE_OWN_COMMENTS). */
  canDeleteOwn: boolean;
  /** Edit ANYONE's comment — project admins (EDIT_ALL_COMMENTS). */
  canEditAll: boolean;
  /** Delete ANYONE's comment — project admins (DELETE_ALL_COMMENTS). */
  canDeleteAll: boolean;
  /** The caller is rendering a previously selected issue, so this comment's id
   *  belongs to that one while the writes address the current `issueKey` — the
   *  menu is absent and the editor's save holds until they agree. */
  stale?: boolean;
}) {
  const edit = useJiraCommentEdit(repoPath, link);
  const del = useJiraCommentDelete(repoPath, link);
  // Keyed per comment, this row remounts idle on a return to its issue, so its
  // holds read the cache by the comment's own id.
  const jiraWrites = usePendingJiraWrites(repoPath, link?.siteHost);
  const onThisComment = (v: { commentId: string }) =>
    v.commentId === comment.id;
  const editHold = jiraHold(
    jiraWrites,
    "comment-edit",
    issueKey,
    onThisComment,
  );
  const deleteHold = jiraHold(
    jiraWrites,
    "comment-delete",
    issueKey,
    onThisComment,
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // The body the edit began from, so a refresh landing under an untouched
  // editor doesn't make Cancel ask.
  const [editBase, setEditBase] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const landing = useEditorCloseLanding(editing);
  function closeEditor() {
    landing.arm();
    setEditing(false);
  }

  // Own-scoped perms apply to the viewer's own comment; ALL-scoped perms (project
  // admins) apply to anyone's — so the affordance shows for others' comments too.
  const canEdit = (isOwn && canEditOwn) || canEditAll;
  const canDelete = (isOwn && canDeleteOwn) || canDeleteAll;
  // Edit/delete require a live link (the mutations key on its site). During the
  // link-pending window — and while the caller's issue is stale — the menu is
  // simply absent; the comment still renders.
  const showMenu = link !== null && !stale && (canEdit || canDelete);
  const authorId = useId();
  const edited =
    comment.updatedAt != null && comment.updatedAt !== comment.createdAt;

  function beginEdit() {
    setDraft(comment.bodyMd);
    setEditBase(comment.bodyMd);
    setEditing(true);
  }

  async function saveEdit(): Promise<boolean> {
    const body = draft.trim();
    // An editor opened before the switch would pair this comment's id with the
    // newly selected `issueKey`, which Jira routes as a 404.
    if (stale || editHold) return false;
    try {
      await edit.mutateAsync({ issueKey, commentId: comment.id, bodyMd: body });
    } catch (e) {
      toastError(e);
      return false;
    }
    closeEditor();
    return true;
  }

  async function doDelete() {
    if (stale || deleteHold) return;
    // The confirm dialog closes on the same tick as the request rather than on
    // its outcome — the hook removes the comment optimistically.
    const deleted = del.mutateAsync({ issueKey, commentId: comment.id });
    setConfirmDelete(false);
    try {
      await deleted;
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success("Comment deleted");
  }

  return (
    // While no menu shows (stale, link pending, permissions withdrawn) an
    // editor closing has nothing to return to and lands here: out of the Tab
    // order (a pointer press can still focus it, so only then), named by its
    // author and ringed when focus-visible.
    <div
      ref={landing.rootRef}
      {...(!showMenu && {
        tabIndex: -1,
        role: "group",
        "aria-labelledby": authorId,
      })}
      className="space-y-1 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <p className="flex items-center gap-2 text-xs">
        {comment.author && (
          <ForgeUserAvatar user={comment.author} ghHost={null} />
        )}
        <span id={authorId} className="font-medium">
          {comment.author?.label ?? "unknown"}
        </span>
        <span className="text-muted-foreground">
          <RelativeTime date={comment.createdAt} />
        </span>
        {edited && (
          <span className="text-muted-foreground italic">(edited)</span>
        )}
        {showMenu && !editing && (
          <>
            <span className="flex-1" />
            <DropdownMenu>
              <DropdownMenuTrigger
                ref={landing.triggerRef}
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Comment actions"
                    className="text-muted-foreground hover:text-foreground data-popup-open:text-foreground"
                  />
                }
              >
                <DotsThreeIcon className="size-4" weight="bold" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {canEdit && (
                  <DropdownMenuItem onClick={beginEdit}>Edit</DropdownMenuItem>
                )}
                {canDelete && (
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => setConfirmDelete(true)}
                  >
                    Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </p>
      {editing ? (
        <CommentEditor
          ariaLabel="Edit comment"
          value={draft}
          original={editBase}
          onChange={setDraft}
          onSubmit={saveEdit}
          onCancel={closeEditor}
          canSubmit={
            draft.trim().length > 0 && draft.trim() !== comment.bodyMd.trim()
          }
          heldReason={stale ? ISSUE_SWITCH_LOADING_REASON : undefined}
          pending={editHold !== undefined}
          pendingReason={pendingWriteReason(
            editHold?.paused ?? false,
            COMMENT_EDIT_PENDING_REASON,
          )}
          textareaClassName="max-h-48 min-h-16 resize-y"
        />
      ) : comment.bodyMd.trim() ? (
        <Markdown>{comment.bodyMd}</Markdown>
      ) : (
        <p className="text-xs text-muted-foreground italic">(empty comment)</p>
      )}
      <ConfirmDialog
        open={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        title="Delete comment?"
        body={
          isOwn
            ? "This permanently deletes your comment on this Jira issue. This cannot be undone."
            : "This permanently deletes this comment on this Jira issue. This cannot be undone."
        }
        confirmLabel="Delete comment"
        confirmVariant="destructive"
        pending={deleteHold !== undefined}
        paused={deleteHold?.paused ?? false}
        heldReason={stale ? ISSUE_SWITCH_LOADING_REASON : undefined}
        onConfirm={() => void doDelete()}
      />
    </div>
  );
}

/**
 * One worklog entry. Read-only for everyone; with the matching permission it
 * grows an always-visible Edit/Delete pair (never hover-revealed). Edit is an
 * inline row (duration + note prefilled, Enter commits, Esc cancels). The note
 * is send-only-when-changed; EMPTYING a previously non-empty note is blocked
 * with a warning — Jira cannot remove a note once set. Delete confirms.
 */
function JiraWorklogItem({
  repoPath,
  link,
  issueKey,
  worklog,
  isOwn,
  canEditOwn,
  canDeleteOwn,
  canEditAll,
  canDeleteAll,
  stale = false,
}: {
  repoPath: string;
  /** `null` during the link-pending window — the read-only row always renders;
   *  the edit/delete affordances are simply absent until a link is present. */
  link: JiraLink | null;
  issueKey: string;
  worklog: JiraWorklog;
  isOwn: boolean;
  /** Edit the viewer's OWN worklog (EDIT_OWN_WORKLOGS). */
  canEditOwn: boolean;
  /** Delete the viewer's OWN worklog (DELETE_OWN_WORKLOGS). */
  canDeleteOwn: boolean;
  /** Edit ANYONE's worklog — project admins (EDIT_ALL_WORKLOGS). */
  canEditAll: boolean;
  /** Delete ANYONE's worklog — project admins (DELETE_ALL_WORKLOGS). */
  canDeleteAll: boolean;
  /** The caller is rendering a previously selected issue, so this entry's id
   *  belongs to that one while the writes address the current `issueKey` — the
   *  actions are absent and the editor's save holds until they agree. */
  stale?: boolean;
}) {
  const update = useJiraUpdateWorklog(repoPath, link);
  const del = useJiraDeleteWorklog(repoPath, link);
  // Keyed per worklog, this row remounts idle on a return to its issue, so its
  // holds read the cache by the entry's own id.
  const jiraWrites = usePendingJiraWrites(repoPath, link?.siteHost);
  const onThisWorklog = (v: { worklogId: string }) =>
    v.worklogId === worklog.id;
  const saveHold = jiraHold(
    jiraWrites,
    "update-worklog",
    issueKey,
    onThisWorklog,
  );
  const saving = saveHold !== undefined;
  const savingReason = saveHold
    ? pendingWriteReason(saveHold.paused, ACT_PENDING_REASON)
    : undefined;
  const deleteHold = jiraHold(
    jiraWrites,
    "delete-worklog",
    issueKey,
    onThisWorklog,
  );
  const [editing, setEditing] = useState(false);
  const [durationDraft, setDurationDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Marked at the open, never the live `worklog`, which a refetch can change
  // under the open editor.
  const editBaseline = useTextBaseline<"duration" | "note">();
  // From the press: the cache's `saving` shows the write one notification late.
  const [ownSaving, setOwnSaving] = useState(false);
  // A failed save may still have landed, so the "keeps its current" sentence
  // is no longer certain for the rest of this edit session.
  const [saveFailed, setSaveFailed] = useState(false);
  const editGuard = useDiscardGuard({
    open: editing,
    isDirty: () =>
      editBaseline.changed({ duration: durationDraft, note: noteDraft }),
    prompt: {
      kind: "changes",
      body: saveFailed ? "" : "The worklog keeps its current time and note.",
    },
    onOpenChange: (next) => {
      if (!next) setEditing(false);
    },
  });
  // The Edit button and every exit of the editor it opens share one key, so
  // focus crosses the swap both ways instead of falling to <body>.
  const swapFocus = useConfirmSwapFocus();
  const editSwap = swapFocus(rowFormSwapKey("edit", worklog.id));

  // Own-scoped perms apply to the viewer's own entry; ALL-scoped perms (project
  // admins) apply to anyone's — so the affordance shows for others' entries too.
  const canEdit = (isOwn && canEditOwn) || canEditAll;
  const canDelete = (isOwn && canDeleteOwn) || canDeleteAll;
  // Edit/delete require a live link (the mutations key on its site). During the
  // link-pending window — and while the caller's issue is stale — the actions are
  // simply absent; the row still renders.
  const showActions = link !== null && !stale && (canEdit || canDelete);
  const hadNote = worklog.commentMd.trim().length > 0;

  const durationTrimmed = durationDraft.trim();
  const durationValid = isValidJiraDuration(durationTrimmed);
  const noteChanged = noteDraft !== worklog.commentMd;
  // Blocked: the user cleared a note that previously existed. Jira can't remove a
  // note once set — explain rather than silently drop or 400.
  const noteRemoved = hadNote && noteChanged && noteDraft.trim().length === 0;
  // An editor opened before the switch would pair this entry's id with the newly
  // selected `issueKey`, which Jira routes as a 404.
  const canSaveEdit =
    durationValid && !noteRemoved && !saving && !ownSaving && !stale;
  // The own save holds the text read-only, never natively disabled: a disabled
  // field drops the focus it holds to <body>.
  const editHeld = saving || ownSaving;
  // Which hold Save names, ranked like the log-work button's.
  const saveReason = (() => {
    switch (true) {
      case stale:
        return ISSUE_SWITCH_LOADING_REASON;
      case savingReason !== undefined:
        return savingReason;
      case ownSaving:
        return ACT_PENDING_REASON;
      case !durationValid:
        return DURATION_FORMAT_REASON;
      case noteRemoved:
        return NOTE_REMOVED_REASON;
      default:
        return undefined;
    }
  })();

  function beginEdit() {
    setDurationDraft(worklog.timeSpent);
    setNoteDraft(worklog.commentMd);
    editBaseline.mark({
      duration: worklog.timeSpent,
      note: worklog.commentMd,
    });
    setSaveFailed(false);
    setEditing(true);
  }

  async function saveEdit() {
    if (!canSaveEdit) return;
    setOwnSaving(true);
    try {
      await update.mutateAsync({
        issueKey,
        worklogId: worklog.id,
        timeSpent: durationTrimmed,
        // Send the note ONLY when it changed to non-empty text (unchanged ⇒
        // undefined = leave as-is). Emptying an existing note is blocked above;
        // a whitespace-only draft on a note-less entry degrades to duration-only
        // rather than tripping the backend's can't-remove-a-note error.
        commentMd:
          noteChanged && noteDraft.trim().length > 0 ? noteDraft : undefined,
      });
    } catch (e) {
      toastError(e);
      setSaveFailed(true);
      return;
    } finally {
      setOwnSaving(false);
    }
    setEditing(false);
  }

  // Escape is stopped too: a prompt's own Escape dismissal listens on
  // `document`. A held key repeats the press that already acted, and a held
  // editor refuses Escape: a read-only field still receives keys.
  function onEditKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    // An input method's Enter and Escape confirm or cancel its own word.
    if (isImeKeydown(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !editHeld) editGuard.requestClose();
      return;
    }
    if (e.key === "Enter" && !e.repeat && canSaveEdit) {
      e.preventDefault();
      void saveEdit();
    }
  }

  async function doDelete() {
    if (stale || deleteHold) return;
    // Unlike the optimistic comment delete, which closes its confirm at once,
    // this hook is non-optimistic: the row stays until the refetch, so the open
    // confirm is the only sign the delete is running or queued offline.
    try {
      await del.mutateAsync({ issueKey, worklogId: worklog.id });
    } catch (e) {
      toastError(e);
      setConfirmDelete(false);
      return;
    }
    toast.success("Worklog deleted");
    setConfirmDelete(false);
  }

  return (
    <div className="space-y-1">
      <p className="flex items-center gap-2 text-xs">
        {worklog.author && (
          <ForgeUserAvatar user={worklog.author} ghHost={null} />
        )}
        <span className="font-medium">
          {worklog.author?.label ?? "unknown"}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {worklog.timeSpent}
        </span>
        <span className="text-muted-foreground">
          <RelativeTime date={worklog.started} />
        </span>
        {showActions && !editing && (
          <>
            <span className="flex-1" />
            {canEdit && (
              <Button
                ref={editSwap}
                variant="ghost"
                size="xs"
                className="text-muted-foreground hover:text-foreground"
                aria-label="Edit worklog"
                onKeyDown={ignoreHeldEnter}
                onClick={beginEdit}
              >
                Edit
              </Button>
            )}
            {canDelete && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground hover:text-destructive"
                aria-label="Delete worklog"
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </Button>
            )}
          </>
        )}
      </p>
      {editing ? (
        <div className="space-y-1.5">
          <Input
            ref={editSwap}
            className="h-7"
            value={durationDraft}
            onChange={(e) => setDurationDraft(e.target.value)}
            onKeyDown={onEditKeyDown}
            placeholder="Time spent (e.g. 3h 30m)"
            aria-label="Edit time spent"
            aria-invalid={durationTrimmed.length > 0 && !durationValid}
            readOnly={editHeld}
          />
          <Input
            ref={editSwap}
            className="h-7"
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={onEditKeyDown}
            placeholder="Note (optional)"
            aria-label="Edit worklog note"
            readOnly={editHeld}
          />
          {durationTrimmed.length > 0 && !durationValid && (
            <p className="text-[11px] text-destructive">
              {DURATION_FORMAT_REASON}
            </p>
          )}
          {noteRemoved && (
            <p className="text-[11px] text-destructive">
              {NOTE_REMOVED_REASON}
            </p>
          )}
          <div className="flex items-center gap-2">
            <DisabledReasonButton
              ref={editSwap}
              size="xs"
              variant="outline"
              disabled={!canSaveEdit}
              reason={saveReason}
              onClick={() => void saveEdit()}
            >
              Save
            </DisabledReasonButton>
            <DisabledReasonButton
              ref={editSwap}
              size="xs"
              variant="ghost"
              disabled={editHeld}
              reason={savingReason ?? ACT_PENDING_REASON}
              onClick={() => editGuard.requestClose()}
            >
              Cancel
            </DisabledReasonButton>
          </div>
        </div>
      ) : (
        worklog.commentMd.trim() && <Markdown>{worklog.commentMd}</Markdown>
      )}
      <ConfirmDialog
        open={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        title="Delete worklog?"
        body={
          isOwn
            ? "This permanently deletes your logged work on this Jira issue and restores the remaining estimate. This cannot be undone."
            : "This permanently deletes this logged work on this Jira issue and restores the remaining estimate. This cannot be undone."
        }
        confirmLabel="Delete worklog"
        confirmVariant="destructive"
        pending={deleteHold !== undefined}
        paused={deleteHold?.paused ?? false}
        heldReason={stale ? ISSUE_SWITCH_LOADING_REASON : undefined}
        onConfirm={() => void doDelete()}
      />
    </div>
  );
}

/**
 * The permission-gated "Time tracking" section. Rendered ONLY when the feature
 * is enabled on the project (`timeTracking !== null`) — disabled ⇒ no section at
 * all, regardless of permissions. Shows Original/Remaining/Spent with a
 * spent-vs-original bar (values always spelled out, so meaning never rests on
 * bar color), then — per permission — log-work inputs, estimate editors, and the
 * worklog list. Mutations are NON-optimistic and the section re-fetches on
 * settle, so a typed value may differ from the server-derived truth that lands.
 */
export function JiraTimeTrackingSection({
  repoPath,
  link,
  issueKey,
  tracking,
  worklogs,
  worklogsTotal,
  viewerAccountId,
  issueUrl,
  canLogWork,
  canEditEstimates,
  canEditOwnWorklogs,
  canDeleteOwnWorklogs,
  canEditAllWorklogs,
  canDeleteAllWorklogs,
  stale = false,
}: {
  repoPath: string;
  link: JiraLink | null;
  issueKey: string;
  tracking: JiraTimeTrackingData;
  worklogs: JiraWorklog[];
  worklogsTotal: number;
  viewerAccountId: string | null;
  issueUrl: string;
  canLogWork: boolean;
  canEditEstimates: boolean;
  canEditOwnWorklogs: boolean;
  canDeleteOwnWorklogs: boolean;
  canEditAllWorklogs: boolean;
  canDeleteAllWorklogs: boolean;
  /** The caller is rendering a previously selected issue while writes address
   *  `issueKey`, so every write here holds until they agree. The log-work draft
   *  stays typeable: the caller keys this section per issue, so it is the new one's. */
  stale?: boolean;
}) {
  const logWork = useJiraLogWork(repoPath, link);
  const setOriginal = useJiraSetOriginalEstimate(repoPath, link);
  const setRemaining = useJiraSetRemainingEstimate(repoPath, link);
  // This issue's own writes, from the cache: the rail is keyed per issue, so a
  // return mid-write remounts it idle while the write runs on.
  const jiraWrites = usePendingJiraWrites(repoPath, link?.siteHost);
  const logHold = jiraHold(jiraWrites, "log-work", issueKey);
  const logging = logHold !== undefined;
  const originalHold = jiraHold(jiraWrites, "set-original-estimate", issueKey);
  const remainingHold = jiraHold(
    jiraWrites,
    "set-remaining-estimate",
    issueKey,
  );

  const [logDuration, setLogDuration] = useState("");
  const [logNote, setLogNote] = useState("");

  const originalSeconds = tracking.originalEstimateSeconds ?? 0;
  const spentSeconds = tracking.timeSpentSeconds ?? 0;
  // 0 seconds is treated the same as "none" in the display: after all worklogs
  // are deleted Jira lingers timeSpent as "0m"/0s (probed), and an unset field
  // is null/0 too — both read as "—".
  const originalStr = originalSeconds > 0 ? tracking.originalEstimate : null;
  const remainingStr =
    (tracking.remainingEstimateSeconds ?? 0) > 0
      ? tracking.remainingEstimate
      : null;
  const spentStr = spentSeconds > 0 ? tracking.timeSpent : null;

  // Progress + overage are only meaningful when both an estimate and spent exist.
  const pct =
    originalSeconds > 0
      ? Math.min(100, Math.round((spentSeconds / originalSeconds) * 100))
      : 0;
  const overSpent = originalSeconds > 0 && spentSeconds > originalSeconds;

  const logTrimmed = logDuration.trim();
  const logValid = isValidJiraDuration(logTrimmed);
  const logReason = (() => {
    switch (true) {
      case stale:
        return ISSUE_SWITCH_LOADING_REASON;
      case logHold !== undefined:
        return pendingWriteReason(logHold.paused, ACT_PENDING_REASON);
      // Set for an empty field too: with no reason the button would turn
      // natively disabled under focus, which drops it to <body>.
      case !logValid:
        return DURATION_FORMAT_REASON;
      default:
        return undefined;
    }
  })();

  async function submitLog() {
    if (stale || !logValid || logging) return;
    const note = logNote.trim();
    try {
      await logWork.mutateAsync({
        issueKey,
        timeSpent: logTrimmed,
        // Only send a note when the user typed one (empty ⇒ noteless entry).
        commentMd: note ? note : undefined,
      });
    } catch (e) {
      toastError(e);
      return;
    }
    setLogDuration("");
    setLogNote("");
    toast.success(`Logged ${logTrimmed} on ${issueKey}`);
  }

  function onLogFieldKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    // An input method's Enter confirms the word being typed, so it's left alone.
    if (e.key !== "Enter" || isImeKeydown(e)) return;
    e.preventDefault();
    if (!e.repeat) void submitLog();
  }

  return (
    <section className="space-y-2" aria-label="Time tracking">
      <p className="text-[11px] font-medium text-muted-foreground">
        Time tracking
      </p>
      {/* Display (always) — not permission-gated, unlike every block below. */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Original</span>
          <span className="tabular-nums">{originalStr ?? "—"}</span>
        </div>
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Remaining</span>
          <span className="tabular-nums">{remainingStr ?? "—"}</span>
        </div>
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">Spent</span>
          <span className={cn("tabular-nums", overSpent && "text-warning")}>
            {spentStr ?? "—"}
          </span>
        </div>
        {originalSeconds > 0 && spentSeconds > 0 && (
          <div
            className="h-1 w-full bg-muted"
            aria-hidden
            title={`${spentStr} of ${originalStr}`}
          >
            <div
              className={cn(
                "h-full transition-[width]",
                overSpent ? "bg-warning" : "bg-primary",
              )}
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
        {overSpent && (
          <p className="text-[11px] text-warning">
            {formatHmDelta(spentSeconds - originalSeconds)} over
          </p>
        )}
        {originalSeconds === 0 && spentSeconds === 0 && (
          <p className="text-[11px] text-muted-foreground">No time tracked.</p>
        )}
      </div>

      {/* Log work (when permitted). Enter in either input commits, a fresh press
          only: a held one would send again once a failure or the loading hold
          clears, and Jira may keep both worklogs. */}
      {canLogWork && (
        <div className="space-y-1.5 pt-0.5">
          <Input
            className="h-7"
            value={logDuration}
            onChange={(e) => setLogDuration(e.target.value)}
            onKeyDown={onLogFieldKeyDown}
            placeholder="Log work (e.g. 3h 30m)"
            aria-label="Log work"
            aria-invalid={logTrimmed.length > 0 && !logValid}
            readOnly={logging}
          />
          <Input
            className="h-7"
            value={logNote}
            onChange={(e) => setLogNote(e.target.value)}
            onKeyDown={onLogFieldKeyDown}
            placeholder="Note (optional)"
            aria-label="Worklog note"
            readOnly={logging}
          />
          {logTrimmed.length > 0 && !logValid && (
            <p className="text-[11px] text-destructive">
              {DURATION_FORMAT_REASON}
            </p>
          )}
          <DisabledReasonButton
            size="xs"
            variant="outline"
            disabled={stale || !logValid || logging}
            reason={logReason}
            onKeyDown={ignoreHeldEnter}
            onClick={() => void submitLog()}
          >
            Log
          </DisabledReasonButton>
        </div>
      )}

      {/* Estimates (when permitted) — see JiraEstimateInput: commit on
          blur/Enter, grammar-validated, redundant same-value edits skipped. */}
      {canEditEstimates && (
        <div className="space-y-1.5 pt-0.5">
          <JiraEstimateInput
            label="Set original estimate"
            placeholder="Original estimate (e.g. 2d)"
            currentDisplay={tracking.originalEstimate ?? ""}
            hasValue={originalSeconds > 0}
            pending={originalHold !== undefined}
            paused={originalHold?.paused ?? false}
            stale={stale}
            onSet={(estimate) =>
              void setOriginal
                .mutateAsync({ issueKey, estimate })
                .catch(toastError)
            }
          />
          <JiraEstimateInput
            label="Set remaining estimate"
            placeholder="Remaining estimate (e.g. 1d)"
            currentDisplay={tracking.remainingEstimate ?? ""}
            hasValue={(tracking.remainingEstimateSeconds ?? 0) > 0}
            pending={remainingHold !== undefined}
            paused={remainingHold?.paused ?? false}
            stale={stale}
            onSet={(estimate) =>
              void setRemaining
                .mutateAsync({ issueKey, estimate })
                .catch(toastError)
            }
          />
        </div>
      )}

      {/* Worklog list (all authors, read-only; own entries gain edit/delete). */}
      {worklogs.length > 0 && (
        <div className="space-y-2 border-t pt-2">
          {worklogs.map((w) => (
            <JiraWorklogItem
              key={w.id}
              repoPath={repoPath}
              link={link}
              issueKey={issueKey}
              worklog={w}
              isOwn={
                viewerAccountId != null && w.author?.id === viewerAccountId
              }
              canEditOwn={canEditOwnWorklogs}
              canDeleteOwn={canDeleteOwnWorklogs}
              canEditAll={canEditAllWorklogs}
              canDeleteAll={canDeleteAllWorklogs}
              stale={stale}
            />
          ))}
          {worklogsTotal > worklogs.length && (
            <button
              type="button"
              onClick={() => openExternalUrl(issueUrl)}
              className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <ArrowSquareOutIcon className="size-3 shrink-0" />
              View all {worklogsTotal} in Jira
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One estimate input (original or remaining). Uncontrolled-while-focused: `key`
 * on the display string + `defaultValue` reset the draft text whenever the server
 * value changes (the GitLab TimeTrackingControls idiom), and the render-time reset
 * below clears the invalid flag with it. Commits on blur/Enter when the trimmed
 * value both changed and is a valid Jira duration; invalid grammar surfaces an
 * inline warning and blocks the commit. Clear sets it to `null`.
 */
function JiraEstimateInput({
  label,
  placeholder,
  currentDisplay,
  hasValue,
  pending,
  paused,
  stale,
  onSet,
}: {
  label: string;
  placeholder: string;
  currentDisplay: string;
  hasValue: boolean;
  pending: boolean;
  /** The pending write is parked offline, from the same cache entry as `pending`. */
  paused: boolean;
  /** `currentDisplay` belongs to a previously selected issue: the editor holds. */
  stale: boolean;
  onSet: (estimate: string | null) => void;
}) {
  // Local invalid flag so the warning renders while the field is focused (the
  // input itself stays uncontrolled).
  const [invalid, setInvalid] = useState(false);
  // A server-value change remounts the Input via `key` but not this component, so
  // the flag is reset during render (React's adjust-state-on-prop-change pattern).
  const [prevDisplay, setPrevDisplay] = useState(currentDisplay);
  if (prevDisplay !== currentDisplay) {
    setPrevDisplay(currentDisplay);
    setInvalid(false);
  }

  const held = stale || pending;
  const heldReason = stale
    ? ISSUE_SWITCH_LOADING_REASON
    : pendingWriteReason(paused, ACT_PENDING_REASON);

  function commit(raw: string) {
    if (stale) return;
    const next = raw.trim();
    // No-op: unchanged from the current display — never fire a redundant PUT.
    if (next === currentDisplay.trim()) {
      setInvalid(false);
      return;
    }
    if (next.length > 0 && !isValidJiraDuration(next)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onSet(next.length > 0 ? next : null);
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        {/* A disabled input swallows its own `title`, so the wrapper carries it. */}
        <span
          title={held ? heldReason : undefined}
          className={cn("min-w-0 flex-1", held && "cursor-not-allowed")}
        >
          <Input
            key={currentDisplay}
            defaultValue={currentDisplay}
            className="h-7"
            placeholder={placeholder}
            aria-label={label}
            aria-invalid={invalid}
            disabled={held}
            onChange={() => {
              if (invalid) setInvalid(false);
            }}
            onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.repeat && !isImeKeydown(e))
                e.currentTarget.blur();
            }}
          />
        </span>
        {hasValue && (
          <DisabledReasonButton
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            disabled={held}
            reason={heldReason}
            onClick={() => {
              if (stale) return;
              setInvalid(false);
              onSet(null);
            }}
          >
            Clear
          </DisabledReasonButton>
        )}
      </div>
      {invalid && (
        <p className="text-[11px] text-destructive">{DURATION_FORMAT_REASON}</p>
      )}
    </div>
  );
}

/**
 * Detail view for one Jira issue: header (key + summary + status chip), a muted
 * meta row, agile fields, label chips, time tracking, description + comments as
 * markdown, and a "View in Jira" link-out. Every write affordance (transition,
 * assign, due date, priority, labels, comment, time tracking) is gated on the
 * caller's Jira project permissions — anything not permitted simply isn't
 * rendered, never disabled.
 */
export function JiraIssueView({
  repoPath,
  issueKey,
}: {
  repoPath: string;
  issueKey: string;
}) {
  const link = useJiraLink(repoPath);
  const selectIssue = useUiStore((s) => s.selectIssue);
  const selectedIssue = useUiStore((s) => s.selectedIssue);
  const details = useJiraIssue(repoPath, link.data, issueKey);
  // Per-project write permissions gate every affordance below: permitted →
  // rendered, not-permitted (or a failed probe → every flag `?? false`) →
  // absent. Never disabled. The read path above is unaffected by this query.
  const perms = useJiraPermissions(repoPath, link.data);
  const canComment = perms.data?.addComments ?? false;
  const canTransition = perms.data?.transitionIssues ?? false;
  const canAssign = perms.data?.assignIssues ?? false;
  const canSchedule = perms.data?.scheduleIssues ?? false;
  const canEditIssue = perms.data?.editIssues ?? false;
  const canEditOwnComments = perms.data?.editOwnComments ?? false;
  const canDeleteOwnComments = perms.data?.deleteOwnComments ?? false;
  const canEditAllComments = perms.data?.editAllComments ?? false;
  const canDeleteAllComments = perms.data?.deleteAllComments ?? false;
  const canLogWork = perms.data?.workOnIssues ?? false;
  const canEditOwnWorklogs = perms.data?.editOwnWorklogs ?? false;
  const canDeleteOwnWorklogs = perms.data?.deleteOwnWorklogs ?? false;
  const canEditAllWorklogs = perms.data?.editAllWorklogs ?? false;
  const canDeleteAllWorklogs = perms.data?.deleteAllWorklogs ?? false;

  const comment = useJiraComment(repoPath, link.data);
  const transition = useJiraTransition(repoPath, link.data);
  const transitionTo = useJiraTransitionTo(repoPath, link.data);
  // This issue's comment and status writes, from the cache: the view swaps issues
  // without remounting, so another issue's write never holds this one.
  const jiraWrites = usePendingJiraWrites(repoPath, link.data?.siteHost);
  const commenting = jiraHold(jiraWrites, "comment", issueKey);
  const transitioning = jiraHold(jiraWrites, "transition", issueKey);
  const transitioningTo = jiraHold(jiraWrites, "transition-to", issueKey);
  // Set while offline: the status transitions hold on it at the press, while
  // the composer's comment is left to park and `composerReason` says so.
  const offlineHold = useOfflineHold();
  const composerRef = useRef<MarkdownEditorHandle>(null);
  // The repo and its linked site are both part of the identity because two Jira
  // sites can share an issue key. The same identity keys the sidebar below,
  // remounting its own per-issue drafts.
  const siteHost = link.data?.siteHost ?? "";
  const issueIdentity = `${repoPath}#${siteHost}#${issueKey}`;
  const compose = useKeyedEntityState(issueIdentity, "");
  // Retained content counts as settled: a failed refresh keeps rendering it.
  const threadActive =
    selectedIssue?.kind === "jira" &&
    selectedIssue.id === issueKey &&
    !!details.data &&
    !details.isPlaceholderData;
  const jumpRef = useThreadJumpHotkeys(threadActive);
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:${issueIdentity}`,
    available: threadActive,
    rowPad: "px-4",
    revealInScrollHost: true,
  });
  // The composer sits below the thread AND the sidebar, so reaching it by Tab
  // means crossing the whole rail — this is the keyboard route past it. Enabled
  // only while the box is actually on screen, and only for the view that owns
  // the selection (the mounted one lags it through a switch).
  useHotkeyAction(
    "focus-comment",
    () => composerRef.current?.focus(),
    threadActive && canComment,
  );

  // Loaded content always renders: an errored background refetch keeps the
  // issue on screen rather than wiping it for a placeholder.
  const pane = resolveDetailPane({
    pending: details.isPending,
    error: details.isError,
    hasData: details.data !== undefined,
    paused: details.isPaused,
    fetching: details.isFetching,
  });
  // Retry resets the read to pending: the skeleton, or after an in-view switch
  // the previous issue as placeholder. Every arm renders in the same host div,
  // so React keeps that node through the swap and focus lands there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    pane === "error" && details.isError,
  );
  // Degraded content is the same arm, so a failed or recovered refresh never
  // moves focus.
  const arm = pane === "content-degraded" ? "content" : pane;
  // An arm swap or record switch that unmounts the focused node would drop
  // focus to <body>; land it on the host. Change-only, so a mount never takes
  // focus from elsewhere.
  const focusHost = useRef<HTMLDivElement | null>(null);
  const viewFrame = `${arm}:${issueIdentity}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  // A newly shown issue opens the detail column at its header, and focus the
  // keyed thread's remount dropped lands on the host. Keyed on the linked site,
  // where a re-link counts at once, and the issue painted, which a placeholder
  // holds at the previous one until the next one's details land, after the
  // selection's frame landing already ran. Change-only, so a mount or an
  // `<Activity>` show (which replays this setup) keeps its place.
  const detailColumnRef = useRef<HTMLDivElement>(null);
  const shownIdentity = `${repoPath}#${siteHost}#${details.data?.key ?? issueKey}`;
  const lastColumnIdentity = useRef(shownIdentity);
  useLayoutEffect(() => {
    if (lastColumnIdentity.current === shownIdentity) return;
    lastColumnIdentity.current = shownIdentity;
    resetDetailColumn(detailColumnRef.current);
    if (focusIsLost()) focusHost.current?.focus({ preventScroll: true });
  }, [shownIdentity]);
  const shell = (content: ReactNode) => (
    <div
      ref={(node) => {
        hostRef(node);
        focusHost.current = node;
        find.paneRef(node);
      }}
      tabIndex={-1}
      data-focus-rescue=""
      className="flex h-full flex-col outline-none"
      onKeyDown={find.onPaneKeyDown}
    >
      {content}
    </div>
  );

  // Without a link the issue's read waits, so an unreadable one stands in the skeleton's
  // place, also while it is read again.
  if (pane === "skeleton" && isUnread(link)) {
    return shell(
      <div className="p-4">
        <LoadFailed
          message="Couldn't load this repository's Jira link."
          onRetry={() => void link.refetch()}
        />
      </div>,
    );
  }

  // The link resolved to nothing (unlinked, or unlinked while this view was
  // open): the issue query is disabled, so it would otherwise sit on a pending
  // skeleton forever. Teach + offer a way back rather than stranding it. Wait for
  // the link query itself to settle first so we don't flash this during load.
  // In the shell, whose `data-focus-rescue` catches the focus of a Retry above.
  if (!link.isPending && !link.data) {
    return shell(
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="max-w-sm text-xs text-muted-foreground">
          This repository is no longer linked to a Jira project.
        </p>
        <Button variant="outline" size="sm" onClick={() => selectIssue(null)}>
          Back to issues
        </Button>
      </div>,
    );
  }

  if (pane === "skeleton") {
    return shell(
      <div className="space-y-3 p-4">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-32 w-full" />
      </div>,
    );
  }
  if (pane === "offline") {
    return shell(
      <DiffPlaceholder message={offlinePendingMessage("this Jira issue")} />,
    );
  }
  if (pane === "error" || !details.data) {
    return shell(
      <DiffPlaceholder
        message="Could not load this Jira issue"
        action={
          details.isError ? (
            <div className="flex flex-col items-center gap-2">
              <p className="max-w-md text-center text-xs">
                {presentError(details.error).summary}
              </p>
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                className="cursor-pointer"
                onClick={() => void details.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : undefined
        }
      />,
    );
  }

  const issue: JiraIssueDetails = details.data;
  const isDone = issue.statusCategory === "done";
  // Rebuild Jira's canonical browse path from the current `issueKey`: `issue.url`
  // belongs to the LOADED issue, which is the previous one during a placeholder.
  const browseUrl = link.data
    ? `https://${link.data.siteHost}/browse/${issueKey}`
    : issue.url;
  const detailsStale = details.isPlaceholderData;
  const staleDim = detailsStale && "opacity-80";
  // Retained content says why it may be out of date: a failed refresh with its
  // Retry, or a parked one (no Retry, which would only park again).
  const detailFailed = refreshFailed(details);
  const detailNotice = detailNoticeMessage({
    noun: "Jira issue",
    isError: detailFailed,
    stale: detailsStale,
  });
  // Which hold the composer names, ranked: the switch window outranks a write the
  // viewer started, being the hold they can't have caused themselves. A comment
  // pressed offline is parked, not running, until the connection returns.
  const composerReason = (() => {
    switch (true) {
      case detailsStale:
        return ISSUE_SWITCH_LOADING_REASON;
      case commenting !== undefined:
        return pendingWriteReason(
          commenting.paused,
          COMMENT_POST_PENDING_REASON,
        );
      default:
        return undefined;
    }
  })();
  // Which hold the status controls name, ranked like `composerReason`; a
  // transition is held offline rather than parked, so offline ranks last.
  const transitionReason = (() => {
    switch (true) {
      case detailsStale:
        return ISSUE_SWITCH_LOADING_REASON;
      case transitioning !== undefined:
        return pendingWriteReason(transitioning.paused, "Changing the status…");
      case transitioningTo !== undefined:
        return pendingWriteReason(
          transitioningTo.paused,
          "Changing the status…",
        );
      case commenting !== undefined:
        return pendingWriteReason(
          commenting.paused,
          COMMENT_POST_PENDING_REASON,
        );
      default:
        return offlineHold;
    }
  })();

  function submitComment() {
    const body = compose.value.trim();
    if (!body || detailsStale) return;
    // Clear the draft immediately (perceived speed); restore it on error, but only
    // if that issue's composer is still empty so we never clobber newly-typed text.
    const submittedFor = issueIdentity;
    compose.set("");
    void comment.mutateAsync({ issueKey, bodyMd: body }).catch((e) => {
      compose.setFor(submittedFor, (prev) => (prev.trim() ? prev : body));
      toastError(e);
    });
  }

  async function doTransition(direction: "close" | "reopen") {
    if (detailsStale || refuseWhileOffline()) return;
    let result: JiraTransitionResult;
    try {
      result = await transition.mutateAsync({ issueKey, direction });
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success(
      direction === "close"
        ? `Closed ${issueKey} · ${result.statusName}`
        : `Reopened ${issueKey} · ${result.statusName}`,
    );
  }

  return shell(
    <div
      className="@container/jira-detail flex h-full flex-col"
      aria-busy={Boolean(staleDim)}
    >
      <div ref={detailColumnRef} className={DETAIL_SCROLL_CLASS}>
        <DegradedListNotice
          noun="this Jira issue"
          degraded={pane === "content-degraded"}
          message={detailNotice}
          onRetry={detailFailed ? () => void details.refetch() : undefined}
          className="shrink-0 border-b px-4 py-1.5"
        />
        <header className="space-y-2 border-b px-4 py-3">
          <DetailTitleRow
            // The key is the PROP (always the issue you selected); the summary
            // is fetched, so it fades rather than disappearing — hiding it
            // would collapse the header's height mid-transition.
            headingClassName={cn(PLACEHOLDER_FADE, staleDim)}
            heading={
              <>
                <span className="font-mono font-normal text-muted-foreground">
                  {issueKey}
                </span>{" "}
                {issue.summary}
              </>
            }
          >
            {/* Absent while a placeholder is served: the verb comes from the
                LOADED issue's status, so a click during that window would fire the
                wrong transition against the issue you actually selected. */}
            {canTransition &&
              !detailsStale &&
              (isDone ? (
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={transitionReason !== undefined}
                  reason={transitionReason}
                  onClick={() => void doTransition("reopen")}
                  title="Reopen this issue"
                >
                  <ArrowCounterClockwiseIcon data-icon="inline-start" />
                  Reopen
                </DisabledReasonButton>
              ) : (
                <DisabledReasonButton
                  variant="outline"
                  size="xs"
                  disabled={transitionReason !== undefined}
                  reason={transitionReason}
                  onClick={() => void doTransition("close")}
                  title="Close this issue"
                >
                  <CheckCircleIcon data-icon="inline-start" />
                  Close
                </DisabledReasonButton>
              ))}
            <Button
              variant="outline"
              size="xs"
              className="cursor-pointer"
              onClick={() => openExternalUrl(browseUrl)}
              title="Open this issue in Jira"
            >
              <ArrowSquareOutIcon data-icon="inline-start" />
              Jira
            </Button>
          </DetailTitleRow>
          {/* Status stays in the header as a chip/dropdown next to the title
              (like the PR view's state pill); the rest of the metadata lives in
              the right-hand rail below. */}
          <div
            className={cn(
              "flex flex-wrap items-center gap-2 text-xs text-muted-foreground",
              PLACEHOLDER_FADE,
              staleDim,
            )}
          >
            {canTransition && link.data ? (
              <StatusMenu
                repoPath={repoPath}
                link={link.data}
                issueKey={issueKey}
                identity={issueIdentity}
                category={issue.statusCategory}
                name={issue.statusName}
                // The menu marks its current row by matching the rendered status,
                // which mid-switch is the previous issue's — hold it shut until the
                // selected issue is on screen. Its targets are already key-addressed.
                heldReason={transitionReason}
                stale={detailsStale}
                transitionTo={transitionTo}
              />
            ) : (
              <StatusChip
                category={issue.statusCategory}
                name={issue.statusName}
              />
            )}
            {parseableDate(issue.createdAt) && (
              <span>
                · opened <RelativeTime date={issue.createdAt} />
              </span>
            )}
          </div>
        </header>

        {/* Below ~672px of pane the 256px rail leaves under ~57ch of body, so it
            stacks under the thread instead (see JiraIssueSidebar). */}
        <div
          className={cn(
            "flex @max-2xl/jira-detail:contents",
            DETAIL_BODY_MIN_CLASS,
          )}
        >
          {/* Stacked, the body yields its box and the thread carries the floor
              itself: an explicit minimum, which also drops the thread's content
              floor, so the thread scrolls alone above the rail. */}
          <div className="flex min-w-0 flex-1 flex-col @max-2xl/jira-detail:min-h-64">
            {find.bar}
            {/* Keyed so a newly shown issue opens at its top. */}
            <ConversationScrollArea
              key={shownIdentity}
              ref={jumpRef}
              className="flex-1"
            >
              <div
                ref={find.rootRef}
                className={cn("space-y-4 p-4", PLACEHOLDER_FADE, staleDim)}
              >
                <div className="border-b pb-3">
                  {issue.descriptionMd.trim() ? (
                    <Markdown>{issue.descriptionMd}</Markdown>
                  ) : (
                    <p className="text-xs text-muted-foreground italic">
                      No description provided.
                    </p>
                  )}
                </div>
                {issue.comments.map((c) => (
                  <JiraCommentItem
                    key={c.id}
                    repoPath={repoPath}
                    // `?? null`: render read-only even during the link-pending
                    // window (a cached detail can show before the link query
                    // settles) — the early unlinked return only fires once the
                    // link settles null.
                    link={link.data ?? null}
                    issueKey={issueKey}
                    comment={c}
                    isOwn={
                      issue.viewerAccountId != null &&
                      c.author?.id === issue.viewerAccountId
                    }
                    canEditOwn={canEditOwnComments}
                    canDeleteOwn={canDeleteOwnComments}
                    canEditAll={canEditAllComments}
                    canDeleteAll={canDeleteAllComments}
                    stale={detailsStale}
                  />
                ))}
                {issue.comments.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No comments yet.
                  </p>
                )}
              </div>
            </ConversationScrollArea>
          </div>

          <JiraIssueSidebar
            // Remounts the rail per issue so its sections' drafts (log-work
            // duration/note, the labels popover) can't commit against a new key.
            key={issueIdentity}
            className={cn(PLACEHOLDER_FADE, staleDim)}
            repoPath={repoPath}
            issueKey={issueKey}
            // `?? null`: render read-only during the link-pending window; the
            // write affordances are gated on `link` inside the rail.
            link={link.data ?? null}
            issue={issue}
            canAssign={canAssign}
            canSchedule={canSchedule}
            canEditIssue={canEditIssue}
            canLogWork={canLogWork}
            canEditOwnWorklogs={canEditOwnWorklogs}
            canDeleteOwnWorklogs={canDeleteOwnWorklogs}
            canEditAllWorklogs={canEditAllWorklogs}
            canDeleteAllWorklogs={canDeleteAllWorklogs}
            stale={detailsStale}
          />
        </div>

        {/* Below the thread AND the rail: the conversation is the widest thing on
            this surface, so the box you write in spans the same width. */}
        {canComment && (
          <CommentComposer
            toastClearance
            ref={composerRef}
            ariaLabel="Leave a comment"
            placeholder="Leave a comment…"
            value={compose.value}
            onChange={compose.set}
            onSubmit={submitComment}
            onClear={() => compose.set("")}
            submitLabel="Comment"
            // A placeholder issue is the previously selected one, so submitting
            // would comment on it; typing stays live through the window.
            busy={commenting !== undefined || detailsStale}
            reason={composerReason}
            disabled={commenting !== undefined}
          />
        )}
      </div>
    </div>,
  );
}
