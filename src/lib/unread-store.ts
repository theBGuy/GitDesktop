import type { Query } from "@tanstack/react-query";

// For a query over an app-data store: its open rejects while the file can't be read.

const REREAD_MS = 5_000;

/** Spread into the query's options: it reads again by itself for as long as it failed and
 *  has nothing to show, since an always-mounted reader never remounts. Unfocused too: the
 *  user works in another window. */
export const rereadWhileUnread = {
  refetchInterval: ({
    state,
  }: {
    state: Pick<Query["state"], "status" | "data">;
  }): number | false =>
    state.status === "error" && state.data === undefined ? REREAD_MS : false,
  refetchIntervalInBackground: true,
};

/** Nothing was ever read, and the last try failed or its re-read is running. react-query
 *  sets such a query back to pending for each re-read and clears its error, so neither
 *  `isPending` nor `isError` says this steadily; only `errorUpdateCount` stays. */
export const isUnread = (read: {
  data: unknown;
  errorUpdateCount: number;
}): boolean => read.data === undefined && read.errorUpdateCount > 0;

/** Pending for the first time: what may show a skeleton or hold an action. */
export const isFirstRead = (read: {
  data: unknown;
  errorUpdateCount: number;
  isPending: boolean;
}): boolean => read.isPending && !isUnread(read);
