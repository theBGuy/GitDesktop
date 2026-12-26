import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import {
  forgeAwaitingFirstAnswer,
  forgeStatusOptions,
  remotesOptions,
  useForgeStatus,
  useRemotes,
  useRemoteUrl,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens } from "@/lib/git/types";
import { noteFilterChange } from "@/lib/stores/list-scroll";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastErrorWithNote } from "@/lib/toast";
import { loadRepoLens, saveRepoLens } from "./store";

// Deliberately OUTSIDE the ["repo", …] subtree (like `useRepoIdentity`'s key):
// every repo mutation invalidates that whole prefix, and an invalidation
// refetches an active query whatever its staleTime — which would re-read disk
// and overwrite a session-only lens applied by a navigation, repainting the
// other lens's pull request under the selected number.
export const lensKey = (repo: string) => ["repo-lens", repo] as const;

/** The cached lens for a repo, unfiltered by the gate: the persisted choice, or
 *  a session-only lens a navigation applied over it. Read by
 *  {@link useLensState}, whose projections surfaces take, and held observed by
 *  `OpenRepoLensKeeper`. */
export function useRepoLensRaw(repo: string) {
  return useQuery({
    queryKey: lensKey(repo),
    queryFn: () => loadRepoLens(repo),
    // The store is the source of truth; there's no server to go stale against.
    staleTime: Number.POSITIVE_INFINITY,
    // A local read behind an IPC call: without this it parks while the browser
    // reports offline, and the retries that heal a rejected identity never run.
    networkMode: "always",
  });
}

/** A lens input has answered AND is not re-answering: a cached-but-refetching read
 *  serves a provisional value that the landing refetch can flip. An ERROR counts as
 *  settled — it yields a stable "origin". */
const lensReadSettled = (q: { isPending: boolean; isFetching: boolean }) =>
  !q.isPending && !q.isFetching;

/** The one spelling of "this remotes list offers the upstream lens", so the gate,
 *  the waiting window and {@link cachedLensGone} can't disagree on it. */
const offersUpstream = (remotes: readonly string[] | undefined) =>
  Boolean(remotes?.includes("upstream"));

/** The forge half of the gate. Signed out, the status still names a github.com
 *  repo, but resolving the parent needs `gh repo view`, so the upstream lens can't
 *  be offered. */
const forgeOffersUpstream = (forge: ForgeStatus | undefined) =>
  forge?.provider === "github" && Boolean(forge.authenticated);

/** The gate and lens from the three reads' data, shared by {@link useLensState} and
 *  {@link cachedRepoLens} so the two can't drift. A read with no data counts as
 *  failing its gate input, so a cold cache yields "origin". */
export function lensFromReads(
  forge: ForgeStatus | undefined,
  remotes: readonly string[] | undefined,
  raw: RemoteLens | undefined,
): { gate: boolean; lens: RemoteLens } {
  const gate = forgeOffersUpstream(forge) && offersUpstream(remotes);
  return { gate, lens: gate && raw === "upstream" ? "upstream" : "origin" };
}

/** The imperative twin of {@link useRepoLens} for click-time and post-await reads:
 *  the same gate over the same three caches, read without subscribing. */
export function cachedRepoLens(
  queryClient: QueryClient,
  repo: string,
): RemoteLens {
  return lensFromReads(...cachedLensInputs(queryClient, repo)).lens;
}

/** Whether every cache {@link cachedRepoLens} reads has answered. Until then its
 *  "origin" is a default, not a verdict, so an in-app select could later resolve
 *  under the other lens. A cached "origin" choice is a verdict already:
 *  {@link cachedLensVerdict} answers it, this does not. */
export function cachedLensInputsComplete(
  queryClient: QueryClient,
  repo: string,
): boolean {
  return cachedLensInputs(queryClient, repo).every((v) => v !== undefined);
}

/** The cached lens, or null: "origin" for a cached choice of "origin" (no gate
 *  turns it into "upstream"), the gated lens once all three caches hold data,
 *  null otherwise. A cached input that is re-read can still move it, as for
 *  every cached read here. */
export function cachedLensVerdict(
  queryClient: QueryClient,
  repo: string,
): RemoteLens | null {
  const inputs = cachedLensInputs(queryClient, repo);
  const raw = inputs[2];
  if (raw === "origin") return "origin";
  return inputs.every((v) => v !== undefined)
    ? lensFromReads(inputs[0], inputs[1], raw).lens
    : null;
}

/** Whether a recorded `lens` is known to no longer resolve: "upstream" while the cached
 *  remotes list has answered without an `upstream` remote. Positive evidence only, so
 *  no remotes data, a forge gate closed with the remote present and a recorded
 *  "origin" all answer false; its answer depends on neither the forge status nor
 *  the stored lens. */
export function cachedLensGone(
  queryClient: QueryClient,
  repo: string,
  lens: RemoteLens,
): boolean {
  if (lens !== "upstream") return false;
  return upstreamGoneFrom(cachedLensInputs(queryClient, repo)[1]);
}

/** A remotes list that has answered without `upstream`: the one predicate behind
 *  {@link cachedLensGone}, {@link upstreamLensGap} and
 *  {@link useUpstreamRemoteGone}, so the imperative and the subscribed reads can't
 *  drift. No data is not evidence. */
const upstreamGoneFrom = (remotes: readonly string[] | undefined) =>
  remotes !== undefined && !offersUpstream(remotes);

/** Brings the caches {@link upstreamLensGap} reads up to date for a landing under
 *  the upstream lens. The remotes are always re-read, since one can have been removed
 *  since the cached list; the forge status only when the cached one is missing or
 *  shuts the gate, so a click into a repository in use waits for no network. Rejects
 *  when a read the gap still depends on fails. */
export async function refreshUpstreamLens(
  queryClient: QueryClient,
  repo: string,
): Promise<void> {
  const options = forgeStatusOptions(repo);
  const forge = forgeOffersUpstream(queryClient.getQueryData(options.queryKey))
    ? undefined
    : queryClient.fetchQuery({ ...options, staleTime: 0 });
  // Claimed now: the remotes can fail, or settle the gap, ahead of it. A status that
  // failed with nothing loaded is dropped unless a view observes it, since
  // `retryOnMount: false` would show the next visit this outage without asking.
  forge?.catch(() =>
    queryClient.removeQueries({
      queryKey: options.queryKey,
      exact: true,
      predicate: (query) =>
        query.state.data === undefined && query.getObserversCount() === 0,
    }),
  );
  const remotes = await queryClient.fetchQuery({
    ...remotesOptions(repo),
    staleTime: 0,
  });
  if (!upstreamGoneFrom(remotes)) await forge;
}

/** Why {@link upstreamLensGap} says the upstream lens won't hold. "unread" is a cache
 *  with no answer. "unconfirmed" is a status that shuts the gate without saying why:
 *  a null provider is any repository lookup that didn't answer, never proof of
 *  another host, and a signed-out one can be a failed check. */
export type UpstreamLensGap =
  "noRemote" | "notGitHub" | "rateLimited" | "unconfirmed" | "unread";

/** What keeps `repo`'s view from resolving a lens of "upstream" now, or null when it
 *  would: the gate {@link useRepoLens} applies, over the same caches. Without it the
 *  view reads the number on the fork, which is another pull request. */
export function upstreamLensGap(
  queryClient: QueryClient,
  repo: string,
): UpstreamLensGap | null {
  const [forge, remotes] = cachedLensInputs(queryClient, repo);
  if (lensFromReads(forge, remotes, "upstream").lens === "upstream")
    return null;
  if (upstreamGoneFrom(remotes)) return "noRemote";
  if (forge === undefined || remotes === undefined) return "unread";
  if (forge.provider !== null && forge.provider !== "github")
    return "notGitHub";
  return forge.probeError === "rateLimited" ? "rateLimited" : "unconfirmed";
}

/** The subscribed twin of {@link cachedLensGone}'s remotes half: true once `repo`'s
 *  remotes list has answered without an `upstream` remote. Re-renders when the list
 *  loses it, which the gated lens alone can't signal while the forge status is
 *  pending. */
export function useUpstreamRemoteGone(repo: string): boolean {
  return upstreamGoneFrom(useRemotes(repo).data);
}

/** The three caches the imperative reads take, so they can't drift apart. */
function cachedLensInputs(queryClient: QueryClient, repo: string) {
  return [
    queryClient.getQueryData<ForgeStatus>(["repo", repo, "forge-status"]),
    queryClient.getQueryData<string[]>(remotesOptions(repo).queryKey),
    queryClient.getQueryData<RemoteLens>(lensKey(repo)),
  ] as const;
}

/** Every async read the lens resolves from, each hook called unconditionally in ONE
 *  body and listed once in `inputs`, so `settled` and `answered` can't cover different
 *  sets (a new read must still be added to it); consumers take these, never re-derive them.
 *  `answered` (no input pending) holds through a refetch of an input that already has
 *  data, so a consumer that can take a cached lens the refetch may still move doesn't
 *  wait on each new observer's refetch; a failed read counts as answered, unlike
 *  {@link cachedLensInputsComplete}, which needs data in every cache. It drops again when
 *  a forge status that failed with no data is re-probed. `waiting` is the
 *  window before the forge's FIRST answer on a repo with an upstream remote; never
 *  `!settled`, which flips on every background refetch. `storedLens` is the cached
 *  choice, ungated: what a supported fork settles on, and "origin" until it is read.
 *  `storedLensKnown` says it has been, `storedLensPending` that its first read is still
 *  out; both are false once that read failed. They wait on neither the forge nor the
 *  remotes. */
export function useLensState(repo: string): {
  gate: boolean;
  lens: RemoteLens;
  settled: boolean;
  answered: boolean;
  waiting: boolean;
  storedLens: RemoteLens;
  storedLensKnown: boolean;
  storedLensPending: boolean;
} {
  const forge = useForgeStatus(repo);
  const remotes = useRemotes(repo);
  const raw = useRepoLensRaw(repo);
  const inputs = [forge, remotes, raw];
  const { gate, lens } = lensFromReads(forge.data, remotes.data, raw.data);
  return {
    gate,
    lens,
    settled: inputs.every(lensReadSettled),
    answered: inputs.every((q) => !q.isPending),
    waiting:
      !gate && forgeAwaitingFirstAnswer(forge) && offersUpstream(remotes.data),
    storedLens: raw.data ?? "origin",
    storedLensKnown: raw.data !== undefined,
    storedLensPending: raw.isPending,
  };
}

/** Whether the origin|upstream lens applies at all: a GitHub fork (an `upstream`
 *  remote present) is the only shape where the parent differs from origin. On
 *  GitLab/Bitbucket, or a repo with no upstream remote, the lens is a no-op and
 *  its UI stays hidden. Mirrors SyncControls' `hasUpstreamRemote` idiom. */
export function useLensGate(repo: string): boolean {
  return useLensState(repo).gate;
}

/** THE lens every PR/Issues surface consumes. Returns "origin" unless the gate
 *  passes AND the persisted value is "upstream" — so removing the upstream remote
 *  silently falls back to origin without touching the store. */
export function useRepoLens(repo: string): RemoteLens {
  return useLensState(repo).lens;
}

/** Stops a stored-lens read still running, or between retries, which would answer on
 *  top of a cache write made meanwhile. The cancel and its revert take effect in this
 *  call; the promise only reports the read's settle, so it isn't awaited. */
function cancelLensRead(queryClient: QueryClient, repo: string): void {
  void queryClient.cancelQueries({ queryKey: lensKey(repo), exact: true });
}

/** Tells both conversation lists of the open repository of a `lens` about to be cached that
 *  differs from the one shown ("origin" until one is read), since a list that isn't
 *  mounted, or hasn't read the old choice, can't see the change itself. */
function noteLensFlip(
  queryClient: QueryClient,
  repo: string,
  lens: RemoteLens,
): void {
  const shown = queryClient.getQueryData<RemoteLens>(lensKey(repo));
  if (lens === (shown ?? "origin")) return;
  noteFilterChange("pulls", repo);
  noteFilterChange("issues", repo);
}

/**
 * Point a repo at `lens`: persist it to disk when asked (fire-and-forget with an
 * error toast), write the query cache synchronously so the UI flips instantly,
 * and — when asked — clear any REMOTE PR/issue selection so a selected number
 * can't silently point at a different repo's item. A lens the cache already
 * holds is a UI no-op; the disk write is decided separately, below.
 *
 * Synchronous by contract, so a caller can apply the lens and navigate in the
 * same turn. That means the gate ({@link useLensGate}, an async pair of reads)
 * isn't consulted: the raw preference is written fail-open. Safe by
 * construction — {@link useRepoLens} re-gates on every read, so a repo that
 * isn't a fork keeps resolving to "origin" whatever is stored.
 *
 * `persist` separates the two callers. The switcher is the user CHOOSING a
 * lens, so it writes disk. A navigation only needs the view to land on the
 * right pull request — rewriting the stored preference from a notification
 * click would outlive the visit and change what every later session opens on.
 *
 * INVARIANT from that split: cache and disk DIVERGE by design once a navigation
 * applies a session-only lens, so persistence must never key off cache
 * equality. A switcher choice matching the cached value is exactly the case
 * where disk still holds the other one — hence the unconditional write, which
 * is safe because `saveRepoLens` is idempotent.
 *
 * The cache is written even when it already holds `lens`: the write also drops
 * an invalidation left on the entry (a GitHub account switch marks every query),
 * which would have the next view to mount read the stored lens over this one.
 *
 * A cache-only write holds while the entry stays cached and until an account switch,
 * after which a mounted view reads the stored lens again. No repo mutation refetches it
 * ({@link lensKey}), nor does a read still running land on it ({@link cancelLensRead}).
 *
 * `clearSelections` drops any REMOTE PR/issue selection, and only when the
 * lens actually flips, so re-applying the lens already showing never touches
 * the user's selection. A cache MISS counts as a flip: it is unknown, never
 * "origin", since the entry can be collected or never read while disk holds
 * either lens. Pass true whenever a sibling selection minted under the old lens
 * would outlive the flip: the switcher, and any navigation whose own selection
 * lands after this call (openPr/openIssue run `beforeSelect` inside the
 * navigator's transition callback, before its set(), so the clear can't fight
 * the landing). False only where nothing re-selects afterwards.
 */
export function applyRepoLens(
  queryClient: QueryClient,
  repo: string,
  lens: RemoteLens,
  { clearSelections, persist }: { clearSelections: boolean; persist: boolean },
): void {
  // Never decided by the cached lens: an explicit choice has to reach disk even
  // when the cache already shows it.
  if (persist) {
    // `saveRepoLens` refuses to write under a transiently unknown identity, so the
    // toast names the state left behind: the cache write below keeps the lens for
    // this session while disk still holds the previous choice.
    void saveRepoLens(repo, lens).catch((e) => {
      toastErrorWithNote(
        e,
        `Your fork/upstream view choice for ${repoNameFromPath(repo)} wasn't saved. This session keeps it; your next one opens on the previously saved choice.`,
      );
    });
  }
  cancelLensRead(queryClient, repo);
  const current = queryClient.getQueryData<RemoteLens>(lensKey(repo));
  noteLensFlip(queryClient, repo, lens);
  queryClient.setQueryData(lensKey(repo), lens);
  if (!clearSelections || current === lens) return;
  // A remote number selected under the old lens would resolve against the
  // wrong repo — drop it. Local + Jira selections are lens-independent. A prune,
  // so it never bumps the interaction epoch: every caller bumps for itself (a
  // navigator at its request, the switcher's note, a create or promote
  // continuation's own note), and a bump from inside a navigator's
  // `beforeSelect` would retire a newer action claimed before that callback ran.
  useUiStore.getState().clearRemoteSelections();
}

/** The switcher's setter — {@link applyRepoLens} with the selection clears and the disk
 *  write on, since this path is the user choosing the lens. It is therefore the user's
 *  door: the interaction is noted FIRST, or a settling navigation lands and applies ITS
 *  lens over the choice just made. One exception: a call from inside a navigator's
 *  `beforeSelect` (the branch-chip route) is covered by that navigator's own
 *  request-time epoch bump instead, and the note is a no-op there. Navigation-owned
 *  direct {@link applyRepoLens} callers stay silent — each is re-checked by its
 *  navigator's `stillValid`. A create continuation that flips the lens itself
 *  (CreatePrDialog's upstream arm) does note the interaction, but only while its repo
 *  is the live one: off-screen the epoch and the selection clears would hit the repo
 *  the user moved to instead. */
export function useSetRepoLens(repo: string) {
  const queryClient = useQueryClient();
  const noteUserInteraction = useUiStore((s) => s.noteUserInteraction);
  return useCallback(
    (lens: RemoteLens) => {
      noteUserInteraction();
      applyRepoLens(queryClient, repo, lens, {
        clearSelections: true,
        persist: true,
      });
    },
    [queryClient, repo, noteUserInteraction],
  );
}

/** Drop a repo's CACHED lens back to "origin" — the companion to the store's
 *  `deleteRepoLens` for the detach path. Because {@link lensKey} sits outside
 *  the ["repo", …] subtree, no mutation's invalidation reconciles the cache with
 *  the deleted disk entry: without this, re-adding the upstream remote in the
 *  same session would resurrect the preference the delete dropped. So would a read
 *  begun before the delete, hence the cancel. */
export function clearRepoLensCache(
  queryClient: QueryClient,
  repo: string,
): void {
  cancelLensRead(queryClient, repo);
  noteLensFlip(queryClient, repo, "origin");
  queryClient.setQueryData<RemoteLens>(lensKey(repo), "origin");
}

/** Parse "owner/repo" from a remote's URL (both `https://host/owner/repo(.git)`
 *  and `git@host:owner/repo(.git)` forms). Returns null when the remote is
 *  absent or the URL doesn't parse. Drives the switcher tooltips, the remote
 *  section label, and the issue-create-on-parent confirm framing. */
export function useRemoteSlug(
  repo: string,
  remote: RemoteLens,
  enabled: boolean,
): string | null {
  const url = useRemoteUrl(repo, remote, enabled).data;
  return url ? slugFromRemoteUrl(url) : null;
}

/** "owner/repo" from a git remote URL, or null. Handles the scp-like
 *  (`git@host:o/r`, `host:o/r`, `git@[v6]:o/r`) and scheme (`https://host/o/r`)
 *  forms, with or without a trailing `.git`. */
export function slugFromRemoteUrl(url: string): string | null {
  // A scheme URL naming only a host has no repository; the scheme strip below
  // wouldn't match it and its parts would read as "<scheme>/<host>".
  const unslashed = url.trim().replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*$/i.test(unslashed)) return null;
  // Case-sensitive to agree with Rust `remote_path`, whose slug the detail
  // requests use: a `.GIT` remote keeps its suffix on both sides.
  const trimmed = unslashed.replace(/\.git$/, "");
  // A drive letter is a local path. Rust refuses one in `forge_url_host` (on
  // Windows) and `parse_owner_host`; `remote_path` alone reads `C:/x` as host `c`.
  if (/^[a-z]:[\\/]/i.test(trimmed)) return null;
  // scp-like `[user@]host:owner/repo`, the user optional and a bracketed IPv6
  // host keeping its own colons; a scheme URL never reads that way.
  const scp = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? null
    : trimmed.match(/^(?:[^@/]+@)?(?:\[[^\]/]*\]|[^:/[\]]+):(.+)$/);
  const path = scp ? scp[1] : trimmed.replace(/^[a-z]+:\/\/[^/]+\//i, "");
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  // owner/repo are the last two path segments (GitLab subgroups collapse to the
  // final owner segment, which is fine for a display label).
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}
