import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { presentError } from "@/lib/error-summary";
import { useRepoIdentity } from "@/lib/git/queries";
import { peekRepoIdentity } from "@/lib/git/repo-identity";
import { useMutation } from "@/lib/started-mutation";
import { toastComposedError } from "@/lib/toast";
import { isUnread, rereadWhileUnread } from "@/lib/unread-store";
import {
  type CommitOptionName,
  type CommitOptions,
  loadCommitOptions,
  saveCommitOption,
} from "./store";

const COMMIT_OPTION_SAVE_FAILED = "The option wasn't saved";

// Keyed by repository identity, as the record is, and outside ["repo", …]: a repo
// write's settle would otherwise re-read disk over an option just toggled.
const OPTIONS_ROOT = "commit-options";
const optionsKey = (identity: string) => [OPTIONS_ROOT, identity] as const;

/** The remembered options as a surface may show them. Only `ready` carries
 *  values, so a pending or failed read can't be rendered as "off". */
export type CommitOptionsRead =
  | { status: "pending" | "failed"; options: null }
  | { status: "ready"; options: CommitOptions };

const PENDING: CommitOptionsRead = { status: "pending", options: null };
const FAILED: CommitOptionsRead = { status: "failed", options: null };

/** A repository's remembered options. `failed` means there are no values to show:
 *  an identity that can't be resolved, or a store no read has got through. The store is
 *  read again by itself until it answers and stays `failed` meanwhile, since `pending`
 *  would hold Commit for each try. A failed re-read keeps the last known values, or a
 *  passing error would turn a sign-off off with nothing pressed. `retry` reads again at
 *  once after either failure and does nothing otherwise. */
export function useCommitOptions(repo: string): {
  read: CommitOptionsRead;
  retry: () => void;
} {
  const identity = useRepoIdentity(repo);
  const options = useQuery({
    // Never fetched under "": disabled until the identity resolves.
    queryKey: optionsKey(identity.data ?? ""),
    queryFn: () => loadCommitOptions(repo),
    enabled: identity.data !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    // Local read: "online" mode would park it offline and hold Commit with it.
    networkMode: "always",
    ...rereadWhileUnread,
  });
  const read = ((): CommitOptionsRead => {
    switch (true) {
      case identity.data === undefined:
        return identity.isError ? FAILED : PENDING;
      case options.data === undefined:
        return isUnread(options) ? FAILED : PENDING;
      default:
        return { status: "ready", options: options.data };
    }
  })();
  const retry = () => {
    // Over older data `isError` stays through a re-read; without any, `failed` does.
    if (read.status !== "failed" && !options.isError) return;
    void (identity.data === undefined ? identity : options).refetch();
  };
  return { read, retry };
}

/** A save's payload: the write reads its target from here, never a render. */
interface SaveCommitOptionVars {
  /** The checkout path the option was toggled in. */
  repo: string;
  name: CommitOptionName;
  value: boolean;
}

/** One record's unsettled saves, oldest first, over the values known to be on
 *  disk (null when no read had answered). */
interface Unsettled {
  saved: CommitOptions | null;
  writes: SaveCommitOptionVars[];
}

// Module-level, not per hook: the box and the dialog (whose control the palette
// uses) each hold their own mutation over the same record.
const unsettled = new Map<string, Unsettled>();

/** The window-focus sweep's re-read: another window may have saved an option. The
 *  values on screen stand until it answers. Two records are left out: one with an
 *  unsettled save, which a read landing before the write would show turned back
 *  (its last settle reads anyway), and one with no values yet, whose first read runs
 *  or which is read again by itself. */
export function refreshCommitOptionsOnFocus(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    queryKey: [OPTIONS_ROOT],
    predicate: ({ queryKey, state }) =>
      state.data !== undefined && !unsettled.has(String(queryKey[1])),
  });
}

/** Shows what the record owes: disk's values under every write still unsettled. */
function showOwed(
  queryClient: QueryClient,
  identity: string,
  { saved, writes }: Unsettled,
) {
  if (saved === null) return;
  const owed = { ...saved };
  for (const w of writes) owed[w.name] = w.value;
  queryClient.setQueryData<CommitOptions>(optionsKey(identity), owed);
}

/** The value one option's newest unsettled save asks for, whichever worktree it was
 *  made in; null with none. The identity is the session's, since the query cache drops
 *  that of a repository left behind while its commit's hooks still run. */
export function commitOptionOwed(
  repo: string,
  name: CommitOptionName,
): boolean | null {
  const identity = peekRepoIdentity(repo);
  if (identity === undefined) return null;
  const { writes } = unsettled.get(identity) ?? { writes: [] };
  return writes.findLast((w) => w.name === name)?.value ?? null;
}

/** One option's value as the app shows it now, unsettled saves included. Null while
 *  no values are cached; stale after another window's save. */
export function commitOptionNow(
  queryClient: QueryClient,
  repo: string,
  name: CommitOptionName,
): boolean | null {
  const identity = peekRepoIdentity(repo);
  if (identity === undefined) return null;
  return (
    queryClient.getQueryData<CommitOptions>(optionsKey(identity))?.[name] ??
    null
  );
}

/** Saves one option. Optimistic; a failed save puts back only its own option and
 *  says so. Callers hold their control until {@link useCommitOptions} is
 *  `ready`. */
export function useSaveCommitOption(repo: string) {
  const queryClient = useQueryClient();
  const identity = useRepoIdentity(repo).data;
  return useMutation({
    mutationFn: (vars: SaveCommitOptionVars) =>
      saveCommitOption(vars.repo, vars.name, vars.value),
    // Local write: "online" mode would park it offline.
    networkMode: "always",
    onMutate: async (vars: SaveCommitOptionVars) => {
      if (identity === undefined) return;
      const key = optionsKey(identity);
      let entry = unsettled.get(identity);
      // Before the await, so an overlapping toggle joins this entry instead of
      // reading this one's optimistic value as saved.
      if (entry === undefined) {
        entry = {
          saved: queryClient.getQueryData<CommitOptions>(key) ?? null,
          writes: [],
        };
        unsettled.set(identity, entry);
      }
      const write = { ...vars };
      entry.writes.push(write);
      // A running read may predate this write; the last settle reads again.
      await queryClient.cancelQueries({ queryKey: key });
      showOwed(queryClient, identity, entry);
      return { identity, entry, write };
    },
    onSuccess: (_data, vars, ctx) => {
      if (ctx?.entry.saved)
        ctx.entry.saved = { ...ctx.entry.saved, [vars.name]: vars.value };
    },
    onError: (e) =>
      toastComposedError({
        title: COMMIT_OPTION_SAVE_FAILED,
        errors: [e],
        description: presentError(e).summary,
      }),
    onSettled: (_data, _error, _vars, ctx) => {
      if (!ctx) return;
      const { identity: id, entry, write } = ctx;
      entry.writes = entry.writes.filter((w) => w !== write);
      showOwed(queryClient, id, entry);
      // Only the last settle re-reads: an earlier one's read could land without
      // a write still queued, and show that option turned back.
      if (entry.writes.length > 0) return;
      unsettled.delete(id);
      void queryClient.invalidateQueries({ queryKey: optionsKey(id) });
    },
  });
}
