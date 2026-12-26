import {
  hashKey,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { withAppStoreLock } from "@/lib/app-store-lock";
import { usePendingRepoWrites } from "@/lib/git/queries";
import {
  foldIdentityKey,
  mergeById,
  repoIdentity,
  repoIdentityStrict,
} from "@/lib/git/repo-identity";
import type { RemoteLens } from "@/lib/git/types";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { useMutation } from "@/lib/started-mutation";
import { toastError } from "@/lib/toast";
import { rereadWhileUnread } from "@/lib/unread-store";

/** One pending draft comment in a not-yet-submitted batch review. `id` is a local
 *  uuid (these drafts never leave the client until the review is submitted). */
export interface ReviewDraft {
  id: string;
  path: string;
  line: number;
  /** "new" (right side) or "old" (left side). */
  side: "new" | "old";
  /** First line of a multi-line range (1-based); omitted for a single line. */
  startLine?: number;
  body: string;
  createdAt: string;
}

/** Drafts for one PR/MR, keyed `${lens}#${number}`. The lens is part of the key
 *  because a fork's origin and upstream lenses surface DIFFERENT PRs under the same
 *  number — without it a draft written on one would be submitted against the other. */
type PrDrafts = Record<string, ReviewDraft[]>;

const draftKey = (lens: RemoteLens, number: number) => `${lens}#${number}`;

/** The bare-number key this lens key supersedes. Pre-lens drafts recorded no lens, so
 *  policy adopts them as origin — the safe default (the fork's own PR). */
const legacyDraftKey = (lens: RemoteLens, number: number) =>
  lens === "origin" ? String(number) : undefined;

// Personal app-data, keyed by repo path → per-PR drafts — never written into the
// repo itself. Mirrors `local.ts`'s store idiom.
const STORE_FILE = "pr-review-drafts.json";
const getStore = memoizedStoreLoader(STORE_FILE);

// Serialize every read-modify-write on this store through one in-process queue.
// Without it, two overlapping mutations each reload the SAME disk snapshot before
// either saves, and the later write drops the earlier one's change (a lost update).
// The queue plus writeRepo's force-save keep each reload current within this
// process; each mutation reloads under the cross-instance store lock, so another
// app instance's saved drafts are read back rather than overwritten.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

/** Merge two per-PR draft maps, de-duplicating each PR's drafts by id (`keep`
 *  wins). Folds a legacy checkout-path draft map into the identity key's. */
function mergeDrafts(keep: PrDrafts | undefined, extra: PrDrafts): PrDrafts {
  const out: PrDrafts = { ...(keep ?? {}) };
  for (const [num, drafts] of Object.entries(extra)) {
    out[num] = mergeById(out[num], drafts);
  }
  return out;
}

// Keyed by the repo's worktree-stable identity (not its checkout path) so draft
// reviews are shared across the main checkout and every worktree. Reads merge in
// any drafts still under a legacy checkout-path key (folded on the next write).
async function readMerged(repo: string, id: string): Promise<PrDrafts> {
  const store = await getStore();
  const primary = (await store.get<PrDrafts>(id)) ?? {};
  const legacy = id === repo ? {} : ((await store.get<PrDrafts>(repo)) ?? {});
  return mergeDrafts(primary, legacy);
}

async function reloadRaw(): Promise<void> {
  await reloadToleratingEmptyStore(await getStore());
}

/** Identity store key for `repo` (`identity` resolved before the store lock),
 *  folding any legacy checkout-path drafts onto it once. Call under the lock after
 *  `reloadRaw`. */
async function keyFor(repo: string, identity: string): Promise<string> {
  const store = await getStore();
  return foldIdentityKey<PrDrafts>(
    store,
    "pr-review-drafts",
    repo,
    identity,
    mergeDrafts,
  );
}

async function readByKey(key: string): Promise<PrDrafts> {
  const store = await getStore();
  return (await store.get<PrDrafts>(key)) ?? {};
}

async function writeRepo(key: string, drafts: PrDrafts): Promise<void> {
  const store = await getStore();
  await store.set(key, drafts);
  // Autosave is off for this store, so only this save persists the change;
  // the next serialized reload reads it back, not a pre-write snapshot.
  await store.save();
}

/** Folds a pre-lens bare-number entry onto its `origin#…` key, returning the map to
 *  mutate. Non-destructive and incremental like the checkout-path fold above: the
 *  drafts move with the caller's own write, one PR at a time, never as a sweep. */
function foldLegacyKey(
  all: PrDrafts,
  lens: RemoteLens,
  number: number,
): PrDrafts {
  const legacy = legacyDraftKey(lens, number);
  if (legacy === undefined || all[legacy] === undefined) return all;
  const k = draftKey(lens, number);
  const next = { ...all, [k]: mergeById(all[k], all[legacy]) };
  delete next[legacy];
  return next;
}

function draftsOf(
  all: PrDrafts,
  lens: RemoteLens,
  number: number,
): ReviewDraft[] {
  const own = all[draftKey(lens, number)];
  const legacy = legacyDraftKey(lens, number);
  const legacyDrafts = legacy === undefined ? undefined : all[legacy];
  return legacyDrafts ? mergeById(own, legacyDrafts) : (own ?? []);
}

/** Rejects while the repository can't be looked up: under the checkout path alone, its
 *  comments would read as none. */
export async function listDrafts(
  repo: string,
  lens: RemoteLens,
  number: number,
): Promise<ReviewDraft[]> {
  const id = await repoIdentityStrict(repo);
  return draftsOf(await readMerged(repo, id), lens, number);
}

/** Whether this PR surely has no pending comment, asked before a comment goes out in
 *  public. False also stands for every doubt, and it never rejects; a damaged file set
 *  aside earlier counts as holding none, since its notice has told the user. It runs behind
 *  this app's writes, in memory before their save, and re-reads the file for others'. */
export async function surelyNoDrafts(
  repo: string,
  lens: RemoteLens,
  number: number,
): Promise<boolean> {
  return serialize(async () => {
    const id = await repoIdentityStrict(repo);
    // The folder itself is what stands in for a repository that git doesn't find.
    if (id === repo) return false;
    return withAppStoreLock(STORE_FILE, async () => {
      const found = await reloadToleratingEmptyStore(await getStore());
      if (found !== "read" && found !== "missing") return false;
      return draftsOf(await readMerged(repo, id), lens, number).length === 0;
    });
  }).catch(() => false);
}

export async function addDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
  draft: ReviewDraft,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const repoKey = await keyFor(repo, identity);
        const all = foldLegacyKey(await readByKey(repoKey), lens, number);
        const k = draftKey(lens, number);
        await writeRepo(repoKey, { ...all, [k]: [...(all[k] ?? []), draft] });
      });
    });
  });
}

export async function updateDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
  id: string,
  body: string,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const repoKey = await keyFor(repo, identity);
        const all = foldLegacyKey(await readByKey(repoKey), lens, number);
        const k = draftKey(lens, number);
        const next = (all[k] ?? []).map((d) =>
          d.id === id ? { ...d, body } : d,
        );
        await writeRepo(repoKey, { ...all, [k]: next });
      });
    });
  });
}

export async function removeDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
  id: string,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const repoKey = await keyFor(repo, identity);
        const all = foldLegacyKey(await readByKey(repoKey), lens, number);
        const k = draftKey(lens, number);
        await writeRepo(repoKey, {
          ...all,
          [k]: (all[k] ?? []).filter((d) => d.id !== id),
        });
      });
    });
  });
}

export async function clearDrafts(
  repo: string,
  lens: RemoteLens,
  number: number,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const repoKey = await keyFor(repo, identity);
        // Fold first: a discard must take the pre-lens entry with it, or `listDrafts`
        // would read the legacy drafts straight back after the clear. Copied before the
        // delete — the fold passes the store's own object through when there's nothing
        // to fold, and that must not be mutated in place.
        const next = {
          ...foldLegacyKey(await readByKey(repoKey), lens, number),
        };
        delete next[draftKey(lens, number)];
        await writeRepo(repoKey, next);
      });
    });
  });
}

/** What a submitted review sent of one draft: enough to tell it from a later edit. */
export type SentReviewDraft = Pick<ReviewDraft, "id" | "body">;

/** Clears only the drafts a submitted review sent: a stored draft goes only when its
 *  id AND body both equal a sent one, so a draft added or edited while the review
 *  was posting stays pending. Compares against the store as reloaded under the lock,
 *  and makes no write of its own when no stored draft matched (the once-per-session
 *  checkout-path fold may still save). */
export async function clearSentDrafts(
  repo: string,
  lens: RemoteLens,
  number: number,
  sent: readonly SentReviewDraft[],
): Promise<void> {
  if (sent.length === 0) return;
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const repoKey = await keyFor(repo, identity);
        const all = foldLegacyKey(await readByKey(repoKey), lens, number);
        const k = draftKey(lens, number);
        const stored = all[k] ?? [];
        const remaining = stored.filter(
          (d) => !sent.some((s) => s.id === d.id && s.body === d.body),
        );
        // Nothing dropped: no write of its own (`keyFor`'s fold may still save).
        if (remaining.length === stored.length) return;
        if (remaining.length > 0) {
          await writeRepo(repoKey, { ...all, [k]: remaining });
          return;
        }
        // Copied before the delete: the fold may hand back the store's own object.
        const next = { ...all };
        delete next[k];
        await writeRepo(repoKey, next);
      });
    });
  });
}

// ── React-query wrappers ─────────────────────────────────────────────────────

const reviewDraftsKey = (repo: string, lens: RemoteLens, number: number) =>
  ["repo", repo, "pr", lens, number, "review-drafts"] as const;

/** Has a PR's drafts read again once a write of them settled: under every checkout path,
 *  since the lists are cached by path and stored by repository. Never awaits: the write
 *  stops being pending right after, and the lists must be owed a read by then. */
function rereadDrafts(
  queryClient: QueryClient,
  lens: RemoteLens,
  number: number,
): void {
  const everyCheckout = {
    predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
      hashKey(queryKey) ===
      hashKey(reviewDraftsKey(String(queryKey[1]), lens, number)),
  };
  // An invalidation joins a first read that still runs, which may have looked before
  // the write, so that one ends here.
  void queryClient.cancelQueries(everyCheckout);
  void queryClient.invalidateQueries(everyCheckout);
}

/** The persisted pending-review drafts for a PR/MR. */
export function useReviewDrafts(
  repo: string,
  lens: RemoteLens,
  number: number,
) {
  return useQuery({
    queryKey: reviewDraftsKey(repo, lens, number),
    queryFn: () => listDrafts(repo, lens, number),
    staleTime: Number.POSITIVE_INFINITY,
    // A local store read: react-query's default "online" mode would park it offline.
    networkMode: "always",
    ...rereadWhileUnread,
  });
}

/** Filter prefix for the local review-draft writes a view reads back from the cache. */
export const LOCAL_REVIEW_WRITES_FAMILY = "local-review-write";

const DRAFT_WRITES = ["add-draft", "update-draft", "remove-draft"] as const;

/** The key of a write of one draft. The PR rides its trailing elements, so
 *  {@link useWritingReviewDraft} finds the writes of its own PR alone. */
const draftWriteKey = (
  kind: (typeof DRAFT_WRITES)[number],
  repo: string,
  lens: RemoteLens,
  number: number,
) => [LOCAL_REVIEW_WRITES_FAMILY, kind, repo, lens, String(number)] as const;

export function useAddReviewDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: draftWriteKey("add-draft", repo, lens, number),
    mutationFn: (draft: ReviewDraft) => addDraft(repo, lens, number, draft),
    // Local draft write — never park it offline.
    networkMode: "always",
    onSettled: () => rereadDrafts(queryClient, lens, number),
  });
}

/** Whether a comment of this PR's pending review is being added, edited or deleted from
 *  this checkout: until that settles, the cached list can still be the one before it. */
export function useWritingReviewDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
): boolean {
  return usePendingRepoWrites(LOCAL_REVIEW_WRITES_FAMILY, repo, [
    lens,
    String(number),
  ]).some((w) => DRAFT_WRITES.some((kind) => kind === w.kind));
}

export function useUpdateReviewDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: draftWriteKey("update-draft", repo, lens, number),
    mutationFn: (args: { id: string; body: string }) =>
      updateDraft(repo, lens, number, args.id, args.body),
    // Local draft write — never park it offline.
    networkMode: "always",
    // Mutation-level so the failure still reports after the card unmounts: the
    // draft cards are keyed per draft id, so switching PR replaces them all and
    // mutate-scoped callbacks stop firing once the observer loses its listeners.
    onError: (e) => toastError(e),
    onSettled: () => rereadDrafts(queryClient, lens, number),
  });
}

export function useRemoveReviewDraft(
  repo: string,
  lens: RemoteLens,
  number: number,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: draftWriteKey("remove-draft", repo, lens, number),
    mutationFn: (id: string) => removeDraft(repo, lens, number, id),
    // Local draft write — never park it offline.
    networkMode: "always",
    // Mutation-level: see useUpdateReviewDraft.
    onError: (e) => toastError(e),
    onSettled: () => rereadDrafts(queryClient, lens, number),
  });
}

/** A draft clear's variables, shared by the mutation's generic and the readers' casts. */
export type ClearReviewDraftsVars = {
  number: number;
  sent?: readonly SentReviewDraft[];
};

/** Discards a PR/MR's pending drafts: every one when `sent` is absent (the user's
 *  discard-all), else only those a submitted review sent ({@link clearSentDrafts}).
 *  The PR rides the variables, so a view holds only its own PR's clear. `silent`
 *  suppresses the hook-level failure toast — for a caller that reports the failure
 *  in its own words (react-query fires this callback for `mutateAsync` too, so
 *  without the opt-out that caller double-toasts). */
export function useClearReviewDrafts(
  repo: string,
  lens: RemoteLens,
  opts?: { silent?: boolean },
) {
  const queryClient = useQueryClient();
  const silent = opts?.silent ?? false;
  return useMutation({
    mutationKey: [LOCAL_REVIEW_WRITES_FAMILY, "clear-drafts", repo],
    mutationFn: (args: ClearReviewDraftsVars) =>
      args.sent === undefined
        ? clearDrafts(repo, lens, args.number)
        : clearSentDrafts(repo, lens, args.number, args.sent),
    // Local draft write — never park it offline.
    networkMode: "always",
    // Mutation-level: see useUpdateReviewDraft. The pending-review bar unmounts on a
    // tab switch away from Files, which is exactly when a slow discard fails.
    onError: (e) => {
      if (!silent) toastError(e);
    },
    onSettled: (_d, _e, args) => rereadDrafts(queryClient, lens, args.number),
  });
}
