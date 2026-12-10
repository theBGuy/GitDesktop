import {
  type DefaultError,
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

/**
 * The details read that tells a list which state tab lists an item opened from
 * outside it. `number` is the item's id while every gate term holds, else null;
 * `answered` holds once a read issued after the arm answered for that number.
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
  // id is untrusted (a hand-editable store feeds one route), so only a positive
  // integer reads.
  const selectedNumber =
    input.selected?.kind === "remote" ? Number(input.selected.id) : Number.NaN;
  const number =
    input.pending &&
    input.onTab &&
    input.forgeReady &&
    input.lensSettled &&
    Number.isInteger(selectedNumber) &&
    selectedNumber > 0
      ? selectedNumber
      : null;
  // The detail view's entry with `staleTime: 0`, so data minted before the arm
  // can't answer it; staleTime is per observer, so the view keeps its own
  // window on the same key. Key index 3 is the lens: no placeholder crosses it.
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
  return {
    row,
    owe: (key) => {
      setRow(key);
      setOwedScope(scope);
    },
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
