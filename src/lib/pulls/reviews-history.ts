import type { ReviewMode } from "@/lib/ai/types";
import { withAppStoreLock } from "@/lib/app-store-lock";
import {
  foldIdentityKey,
  mergeById,
  repoIdentity,
} from "@/lib/git/repo-identity";
import type { RemoteLens } from "@/lib/git/types";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { validEpochMs } from "@/lib/time";

/**
 * A finished AI review, persisted so the NEXT run of the same PR + mode can feed
 * it back as soft context. Free-form `text` is never parsed into structured data
 * — it stays the model's own markdown, which the next run must re-verify against
 * the current diff. Identity for "the previous review" is `(lens, kind, ref, mode)`;
 * `mode` is part of the key so a security re-run never inherits general findings.
 */
export interface PersistedReview {
  schemaVersion: 1;
  id: string;
  kind: "remote" | "local";
  /** Remote PR number (as a string) or local PR id. */
  ref: string;
  /** Which lens's PR this review covers — a fork's origin and upstream lenses
   *  surface DIFFERENT PRs under the same number. Optional and additive
   *  (`schemaVersion` stays 1): records written before the lens dimension read as
   *  "origin", which is what they were. Local PRs carry the same "origin". */
  lens?: RemoteLens;
  mode: ReviewMode;
  model: string;
  title: string;
  /** Raw finding markdown — the soft context fed into the next run. */
  text: string;
  /** The agentic run's streamed working narration ("Let me check…"), shown behind
   *  a collapsed "Thought process" disclosure. DISPLAY-ONLY metadata — never fed
   *  into the next run's soft context (that reads `text` alone). Absent for
   *  non-agentic / codex runs. Additive optional field; schemaVersion stays 1. */
  thoughts?: string;
  /** Warning sentences the run sent about steps it skipped or was refused, in
   *  arrival order, shown above the review text. Never fed into the next run; a
   *  panel-posted review never carries them, an automated review's comment discloses
   *  them on one line. Absent when the run sent none. Additive optional field;
   *  schemaVersion stays 1. Read it through {@link reviewNotices}. */
  notices?: string[];
  /** PR head at the time this review ran — the delta anchor for the next run. */
  headSha: string;
  startedAt: number;
  finishedAt: number;
  /** Present only on a PARTIAL record: a run that failed with output worth keeping.
   *  Its absence is what makes a record a completed review, so every reader that means
   *  "the previous review" goes through {@link listReviews} / {@link getLatestReview},
   *  which drop partials. Additive optional field; schemaVersion stays 1. */
  phase?: "error";
  /** Why a partial run stopped, as shown to the user. Partial records only. */
  error?: string;
  /** The partial run was killed at its timeout (rather than failing outright) — the
   *  distinction the kept output is labeled with. Partial records only. */
  timedOut?: boolean;
  /** Epoch ms the record's text was posted to the PR conversation — set by the
   *  automation writer when it persists a DELIVERED review, and by every successful
   *  manual Post (live panel and history row). Absent reads as unposted, legacy
   *  records included. Additive optional field; schemaVersion stays 1. Read it
   *  through {@link reviewPostedAt}, never raw. */
  postedAt?: number;
}

/** Whether a stored record is a kept PARTIAL run rather than a completed review.
 *  Store JSON is untrusted, so the flag is compared by exact value, never coerced. */
export function isPartialReview(r: Pick<PersistedReview, "phase">): boolean {
  return r.phase === "error";
}

/** A stored record's findings text, type-checked out of untrusted store JSON (a
 *  hand-edited `pr-reviews.json` reaches the UI verbatim): a non-string `text` reads
 *  as no text instead of throwing mid-render. Shared by every surface that renders a
 *  record's body. */
export const reviewText = (r: Pick<PersistedReview, "text">): string =>
  typeof r.text === "string" ? r.text : "";

/** A stored record's warning sentences, type-checked out of untrusted store JSON:
 *  only the non-empty string members of an array, and none for anything else. */
export const reviewNotices = (r: Pick<PersistedReview, "notices">): string[] =>
  Array.isArray(r.notices)
    ? r.notices.filter(
        (n): n is string => typeof n === "string" && n.trim() !== "",
      )
    : [];

/** A partial record's stop reason, type-checked out of untrusted store JSON: a
 *  non-boolean `timedOut` reads as "failed", a non-string `error` as no reason. */
export function partialReviewReason(
  r: Pick<PersistedReview, "timedOut" | "error">,
): { timedOut: boolean; error: string } {
  return {
    timedOut: r.timedOut === true,
    error: typeof r.error === "string" ? r.error : "",
  };
}

/** A record's posted stamp, type-checked out of untrusted store JSON: anything but a
 *  valid epoch number reads as unposted, so a hand-edited stamp never throws in
 *  `toISOString` or claims a post that can't be dated. */
export function reviewPostedAt(
  r: Pick<PersistedReview, "postedAt">,
): number | undefined {
  return typeof r.postedAt === "number" && validEpochMs(r.postedAt)
    ? r.postedAt
    : undefined;
}

/** Reviews kept per `(lens, kind, ref, mode)` — enough to show iteration, bounded
 *  so the store file never balloons. Pruned on every write. */
const MAX_PER_GROUP = 3;

/** Partial runs are grouped separately and capped at one: the latest kept output is
 *  all the panel offers, and a run of timeouts must never evict completed reviews. */
const MAX_PARTIAL_PER_GROUP = 1;

/** A record's lens, defaulting the absent field on pre-lens records to the lens
 *  they were written under. */
const lensOf = (r: Pick<PersistedReview, "lens">): RemoteLens =>
  r.lens ?? "origin";

const groupKey = (
  r: Pick<PersistedReview, "lens" | "kind" | "ref" | "mode" | "phase">,
) =>
  `${lensOf(r)}#${r.kind}#${r.ref}#${r.mode}#${isPartialReview(r) ? "partial" : "done"}`;

// Personal app-data, keyed by the repo's worktree-stable identity — never written
// into the repo itself (the text quotes user source + may contain AI false
// positives). Routed through storeName() so cold-start/test mode never pollutes
// real history.
const STORE_FILE = "pr-reviews.json";
const getStore = memoizedStoreLoader(STORE_FILE);

// Serialize every read-modify-write on this store through one in-process queue:
// two overlapping mutations would both reload the same disk snapshot before either
// saves, and the later would drop the earlier's change (e.g. an automation's review
// finishing while the user edits another's text). With the force-save in writeAll
// (autosave is off for this store), each reload sees fresh state. A second app
// instance is kept out of the reload→save window by the cross-instance store lock
// each mutation takes; the MCP server never writes this file.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

// Session receipts: posted stamps by record id, set when {@link markReviewPosted} is
// called and kept whatever its write's outcome. Every read overlays them, so a read
// holding a store copy from before the write persisted (any path's query, a sibling
// worktree's included) can't serve the record unposted and re-offer a plain Post.
const pendingStamps = new Map<string, number>();

/** `r` stamped `stamp`, unless its valid stored stamp is at least as late: a
 *  stamp covers a stale or failed write, but never rolls a newer post back. */
function withLaterStamp(r: PersistedReview, stamp: number): PersistedReview {
  const stored = reviewPostedAt(r);
  return stored !== undefined && stored >= stamp
    ? r
    : { ...r, postedAt: stamp };
}

function withPendingStamps(records: PersistedReview[]): PersistedReview[] {
  if (pendingStamps.size === 0) return records;
  return records.map((r) => {
    const receipt = pendingStamps.get(r.id);
    return receipt === undefined ? r : withLaterStamp(r, receipt);
  });
}

async function reloadRaw(): Promise<void> {
  await reloadToleratingEmptyStore(await getStore());
}

// Keyed by the repo's worktree-stable identity, so reads merge in any records still
// under a legacy checkout-path key (folded onto the identity by the next write via
// `keyFor`).
async function readMerged(repo: string): Promise<PersistedReview[]> {
  const store = await getStore();
  const id = await repoIdentity(repo);
  const primary = (await store.get<PersistedReview[]>(id)) ?? [];
  const legacy =
    id === repo ? [] : ((await store.get<PersistedReview[]>(repo)) ?? []);
  return mergeById(primary, legacy);
}

/** The identity store key for `repo` (`identity` resolved before the store lock),
 *  folding any legacy checkout-path-keyed records onto it once. Call under the lock
 *  after `reloadRaw` so the fold is ordered with the mutation and a delete can't
 *  leave a lingering legacy record that would reappear via `readMerged`'s
 *  read-merge. */
async function keyFor(repo: string, identity: string): Promise<string> {
  const store = await getStore();
  return foldIdentityKey<PersistedReview[]>(
    store,
    "pr-reviews",
    repo,
    identity,
    mergeById,
  );
}

async function readByKey(key: string): Promise<PersistedReview[]> {
  const store = await getStore();
  return (await store.get<PersistedReview[]>(key)) ?? [];
}

async function writeAll(
  key: string,
  records: PersistedReview[],
): Promise<void> {
  const store = await getStore();
  await store.set(key, records);
  // Autosave is off for this store, so only this save persists the change;
  // the next serialized reload reads it back, not a pre-write snapshot.
  await store.save();
}

/** Keeps only the newest few records per `(lens, kind, ref, mode)` — completed
 *  reviews and kept partial runs are separate groups with their own caps. */
function prune(records: PersistedReview[]): PersistedReview[] {
  const groups = new Map<string, PersistedReview[]>();
  for (const r of records) {
    const key = groupKey(r);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const kept: PersistedReview[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => b.finishedAt - a.finishedAt);
    // Every member of a group shares its partial-ness (it's part of the key), so the
    // first member decides the cap.
    const cap = isPartialReview(group[0])
      ? MAX_PARTIAL_PER_GROUP
      : MAX_PER_GROUP;
    kept.push(...group.slice(0, cap));
  }
  return kept;
}

/** Reads the merged records, optionally re-reading the store from disk first.
 *  `fresh` is what the automation gates need: the automation claim is an OS-atomic
 *  lock covering CONCURRENT runs only — after delivery THIS store's record is the
 *  authority, and the plugin-store's per-process cache is otherwise launch-time, so
 *  a second instance would gate on "never reviewed" and re-review. Runs inside the
 *  serialize queue so the reload is ordered with in-flight mutations. */
async function read(
  repo: string,
  opts?: { fresh?: boolean },
): Promise<PersistedReview[]> {
  if (!opts?.fresh) return withPendingStamps(await readMerged(repo));
  return serialize(async () => {
    await reloadRaw();
    return withPendingStamps(await readMerged(repo));
  });
}

/** The most recent review for a specific PR + mode, or undefined if none. `fresh`
 *  re-reads the store from disk first — see {@link read}. */
export async function getLatestReview(
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
  mode: ReviewMode,
  opts?: { fresh?: boolean },
): Promise<PersistedReview | undefined> {
  const all = await read(repo, opts);
  return all
    .filter(
      (r) =>
        lensOf(r) === lens &&
        r.kind === kind &&
        r.ref === ref &&
        r.mode === mode &&
        !isPartialReview(r),
    )
    .sort((a, b) => b.finishedAt - a.finishedAt)[0];
}

/** Query key for {@link listReviews}. Homed here beside the read it keys, for the
 *  same reason as {@link reviewPartialKey}: the review store and the automations
 *  runner both invalidate it after a write, and neither may pull
 *  `src/lib/pulls/queries.ts`'s react-query/forge-status graph in to do so. */
export const reviewHistoryKey = (
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
) => ["review-history", repo, lens, kind, ref] as const;

/** Query key for {@link getLatestPartialReview}. Lives here, beside the read it keys,
 *  so all three consumers share one builder: any writer that can remove a partial
 *  record (history clear, per-record delete) must invalidate it, and a hand-written
 *  copy that drifts leaves deleted output on screen. Homed here rather than in
 *  `src/lib/pulls/queries.ts` so the review store can use it without pulling that
 *  module's react-query/forge-status graph in. */
export const reviewPartialKey = (
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
) => ["review-partial", repo, lens, kind, ref] as const;

/** The most recent kept PARTIAL run for a PR (either mode), or null if none —
 *  the output a timed-out run left behind, which the panel can show after a restart.
 *  Deliberately its own read: a partial is not a review, so nothing that builds on
 *  "the previous review" (prior context, the automation coverage gates) may see it. */
export async function getLatestPartialReview(
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
): Promise<PersistedReview | null> {
  const all = await read(repo);
  return (
    all
      .filter(
        (r) =>
          lensOf(r) === lens &&
          r.kind === kind &&
          r.ref === ref &&
          isPartialReview(r),
      )
      .sort((a, b) => b.finishedAt - a.finishedAt)[0] ?? null
  );
}

/** Query key for {@link listPartialReviews}. Deliberately a CHILD of
 *  {@link reviewPartialKey}: react-query matches by prefix, so every writer that already
 *  invalidates that key refreshes this list too, and the set of keys a partial-removing
 *  writer must remember stays at two. */
export const reviewPartialsKey = (
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
) => [...reviewPartialKey(repo, lens, kind, ref), "list"] as const;

/** Every kept PARTIAL run for a PR, newest first — at most one per mode, so at most two.
 *  A separate read rather than a widening of {@link listReviews} because that read's other
 *  consumers are the automation coverage gates (the runner's pr-open/pr-sync gate and
 *  `prOpenEligible`): a partial visible there would mark a head as already reviewed and
 *  silently stop the automated re-review the timeout made necessary. */
export async function listPartialReviews(
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
): Promise<PersistedReview[]> {
  const all = await read(repo);
  return all
    .filter(
      (r) =>
        lensOf(r) === lens &&
        r.kind === kind &&
        r.ref === ref &&
        isPartialReview(r),
    )
    .sort((a, b) => b.finishedAt - a.finishedAt);
}

/** Every COMPLETED review for a PR (both modes), newest first. Three consumers, so
 *  what this returns is not a UI-only concern: the "Previous reviews" disclosure, the
 *  runner's pr-open/pr-sync gate, and `prOpenEligible` — the two gates read the whole
 *  retained set to decide whether a head was already covered. Kept partial runs are
 *  excluded for that reason above all — a timed-out run must not mark a head as reviewed
 *  ({@link getLatestPartialReview} is the one reader that wants them). `fresh`
 *  re-reads the store from disk first — see {@link read}. */
export async function listReviews(
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
  opts?: { fresh?: boolean },
): Promise<PersistedReview[]> {
  const all = await read(repo, opts);
  return all
    .filter(
      (r) =>
        lensOf(r) === lens &&
        r.kind === kind &&
        r.ref === ref &&
        !isPartialReview(r),
    )
    .sort((a, b) => b.finishedAt - a.finishedAt);
}

/** Upserts a finished review — or a kept partial run — by id, then prunes its group
 *  to the newest few. */
export async function saveReview(
  repo: string,
  record: PersistedReview,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        const without = all.filter((r) => r.id !== record.id);
        await writeAll(key, prune([record, ...without]));
      });
    });
  });
}

/** Replaces a stored review's text — backs "trim before re-running" so a user
 *  can delete a false finding and have the edit persist across rounds. */
export async function updateReviewText(
  repo: string,
  id: string,
  text: string,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.map((r) => (r.id === id ? { ...r, text } : r)),
        );
      });
    });
  });
}

/** Stamps a stored record as posted to the PR conversation. Rides the same queue as
 *  {@link saveReview}, so a stamp enqueued after a save targets the saved record; an
 *  id the prune or a delete already removed is a no-op. Never reorders: rows sort by
 *  `finishedAt`, which this leaves alone. Callers invalidate. Reads return the
 *  record as posted from this call on, for the rest of the session, whatever the
 *  write's outcome (see `pendingStamps`). A later stored stamp is kept. */
export async function markReviewPosted(
  repo: string,
  id: string,
  postedAt: number,
): Promise<void> {
  pendingStamps.set(id, postedAt);
  await serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.map((r) => (r.id === id ? withLaterStamp(r, postedAt) : r)),
        );
      });
    });
  });
}

export async function deleteReview(repo: string, id: string): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.filter((r) => r.id !== id),
        );
      });
    });
  });
}

/** Clears every persisted record for ONE PR (both modes) — completed reviews AND
 *  kept partial runs, since the filter deliberately carries no phase test: "clear this
 *  PR's history" means every stored copy of its output. Scoped so clearing from a PR's
 *  panel never touches the other PRs' history in the same repo, nor the other lens's
 *  same-numbered PR. */
export async function clearReviewsFor(
  repo: string,
  lens: RemoteLens,
  kind: "remote" | "local",
  ref: string,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.filter(
            (r) => !(lensOf(r) === lens && r.kind === kind && r.ref === ref),
          ),
        );
      });
    });
  });
}
