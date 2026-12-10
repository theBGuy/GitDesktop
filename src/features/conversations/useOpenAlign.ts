import {
  type DefaultError,
  type QueryClient,
  type QueryKey,
  type UseQueryOptions,
  type UseQueryResult,
  useQuery,
} from "@tanstack/react-query";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useLayoutEffect,
  useState,
} from "react";
import { keepPreviousDataForKeyAxes } from "@/lib/git/queries";
import type { RemoteLens } from "@/lib/git/types";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";

/** The remote id an align can read: decimal digits with no leading zero, inside
 *  the safe integer range, else null. */
export function openAlignNumber(id: string): number | null {
  // Tested on the string itself: `test` coerces any other value, and `Number`
  // also reads hex, exponents and padded text.
  if (typeof id !== "string" || !/^[1-9][0-9]*$/.test(id)) return null;
  // A longer digit run converts to a rounded value or `Infinity`.
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Marks what `filters` match stale. By default their next answer comes from a
 * request started after this call: reads in flight are cancelled, then whatever
 * the cancel reverted (which erases the mark) or no read has answered since is
 * invalidated again, joining a read started meanwhile. With `"none"` only
 * inactive reads are cancelled and nothing is refetched, so no read an
 * observer waits on is cut short; a read in flight at the call is left to
 * answer, and its entry is marked stale again once it does.
 */
export function rereadAfterAlign(
  queryClient: QueryClient,
  filters: { queryKey: readonly unknown[]; exact?: boolean },
  refetchType?: "none",
): void {
  // `promise` is the read's own: a cancel, a superseding read or a failure
  // rejects it, so only that read's answer re-marks.
  const inFlight =
    refetchType === "none"
      ? queryClient
          .getQueryCache()
          .findAll(filters)
          .flatMap((q) => (q.promise ? [{ q, read: q.promise }] : []))
      : [];
  void queryClient.invalidateQueries({ ...filters, refetchType: "none" });
  const cancel =
    refetchType === "none"
      ? { ...filters, type: "inactive" as const }
      : filters;
  const reverted = new Set(
    queryClient
      .getQueryCache()
      .findAll(cancel)
      .filter((q) => q.state.fetchStatus !== "idle"),
  );
  void queryClient
    .cancelQueries(cancel)
    .then(() =>
      queryClient.invalidateQueries(
        {
          ...filters,
          refetchType,
          predicate: (q) => reverted.has(q) || q.state.isInvalidated,
        },
        { cancelRefetch: false },
      ),
    )
    .catch(() => {
      // Best-effort: the first pass's stale mark stands.
    });
  for (const { q, read } of inFlight)
    void read
      .then(() =>
        queryClient.invalidateQueries({
          queryKey: q.queryKey,
          exact: true,
          refetchType: "none",
        }),
      )
      .catch(() => {
        // A cancelled, superseded or failed read answered nothing; a failed
        // re-mark is best effort.
      });
}

/**
 * The details read that tells a list which state tab lists an item opened from
 * outside it. `number` is the item's id while every gate term holds, else null;
 * `answered` holds while that number's read is a success at rest: no
 * placeholder, no fetch in flight, not paused. A read already in flight when
 * the gate opens is joined, so a caller that needs an answer read after the
 * arm checks that itself.
 */
export function useOpenAlignRead<
  TData extends { state: string },
  TKey extends QueryKey,
>(input: {
  pending: boolean;
  onTab: boolean;
  forgeReady: boolean;
  lensSettled: boolean;
  selected: { kind: string; id: string } | null;
  repoPath: string;
  lens: RemoteLens;
  details: (
    repo: string,
    number: number,
    lens: RemoteLens,
  ) => UseQueryOptions<TData, DefaultError, TData, TKey>;
}): {
  number: number | null;
  answered: boolean;
  state: string | undefined;
  refetch: UseQueryResult<TData, DefaultError>["refetch"];
} {
  // Every term gates the read, so no doomed or wrong read is issued: the tab
  // term is a backstop (a hidden panel holds no observer), a provisional lens
  // would read another repository's item, and a not-ready forge can only answer
  // errors (its readiness also gives the observer the edge it fetches on). The
  // id is untrusted (a hand-editable store feeds one route), so only an id
  // `openAlignNumber` reads is read.
  const selectedNumber =
    input.selected?.kind === "remote"
      ? openAlignNumber(input.selected.id)
      : null;
  const number =
    input.pending && input.onTab && input.forgeReady && input.lensSettled
      ? selectedNumber
      : null;
  // The detail view's entry with `staleTime: 0`: data dated at or before the
  // clock is stale, so the observer reads again as it starts; staleTime is per
  // observer, so the view keeps its own window on the same key. Key index 3 is
  // the lens: no placeholder crosses it.
  const details = useQuery({
    ...input.details(input.repoPath, number ?? 0, input.lens),
    enabled: number !== null,
    placeholderData: keepPreviousDataForKeyAxes(input.repoPath, [
      [3, input.lens],
    ]),
    staleTime: 0,
  });
  // Another number's retained data, or a cached state whose refetch is still
  // fetching or parked, never answers; a failure leaves the align armed.
  const answered =
    number !== null &&
    details.isSuccess &&
    !details.isPlaceholderData &&
    !details.isFetching &&
    !details.isPaused;
  return {
    number,
    answered,
    state: details.data?.state,
    refetch: details.refetch,
  };
}

/** A settled align's owed scroll, from `useOwedAlignScroll`. */
export interface OwedAlignScroll {
  /** The `data-row` key still owed a scroll. */
  readonly row: string | null;
  /** Owes `row` a scroll in the live scope; called only from the settle. */
  readonly owe: (row: string) => void;
  /** Dates the re-read a settle requested; called only from the settle, after `owe`. */
  readonly awaitReread: () => void;
  /** Whether a page or error dated `at` answers after the requested re-read. */
  readonly answeredSince: (at: number) => boolean;
  /** Gives the debt up unscrolled (the user's own tab pick). */
  readonly drop: () => void;
  /** Whether the open owns the list's first position (`scrollArrival`). */
  readonly arrival: boolean;
  /** For `useOwedAlignReveal` only. */
  readonly owedScope: string;
  /** For `useOwedAlignReveal` only. */
  readonly scope: string;
  /** For `useOwedAlignReveal` only. */
  readonly setRow: Dispatch<SetStateAction<string | null>>;
}

/** The owed scroll's state, per call site. */
export function useOwedAlignScroll(input: {
  repoPath: string;
  lens: RemoteLens;
  pending: boolean;
}): OwedAlignScroll {
  // Only `owe` owes a row, so plain clicks and arrow-key nav never gain a
  // scroll from it.
  const [row, setRow] = useState<string | null>(null);
  // The visit and lens the scroll is owed in: the caller outlives a repository
  // switch, rendered or not, and row keys are only `kind:id`.
  const scope = `${useRepoVisitKey(input.repoPath)}\n${input.lens}`;
  const [owedScope, setOwedScope] = useState(scope);
  // When the settle requested a re-read (0: none), so a page or error the
  // re-read replaces never retires the scroll; strict, since a page written in
  // the settle's own millisecond can predate it.
  const [rereadAt, setRereadAt] = useState(0);
  return {
    row,
    owe: (key) => {
      setRow(key);
      setOwedScope(scope);
      setRereadAt(0);
    },
    awaitReread: () => setRereadAt(Date.now()),
    answeredSince: (at) => rereadAt === 0 || at > rereadAt,
    drop: () => setRow(null),
    // An align armed by the landing, or one this visit and lens still owes a
    // scroll to, owns the list's first position.
    arrival: input.pending || (row !== null && owedScope === scope),
    owedScope,
    scope,
    setRow,
  };
}

/**
 * Pays the owed scroll: dropped once another selection or scope lands,
 * scrolled once when the list draws the row, retired unscrolled once the list
 * settles without it. `drawn` and `settled` are the caller's terms.
 */
export function useOwedAlignReveal(
  owed: OwedAlignScroll,
  input: {
    root: RefObject<HTMLElement | null>;
    selectedRowKey: string | null;
    drawn: boolean;
    settled: boolean;
  },
): void {
  const { row, owedScope, scope, setRow } = owed;
  const { root, selectedRowKey, drawn, settled } = input;
  useLayoutEffect(() => {
    if (row === null) return;
    if (row !== selectedRowKey || owedScope !== scope) {
      setRow(null);
      return;
    }
    if (drawn) {
      // A pinned strip can share its row's key and renders before the list
      // row, so the last match is the one to reveal.
      const rows = root.current?.querySelectorAll<HTMLElement>(
        `[data-row="${CSS.escape(row)}"]`,
      );
      rows?.[rows.length - 1]?.scrollIntoView({ block: "nearest" });
      setRow(null);
    } else if (settled) {
      setRow(null);
    }
  }, [row, selectedRowKey, owedScope, scope, drawn, settled, setRow, root]);
}
