import {
  ArrowBendUpLeftIcon,
  CaretDownIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  PlusIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type Ref, useEffect, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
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
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import {
  offlinePendingMessage,
  refreshFailed,
} from "@/features/conversations/remote-section-state";
import { clipTitle, clipTitleFromText } from "@/lib/clip-title";
import {
  type IssueWriteVars,
  pendingIssueWrite,
  useAddSubIssue,
  useIssueDependencies,
  useIssueList,
  useIssueRelations,
  usePendingIssueWrites,
  useRemoveSubIssue,
  useSetIssueDependency,
} from "@/lib/git/queries";
import type {
  IssueInfo,
  IssueRelation,
  RelatedIssue,
  RemoteLens,
} from "@/lib/git/types";
import { pendingWriteReason } from "@/lib/offline-writes";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { CreateIssueDialog } from "./CreateIssueDialog";
import { issuePickerStatus } from "./issue-picker-status";
import { OtherRepoLink } from "./OtherRepoLink";

/** The numbers among `items` that name an issue of the viewed repository, for an
 *  Add picker to exclude: another repository's #N says nothing about this one's. */
export function viewedRepoNumbers(
  items: readonly Pick<RelatedIssue, "number" | "repo">[],
): number[] {
  return items.filter((i) => i.repo === "").map((i) => i.number);
}

/** How a dependency write addresses a listed issue. The number alone would name
 *  this repository's issue, so another repository's goes by url. */
function dependencyTarget(issue: RelatedIssue) {
  return {
    target: issue.number,
    targetUrl: issue.repo === "" ? null : issue.url,
  };
}

/** Open/closed glyph for a related issue, so state isn't conveyed by text alone. */
export function StateIcon({ state }: { state: string }) {
  return state === "CLOSED" ? (
    <CheckCircleIcon className="size-3.5 shrink-0 text-merged" />
  ) : (
    <CircleDashedIcon className="size-3.5 shrink-0 text-success" />
  );
}

/** A pending rail write's visible note, worded by the caller for whether it is
 *  saving or parked offline; nothing while no write is pending. */
export function PendingWriteNote({ reason }: { reason: string | undefined }) {
  if (reason === undefined) return null;
  return (
    <p role="status" className="text-[11px] text-muted-foreground">
      {reason}
    </p>
  );
}

/** What {@link SectionReadLine} reads off a section's query. */
type SectionRead = {
  isPaused: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => unknown;
};

/** Whether a section's read failed with nothing loaded: the arm that shows
 *  Retry, which the caller feeds to `useRetryFocusRescue`. */
export function sectionReadFailed(q: SectionRead & { data: unknown }): boolean {
  return q.data === undefined && refreshFailed(q);
}

/** What {@link SectionReadLine} says while the read has nothing loaded, for a
 *  control that waits on the same read to name its hold in the same words. */
export function sectionReadReason(query: SectionRead, noun: string): string {
  if (query.isPaused) return offlinePendingMessage(noun);
  if (refreshFailed(query)) return `Couldn't load ${noun}.`;
  return `Loading ${noun}…`;
}

/** The line a section shows where its answer goes while its read has none: a
 *  skeleton the height of the one-line empty state, so the answer grows the
 *  section downward instead of popping a line in; the offline line for a read
 *  parked with nothing loaded; or the failure with Retry, so a reserved slot
 *  never sits loading forever. `noun` is lowercase ("sub-issues"). */
export function SectionReadLine({
  query,
  noun,
  retryRef,
}: {
  query: SectionRead;
  noun: string;
  /** `useRetryFocusRescue`'s ref, for the Retry this renders on a failure. */
  retryRef: Ref<HTMLButtonElement>;
}) {
  const line = sectionReadReason(query, noun);
  if (query.isPaused)
    return <p className="text-[11px] text-muted-foreground">{line}</p>;
  if (refreshFailed(query))
    return (
      <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
        {line}
        <button
          ref={retryRef}
          type="button"
          aria-label={`Retry loading ${noun}`}
          className="cursor-pointer underline hover:text-foreground"
          onClick={() => void query.refetch()}
        >
          Retry
        </button>
      </p>
    );
  // A div, not a p, since the skeleton is one. Its inline-block sits on a
  // single line box, so the slot is exactly the empty state's line height.
  return (
    <div className="text-[11px]">
      <Skeleton
        aria-hidden
        className="inline-block h-[1em] w-32 align-middle"
      />
      <span className="sr-only">{line}</span>
    </div>
  );
}

/** A row's own pending remove: the hold's reason, and whether the write is
 *  parked offline rather than running. */
export type RowPending = { reason: string; paused: boolean };

/** A pending write's {@link RowPending}, worded `inFlight` while it runs. */
export function rowPending(
  pending: { paused: boolean } | undefined,
  inFlight: string,
): RowPending | undefined {
  return pending
    ? {
        reason: pendingWriteReason(pending.paused, inFlight),
        paused: pending.paused,
      }
    : undefined;
}

/** A clickable related-issue row with an always-visible remove button. An issue of
 *  another repository opens in the browser and never reaches `onOpen`. Callers
 *  that pass `pending` get the remove held while their unlink is in flight or
 *  parked, so a slow one can't double-fire; it spins only while the write runs. */
export function RelatedRow({
  repoPath,
  issue,
  viewedUrl,
  onOpen,
  onRemove,
  pending,
  removeDisabledReason,
}: {
  repoPath: string;
  issue: RelatedIssue;
  /** The web address of the issue on screen, which vouches for another project's
   *  link on the same origin. GitLab only; the GitHub sections leave it out. */
  viewedUrl?: string;
  onOpen: (n: number) => void;
  onRemove: () => void;
  /** Set while this row's own remove is pending. */
  pending?: RowPending;
  /** Set when this row's remove can't be used right now — the viewer lacks the
   *  access it needs (sub-issues are write, dependency and related-issue links
   *  are triage), or the surface is still loading the entity. The button stays
   *  visible but disabled. */
  removeDisabledReason?: string;
}) {
  const otherRepo = issue.repo !== "";
  return (
    <div
      className={cn(
        "flex gap-1.5 text-xs",
        // Another repository's row can take two lines; Remove stays by the first.
        otherRepo ? "items-start" : "items-center",
      )}
    >
      {otherRepo ? (
        <OtherRepoLink
          repoPath={repoPath}
          repo={issue.repo}
          refText={`#${issue.number}`}
          title={issue.title}
          url={issue.url}
          viewedUrl={viewedUrl}
          lead={<StateIcon state={issue.state} />}
          // Makes the first line as tall as Remove, like a viewed row.
          className="flex-1 py-1"
        />
      ) : (
        <>
          <StateIcon state={issue.state} />
          <button
            type="button"
            onClick={() => onOpen(issue.number)}
            className="min-w-0 flex-1 cursor-pointer truncate text-left hover:underline"
            onMouseEnter={clipTitle(`#${issue.number} ${issue.title}`)}
          >
            <span className="text-muted-foreground">#{issue.number}</span>{" "}
            {issue.title}
          </button>
        </>
      )}
      <DisabledReasonButton
        variant="ghost"
        size="icon-xs"
        aria-label={`Remove ${issue.repo}#${issue.number}`}
        disabled={pending !== undefined || !!removeDisabledReason}
        reason={removeDisabledReason ?? pending?.reason}
        // Full opacity only for the running spinner.
        className={cn(
          "text-muted-foreground",
          pending && !pending.paused && "aria-disabled:opacity-100",
        )}
        onClick={onRemove}
      >
        {pending && !pending.paused ? <Spinner /> : <XIcon />}
      </DisabledReasonButton>
    </div>
  );
}

/** A labelled dependency list (Blocked by / Blocking). `removing` reports a row's
 *  pending unlink, if any, so its remove button can show pending + hold. */
function RelationList({
  repoPath,
  label,
  items,
  onOpen,
  onRemove,
  removing,
  removeDisabledReason,
}: {
  repoPath: string;
  label: string;
  items: RelatedIssue[];
  onOpen: (n: number) => void;
  onRemove: (issue: RelatedIssue) => void;
  removing: (issue: RelatedIssue) => RowPending | undefined;
  /** Set when the viewer may not edit dependencies: each row's remove stays
   *  visible but disabled, with this text as its hint. */
  removeDisabledReason?: string;
}) {
  return (
    <div className="space-y-1">
      <p className="text-[11px] font-medium text-muted-foreground">{label}</p>
      {items.map((it) => (
        <RelatedRow
          key={it.id}
          repoPath={repoPath}
          issue={it}
          onOpen={onOpen}
          onRemove={() => onRemove(it)}
          pending={removing(it)}
          removeDisabledReason={removeDisabledReason}
        />
      ))}
    </div>
  );
}

/**
 * Autocomplete over the repo's existing issues (open + closed), excluding the
 * ones that can't be added (self, parent, already-linked). Picking one fires
 * `onPick`. The lists only load while this is mounted (the picker is open).
 */
export function IssuePicker({
  repoPath,
  exclude,
  pending,
  onPick,
  lens,
}: {
  repoPath: string;
  exclude: Set<number>;
  pending: boolean;
  onPick: (n: number) => void;
  /** The origin|upstream lens the parent issue surface resolved. */
  lens: RemoteLens;
}) {
  const open = useIssueList(repoPath, true, "open", undefined, lens);
  const closed = useIssueList(repoPath, true, "closed", undefined, lens);
  // Open and closed issues are both offered, unfiltered by state. The two reads
  // lag independently, so a just-closed issue can sit in both pages: each number
  // is listed once (the open page's row wins), since the items key by number.
  const seen = new Set<number>();
  const candidates = [...(open.data ?? []), ...(closed.data ?? [])].filter(
    (i) => {
      if (seen.has(i.number)) return false;
      seen.add(i.number);
      return !exclude.has(i.number);
    },
  );
  const status = issuePickerStatus([open, closed], candidates.length);
  // The region mounts empty and takes its text an effect later: a live region
  // inserted together with its text (a cached failure at open) isn't announced.
  const partial = status.partial ?? "";
  const [announced, setAnnounced] = useState("");
  useEffect(() => setAnnounced(partial), [partial]);
  return (
    <>
      <Combobox
        items={candidates}
        itemToStringLabel={(i: IssueInfo) => `#${i.number} ${i.title}`}
        value={null}
        // The input disables while pending, but a popup already open could still
        // pick; a held pick would start a second write.
        onValueChange={(item: IssueInfo | null) =>
          item && !pending && onPick(item.number)
        }
        openOnInputClick
      >
        <ComboboxInput
          autoFocus
          className="w-full"
          placeholder="Search issues by # or title"
          disabled={pending}
        />
        <ComboboxContent>
          {status.partial && (
            <p
              aria-hidden="true"
              className="px-2 py-1.5 text-[11px] text-muted-foreground"
            >
              {status.partial}
            </p>
          )}
          <ComboboxEmpty>{status.empty}</ComboboxEmpty>
          <ComboboxList>
            {(item: IssueInfo) => (
              <ComboboxItem key={item.number} value={item}>
                <StateIcon state={item.state} />
                <span className="shrink-0 text-muted-foreground">
                  #{item.number}
                </span>
                <span className="truncate" onMouseEnter={clipTitleFromText}>
                  {item.title}
                </span>
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {/* Mounted before the partial line arrives and outside the listbox, so
          the change is announced. */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announced}
      </span>
    </>
  );
}

/**
 * An issue's parent + sub-issues: a clickable parent breadcrumb, the sub-issue
 * checklist with its completion bar, and an "Add sub-issue" menu (create a new
 * linked issue or attach an existing one). A conversation-column body section.
 */
export function IssueSubIssues({
  repoPath,
  issueId,
  number,
  lens,
  disabledReason,
  reserve = false,
  held = false,
}: {
  repoPath: string;
  issueId: string;
  number: number;
  /** The origin|upstream lens the parent issue view resolved. */
  lens: RemoteLens;
  /** Set when these edits can't be used right now — the viewer may not write to
   *  the repo, or the surface is still loading the entity: the add + remove
   *  affordances stay visible but disabled, with this text as their hint. The
   *  parent breadcrumb and the checklist itself are reads and stay live. */
  disabledReason?: string;
  /** The provider is known to carry sub-issues: the section holds its minimum
   *  loaded height while the read is out, and says so when it can't load.
   *  Otherwise it stays absent until the read answers. */
  reserve?: boolean;
  /** The host is holding this issue on screen while another loads. `inert`
   *  can't reach a portaled dialog or popup, so this shuts them. */
  held?: boolean;
}) {
  const relations = useIssueRelations(repoPath, number, lens);
  const addSub = useAddSubIssue();
  const removeSub = useRemoveSubIssue(repoPath);
  const selectIssueWithAlign = useUiStore((s) => s.selectIssueWithAlign);
  const markLinkHop = useUiStore((s) => s.markLinkHop);
  const [mode, setMode] = useState<null | "existing">(null);
  const [createOpen, setCreateOpen] = useState(false);
  if (held && (createOpen || mode !== null)) {
    setCreateOpen(false);
    setMode(null);
  }
  // From the cache, not the observers: this section remounts per issue, and a
  // write still pending on the issue switched back to must still show.
  const pendingWrites = usePendingIssueWrites(repoPath);
  const addPending = pendingIssueWrite(
    pendingWrites,
    "add-sub-issue",
    (v) => v.parentId === issueId,
  );
  const addReason = addPending
    ? pendingWriteReason(addPending.paused, "Adding the sub-issue…")
    : undefined;
  const removing = (subId: string) =>
    rowPending(
      pendingIssueWrite(
        pendingWrites,
        "remove-sub-issue",
        (v) => v.parentId === issueId && v.subId === subId,
      ),
      "Removing this sub-issue…",
    );

  const onError = (e: unknown) => toastError(e);
  const data = relations.data;
  // A pressed Retry swaps the failure for the skeleton; the section root it
  // sits in survives and takes focus.
  const { hostRef, retryRef } = useRetryFocusRescue(
    reserve && sectionReadFailed(relations),
  );

  // Unreserved, wait for the first load so issues with no sub-issues don't
  // flash an empty section before it resolves.
  if (!data && !reserve) return null;

  const parent = data?.parent ?? null;
  const subIssues = data?.subIssues ?? [];
  const completed = data?.completed ?? 0;
  const total = data?.total ?? 0;
  // "Add existing" excludes the loaded parent and sub-issues, so it waits for
  // them, naming the wait as the line below does; the viewer's own reason
  // outranks it.
  const addHeldReason =
    disabledReason ??
    (data ? undefined : sectionReadReason(relations, "sub-issues"));
  const exclude = new Set<number>([
    number,
    ...viewedRepoNumbers(parent ? [parent, ...subIssues] : subIssues),
  ]);

  function open(n: number) {
    markLinkHop();
    selectIssueWithAlign({ kind: "remote", id: String(n) });
  }

  async function pickExisting(n: number) {
    try {
      await addSub.mutateAsync({
        repo: repoPath,
        parentId: issueId,
        subNumber: n,
        lens,
      });
    } catch (e) {
      onError(e);
      return;
    }
    setMode(null);
  }

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className="space-y-2 border-y py-3 outline-none"
    >
      {parent && parent.repo !== "" && (
        <OtherRepoLink
          repoPath={repoPath}
          repo={parent.repo}
          refText={`#${parent.number}`}
          title={parent.title}
          url={parent.url}
          lead={
            <>
              <ArrowBendUpLeftIcon className="size-3.5 shrink-0" />
              <span>Parent</span>
              <StateIcon state={parent.state} />
            </>
          }
          breadcrumb
          className="w-full"
        />
      )}
      {parent && parent.repo === "" && (
        <button
          type="button"
          onClick={() => open(parent.number)}
          className="flex w-full items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowBendUpLeftIcon className="size-3.5 shrink-0" />
          <span className="shrink-0">Parent</span>
          <StateIcon state={parent.state} />
          <span
            className="truncate"
            onMouseEnter={clipTitle(`#${parent.number} ${parent.title}`)}
          >
            #{parent.number} {parent.title}
          </span>
        </button>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium">Sub-issues</span>
          {total > 0 && (
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {completed}/{total}
            </span>
          )}
          <span className="flex-1" />
          {mode === null && (
            <DropdownMenu>
              {/* Every item in this menu is a write, so the whole trigger
                  button disables rather than each item. */}
              <DropdownMenuTrigger
                render={
                  <DisabledReasonButton
                    variant="ghost"
                    size="xs"
                    aria-label="Add a sub-issue"
                    disabled={!!addHeldReason}
                    reason={addHeldReason}
                  />
                }
              >
                <PlusIcon data-icon="inline-start" />
                Add sub-issue
                <CaretDownIcon data-icon="inline-end" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52">
                <DropdownMenuItem onClick={() => setCreateOpen(true)}>
                  Create new sub-issue…
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setMode("existing")}>
                  Add existing issue…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {total > 0 && (
          <div className="h-1 w-full bg-muted" aria-hidden>
            <div
              className="h-full bg-primary transition-[width]"
              style={{ width: `${(completed / total) * 100}%` }}
            />
          </div>
        )}

        {subIssues.map((s) => (
          <RelatedRow
            key={s.id}
            repoPath={repoPath}
            issue={s}
            onOpen={open}
            onRemove={() =>
              void removeSub
                .mutateAsync({ parentId: issueId, subId: s.id })
                .catch(onError)
            }
            pending={removing(s.id)}
            removeDisabledReason={disabledReason}
          />
        ))}
        <PendingWriteNote reason={addReason} />

        {!data ? (
          <SectionReadLine
            query={relations}
            noun="sub-issues"
            retryRef={retryRef}
          />
        ) : (
          subIssues.length === 0 &&
          mode === null && (
            <p className="text-[11px] text-muted-foreground">
              No sub-issues yet.
            </p>
          )
        )}

        {mode === "existing" && (
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <IssuePicker
                repoPath={repoPath}
                exclude={exclude}
                pending={addReason !== undefined}
                onPick={(n) => void pickExisting(n)}
                lens={lens}
              />
            </div>
            <Button variant="ghost" size="xs" onClick={() => setMode(null)}>
              Cancel
            </Button>
          </div>
        )}
      </div>

      <CreateIssueDialog
        repoPath={repoPath}
        lens={lens}
        open={createOpen}
        onOpenChange={setCreateOpen}
        subIssueParentId={issueId}
        host="sub-issue"
      />
    </div>
  );
}

/**
 * An issue's blocked-by / blocking dependencies — a meta-sidebar section with an
 * "Add ▾" menu, the two dependency lists, and an inline issue-picker.
 */
export function IssueRelationships({
  repoPath,
  number,
  lens,
  disabledReason,
  reserve = false,
}: {
  repoPath: string;
  number: number;
  /** The origin|upstream lens the parent issue view resolved. */
  lens: RemoteLens;
  /** Set when the viewer lacks the access dependency edits need: Add and the
   *  per-row removes disable, with this text as their hint. The lists stay live. */
  disabledReason?: string;
  /** The provider is known to carry dependencies: the empty state's line is
   *  held while the read is out, and says so when it can't load. */
  reserve?: boolean;
}) {
  const dependencies = useIssueDependencies(repoPath, number, lens);
  const setDep = useSetIssueDependency(repoPath, lens);
  const selectIssueWithAlign = useUiStore((s) => s.selectIssueWithAlign);
  const markLinkHop = useUiStore((s) => s.markLinkHop);
  const [addRelation, setAddRelation] = useState<IssueRelation | null>(null);
  // From the cache, so a write still pending survives this section's remount.
  const pendingWrites = usePendingIssueWrites(repoPath);
  const dependencyPending = (
    match: (v: IssueWriteVars["dependency"]) => boolean,
    inFlight: string,
  ) =>
    rowPending(
      pendingIssueWrite(
        pendingWrites,
        "dependency",
        (v) => v.number === number && match(v),
      ),
      inFlight,
    );
  const addReason = dependencyPending(
    (v) => v.add,
    "Adding the relationship…",
  )?.reason;
  // Matched on the url too: two repositories' rows can share a number.
  const removing = (relation: IssueRelation) => (issue: RelatedIssue) => {
    const { target, targetUrl } = dependencyTarget(issue);
    return dependencyPending(
      (v) =>
        !v.add &&
        v.relation === relation &&
        v.target === target &&
        v.targetUrl === targetUrl,
      "Removing this relationship…",
    );
  };
  // Any dependency write on this issue holds the picker, as before.
  const pickerPending =
    pendingIssueWrite(
      pendingWrites,
      "dependency",
      (v) => v.number === number,
    ) !== undefined;

  const onError = (e: unknown) => toastError(e);
  const { hostRef, retryRef } = useRetryFocusRescue(
    reserve && sectionReadFailed(dependencies),
  );
  const depsLoaded = dependencies.data !== undefined;
  const blockedBy = dependencies.data?.blockedBy ?? [];
  const blocking = dependencies.data?.blocking ?? [];
  const excludeBlockedBy = new Set<number>([
    number,
    ...viewedRepoNumbers(blockedBy),
  ]);
  const excludeBlocking = new Set<number>([
    number,
    ...viewedRepoNumbers(blocking),
  ]);

  function open(n: number) {
    markLinkHop();
    selectIssueWithAlign({ kind: "remote", id: String(n) });
  }

  function removeDependency(relation: IssueRelation, issue: RelatedIssue) {
    void setDep
      .mutateAsync({
        number,
        relation,
        ...dependencyTarget(issue),
        add: false,
      })
      .catch(onError);
  }

  async function addDependency(relation: IssueRelation, target: number) {
    try {
      // The picker lists only this repository's issues, so the number is enough.
      await setDep.mutateAsync({
        number,
        relation,
        target,
        targetUrl: null,
        add: true,
      });
    } catch (e) {
      onError(e);
      return;
    }
    setAddRelation(null);
  }

  return (
    <div ref={hostRef} tabIndex={-1} className="space-y-1.5 outline-none">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          Relationships
        </span>
        <span className="flex-1" />
        {addRelation === null && (
          <DropdownMenu>
            {/* Every item in this menu is a write, so the whole trigger
                button disables rather than each item. */}
            <DropdownMenuTrigger
              render={
                <DisabledReasonButton
                  variant="ghost"
                  size="xs"
                  aria-label="Add a relationship"
                  disabled={!!disabledReason}
                  reason={disabledReason}
                />
              }
            >
              <PlusIcon data-icon="inline-start" />
              Add
              <CaretDownIcon data-icon="inline-end" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onClick={() => setAddRelation("blocked_by")}>
                Blocked by…
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setAddRelation("blocking")}>
                Blocking…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {blockedBy.length > 0 && (
        <RelationList
          repoPath={repoPath}
          label="Blocked by"
          items={blockedBy}
          onOpen={open}
          onRemove={(issue) => removeDependency("blocked_by", issue)}
          removing={removing("blocked_by")}
          removeDisabledReason={disabledReason}
        />
      )}
      {blocking.length > 0 && (
        <RelationList
          repoPath={repoPath}
          label="Blocking"
          items={blocking}
          onOpen={open}
          onRemove={(issue) => removeDependency("blocking", issue)}
          removing={removing("blocking")}
          removeDisabledReason={disabledReason}
        />
      )}
      <PendingWriteNote reason={addReason} />
      {!depsLoaded
        ? reserve && (
            <SectionReadLine
              query={dependencies}
              noun="relationships"
              retryRef={retryRef}
            />
          )
        : blockedBy.length === 0 &&
          blocking.length === 0 &&
          addRelation === null && (
            <p className="text-[11px] text-muted-foreground">
              No linked issues.
            </p>
          )}

      {addRelation !== null && (
        <div className="space-y-1">
          <p className="text-[11px] text-muted-foreground">
            {addRelation === "blocked_by"
              ? "Add an issue that blocks this one"
              : "Add an issue this one blocks"}
          </p>
          <div className="flex items-center gap-1.5">
            <div className="min-w-0 flex-1">
              <IssuePicker
                repoPath={repoPath}
                exclude={
                  addRelation === "blocked_by"
                    ? excludeBlockedBy
                    : excludeBlocking
                }
                pending={pickerPending}
                onPick={(t) => void addDependency(addRelation, t)}
                lens={lens}
              />
            </div>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setAddRelation(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
