import type { LocalPr } from "./local";

// Type imports only: ./local imports this module.

/** What `pending`, a record's paused merge or unfinished update, names under `key`. The
 *  stored record is untrusted JSON: a path that is there is kept whatever else is broken, and
 *  the command refuses the whole list over one that is no text. */
export function namedIn(
  pending: unknown,
  key: "worktreePath" | "opId",
): string[] {
  if (typeof pending !== "object" || pending === null) return [];
  const value = (pending as Record<string, unknown>)[key];
  return typeof value === "string" && value !== "" ? [value] : [];
}

/** Whether a record is over, so that its unfinished update is the app's to discard. A missing or
 *  unknown status, as the file can hold, is no end. */
export const isOver = ({ status }: Pick<LocalPr, "status">) =>
  status === "closed" || status === "merged";

/** The conflict checkouts and journal entries that records still name: any record's paused
 *  merge, and the update of one that isn't over. The sweep, the list of kept checkouts and the
 *  removal of one all pass these, so none counts as kept what another counts as named.
 *  `paused_checkouts` in src-tauri/src/local_prs.rs, which the removal asks again, mirrors it. */
export function keepListsOf(prs: LocalPr[]): {
  keepPaths: string[];
  keepOpIds: string[];
} {
  const keepPaths: string[] = [];
  const keepOpIds: string[] = [];
  for (const pr of prs) {
    const update = isOver(pr) ? undefined : pr.pendingUpdate;
    for (const pending of [pr.pendingMerge, update]) {
      keepPaths.push(...namedIn(pending, "worktreePath"));
      keepOpIds.push(...namedIn(pending, "opId"));
    }
  }
  return { keepPaths, keepOpIds };
}
