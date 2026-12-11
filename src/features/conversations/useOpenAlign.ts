import {
  type DefaultError,
  hashKey,
  type QueryClient,
  type QueryKey,
  type UseQueryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useEffectEvent,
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

let alignArms = 0;
/** Mints an arm id no mount has used: a caller keys its per-arm read on it (the
 *  pull request list's merge-state probe), so a remounted list never reuses an
 *  earlier mount's entry. */
const nextAlignArm = () => ++alignArms;

/**
 * Marks what `filters` match stale. By default their next answer comes from a
 * request started after this call: reads in flight are cancelled, then whatever
 * the cancel reverted (which erases the mark) or no read has answered since is
 * invalidated again, joining a read started meanwhile. With `"none"` nothing
 * is refetched and only inactive reads are cancelled: a query with no enabled
 * observer, so a read only disabled observers watch is cut short too. A read
 * an enabled observer holds is left to answer, and its entry is marked stale
 * again once it does.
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
 * outside it. `number` is the item's id while every gate term holds, else null.
 * One arm spans one open (the pending align on a selection, per visit and
 * lens), and a closed gate keeps it. `answered` holds while that number's read
 * is a success at rest (no placeholder, no fetch in flight, not paused) and a
 * read started after the arm has fetched; the read in flight at the arm and an
 * app cache write never count as that fetch. It says nothing of where the data
 * at rest came from: a later app cache write can change the `state` reported
 * while `answered` stays true. The arm reads the details again each time it
 * comes to rest with no answer of its own.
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
  /** A success at rest for `number`, once a read started after the arm has
   *  fetched; a later cache write can still move `state`. */
  answered: boolean;
  state: string | undefined;
  /** One id per open (the pending align on a selection, per visit and lens),
   *  kept while the gate is closed and new when the align is armed again;
   *  never reused within a page load. */
  arm: number;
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
  // The arm is keyed on the open, not the gate: a background refetch unsettles
  // the lens and closes the gate, and that must not discard the arm's own read.
  // It notes the details read in flight for its number when it started (a hover
  // prefetch, the detail view's own read), whose answer predates the arm
  // whenever it lands. Its promise names it: query-core starts a new one for
  // every read and keeps it through a pause or a joined call. The arm is minted
  // inside a function React calls, since the compiler may cache a zero-input
  // call made in render.
  const client = useQueryClient();
  const visitKey = useRepoVisitKey(input.repoPath);
  const armNumber = input.pending ? selectedNumber : null;
  const armKey =
    armNumber === null ? "" : `${visitKey}\n${input.lens}\n${armNumber}`;
  // While the gate is open `number` equals `armNumber`, so the subscription
  // below matches the observer's own entry.
  const detailsKey = input.details(
    input.repoPath,
    armNumber ?? 0,
    input.lens,
  ).queryKey;
  const detailsHash = hashKey(detailsKey);
  const mintArm = () => {
    const entry =
      armNumber === null
        ? undefined
        : client.getQueryCache().find({ queryKey: detailsKey, exact: true });
    return {
      key: armKey,
      n: nextAlignArm(),
      preArmRead:
        entry && entry.state.fetchStatus !== "idle" ? entry.promise : undefined,
    };
  };
  const [arm, setArm] = useState(mintArm);
  if (arm.key !== armKey) setArm(mintArm);
  // The arm whose own read has answered: a fetched answer from any read but the
  // one in flight at the arm, counted as it lands, never by a clock. An app
  // cache write (`setQueryData`) is no forge answer read after the arm.
  const [landed, setLanded] = useState(0);
  useEffect(() => {
    if (number === null) return;
    const { n, preArmRead } = arm;
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.query.queryHash === detailsHash &&
        event.action.type === "success" &&
        !event.action.manual &&
        event.query.promise !== preArmRead
      )
        setLanded(n);
    });
  }, [number, arm, client, detailsHash]);
  // Another number's retained data, or a cached state whose refetch is still
  // fetching or parked, never answers; a failure leaves the align armed.
  const atRest =
    number !== null &&
    details.isSuccess &&
    !details.isPlaceholderData &&
    !details.isFetching &&
    !details.isPaused;
  // Called only while the details are idle, so any read it joins started after
  // the arm; joining never cancels another view's read in flight.
  const reread = useEffectEvent(() => {
    void details.refetch({ cancelRefetch: false });
  });
  // An arm reads again each time it comes to rest with no answer of its own
  // (for example its observer started no read, joined the read in flight at the
  // arm, or a cancel reverted its read to earlier data), and when a cache write
  // moves the state.
  const owed =
    atRest && landed !== arm.n ? `${arm.n}\n${details.data?.state}` : null;
  useEffect(() => {
    if (owed !== null) reread();
  }, [owed]);
  return {
    number,
    answered: atRest && landed === arm.n,
    state: details.data?.state,
    arm: arm.n,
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
  selected: { kind: string; id: string } | null;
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
  // A remote id the align cannot read is disarmed after the commit, which
  // would already have spent the visit's stored offset.
  const armed =
    input.pending &&
    !(
      input.selected?.kind === "remote" &&
      openAlignNumber(input.selected.id) === null
    );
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
    arrival: armed || (row !== null && owedScope === scope),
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
