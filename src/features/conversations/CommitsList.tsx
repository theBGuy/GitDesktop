import { type KeyboardEvent, type Ref, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { RelativeTime } from "@/components/relative-time";
import { ScrollArea } from "@/components/ui/scroll-area";
import { clipTitle } from "@/lib/clip-title";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { parseableDate } from "@/lib/time";
import { cn } from "@/lib/utils";

/** A commit row, normalized from either git-log (local) or GraphQL (remote). */
export interface CommitRow {
  id: string;
  subject: string;
  shortSha: string;
  author: string;
  date?: string | null;
}

/**
 * Back from a commit drill-in: `leave(id)` in the Back handler lands focus, a
 * frame after the list renders, on that commit's row, else the first row, else
 * the list's scroll viewport, and reveals it. `identity` names the pull request
 * and `listShown` says the list is on screen; the landing runs only while both
 * still hold. Pass `listRef` to the list as its `listRef`.
 */
export function useCommitRowLanding(identity: string, listShown: boolean) {
  const handoff = useFocusHandoff<{ identity: string; id: string }>();
  const listRef = useRef<HTMLDivElement>(null);
  const live = useRef({ identity, listShown });
  useLayoutEffect(() => {
    live.current = { identity, listShown };
  });
  useLayoutEffect(() => {
    if (!listShown) return;
    handoff.commit(
      (owed) => owed.identity === identity,
      (owed, claim) => {
        const list = listRef.current;
        const now = live.current;
        if (!claim || !list?.isConnected) return;
        if (now.identity !== owed.identity || !now.listShown) return;
        const rows = Array.from(
          list.querySelectorAll<HTMLElement>("[data-row]"),
        );
        const target =
          rows.find((row) => row.dataset.row === owed.id) ??
          rows[0] ??
          list.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
        landFocus(target);
      },
    );
  }, [handoff, identity, listShown]);
  return {
    leave: (id: string) => handoff.arm({ identity, id }),
    listRef,
  };
}

/**
 * The commits tab of a pull request: a scrollable list of commit rows
 * (subject, then short SHA · author · relative time). Shared by the local and
 * remote PR views; each maps its native commit shape to `CommitRow` at the call
 * site so the GraphQL/git field-name divergence stays out of here.
 *
 * Presentational only — no data fetching. When `onSelect` is provided the rows
 * become selectable buttons (click, arrow-key nav, Enter/Space) that drill into
 * a commit detail; without it they render as before (both existing call sites
 * keep compiling unchanged).
 */
export function CommitsList({
  commits,
  emptyMessage,
  onSelect,
  selectedId,
  listRef,
}: {
  commits: CommitRow[];
  emptyMessage?: string;
  /** When present, rows become selectable buttons that call this on activate. */
  onSelect?: (id: string) => void;
  /** The currently-selected row id (only meaningful with `onSelect`). */
  selectedId?: string | null;
  /** The list's root, for {@link useCommitRowLanding}. */
  listRef?: Ref<HTMLDivElement>;
}) {
  // Arrow keys walk the list, mirroring the app's other selectable lists; only
  // wired when the list is interactive (onSelect present). They step from the
  // focused row when focus sits on one (the Back landing clears the selection
  // and opens nothing), else from the selection.
  const onKeyDown = onSelect
    ? (e: KeyboardEvent<HTMLDivElement>) => {
        const focused =
          e.target instanceof HTMLElement
            ? e.target.closest<HTMLElement>("[data-row]")?.dataset.row
            : undefined;
        const at = commits.findIndex((c) => c.id === focused);
        listKeyboardNav({
          items: commits,
          activeIndex:
            at === -1 ? commits.findIndex((c) => c.id === selectedId) : at,
          onActivate: (c) => onSelect(c.id),
          rowKey: (c) => c.id,
        })(e);
      }
    : undefined;

  return (
    // overflow-hidden contains the list's natural height (vendored Root is
    // `relative`-only) so a long list can't leak a window scrollbar.
    <ScrollArea ref={listRef} className="min-h-0 flex-1 overflow-hidden">
      <div onKeyDown={onKeyDown}>
        {commits.map((c) =>
          onSelect ? (
            <button
              type="button"
              key={c.id}
              data-row={c.id}
              onClick={() => onSelect(c.id)}
              className={cn(
                "block w-full border-b px-4 py-2 text-left",
                selectedId === c.id
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-muted/60",
              )}
            >
              <p
                className="truncate text-xs font-medium"
                onMouseEnter={clipTitle(c.subject)}
              >
                {c.subject}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                <span className="font-mono">{c.shortSha}</span> · {c.author}
                {c.date && parseableDate(c.date) && (
                  <>
                    {" "}
                    · <RelativeTime date={c.date} />
                  </>
                )}
              </p>
            </button>
          ) : (
            <div key={c.id} className="border-b px-4 py-2">
              <p
                className="truncate text-xs font-medium"
                onMouseEnter={clipTitle(c.subject)}
              >
                {c.subject}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                <span className="font-mono">{c.shortSha}</span> · {c.author}
                {c.date && parseableDate(c.date) && (
                  <>
                    {" "}
                    · <RelativeTime date={c.date} />
                  </>
                )}
              </p>
            </div>
          ),
        )}
      </div>
      {commits.length === 0 && emptyMessage && (
        <p className="px-4 py-6 text-center text-xs text-muted-foreground">
          {emptyMessage}
        </p>
      )}
    </ScrollArea>
  );
}
