import type { Store } from "@tauri-apps/plugin-store";
import { invoke } from "@/lib/tauri/invoke";
import { ttlMemo } from "./identity-memo";
import { normPath } from "./path";

// A repository's *worktree-stable identity key*: the absolute path of its common
// git directory (`git rev-parse --git-common-dir`), which is identical for the
// main checkout and every linked worktree of the same repo. The per-repo app-data
// stores (local PRs/issues, review history + drafts, branch rules, automations)
// key their records on this so a PR created inside a worktree is visible from the
// main checkout and vice-versa — instead of being split by checkout path (the
// worktree-unaware bug). The Rust `git_repo_identity` command is the single shared
// resolver; the MCP server calls the same Rust fn directly, so the GUI and MCP can
// never disagree on the key.

/** How long an answer stays authoritative before the next resolve re-asks git. A
 *  checkout path can be deleted and re-cloned as a DIFFERENT repository inside one
 *  session, and nothing in this module can observe that — an immortal memo then
 *  mis-keys every per-repo store for the rest of the session, silently. Five
 *  minutes bounds that mis-attribution to one window while staying clear of the
 *  app's polling cadences (the 60s PR-sync tick, every query refetch): those keep
 *  hitting the memo instead of minting a git spawn apiece. */
export const IDENTITY_TTL_MS = 300_000;

const resolveIdentity = (repoPath: string) =>
  invoke<string>("git_repo_identity", { repoPath });

/** The memo itself is mechanics ({@link ttlMemo}, unit-tested there); this module
 *  owns the policy. Ages come off the monotonic clock, never `Date.now()`: an NTP
 *  correction or a user clock change would otherwise make a fresh entry look
 *  arbitrarily old, or strand a stale one as fresh. The memo reads only
 *  differences. It holds whatever the resolver answered, the Rust-side raw-path
 *  fallback for a live-but-unresolvable repo included — callers keep treating
 *  `identity === repoPath` as "no identity". */
const memo = ttlMemo({
  resolve: resolveIdentity,
  ttlMs: IDENTITY_TTL_MS,
  now: () => performance.now(),
});

/** Resolve `repoPath` to its identity key (memoized per path for
 *  {@link IDENTITY_TTL_MS}), REJECTING when the IPC call fails. The Rust command
 *  owns the unresolvable-repo case itself and answers the raw path, so a rejection
 *  here is transport failure alone. Rejection is the WRITER's contract and is never
 *  softened with a remembered answer: a store write during an outage must refuse
 *  rather than address itself by an identity nothing just confirmed — the path may
 *  have changed hands since. Readers that would rather show continuity than an
 *  error take {@link settledIdentityWithin} explicitly. */
export function repoIdentityStrict(repoPath: string): Promise<string> {
  return memo.get(repoPath);
}

/** For a check that must not trust an answer the memo may have issued before the
 *  path changed hands. Never reads or writes the memo, so every other surface keeps
 *  its TTL window. Rejects as the resolver does. */
export function repoIdentityUnmemoized(repoPath: string): Promise<string> {
  return resolveIdentity(repoPath);
}

/** The identity this session learned for `repoPath`, at any age, or undefined when
 *  it never resolved one. READ-ONLY on the memo: never resolves, never populates.
 *  For callers that must not RESOLVE — a dead path answers the raw-path fallback and
 *  would pin it — but may honor an identity learned while the path was still alive.
 *  Deliberately unaged, since its consumers need that, for example: the notification
 *  ladder asks about checkouts that are GONE, which never re-stamp and whose
 *  identity-keyed mute has to outlive the folder; and {@link repoIdentity}'s fallback
 *  must never expire into a raw path that would redirect a write. remotes.ts's
 *  fire-time reads peek too, so an aged-out entry would turn a learned identity back
 *  into unknown: the publish refusal (`activePublishOf`) would fall back to matching
 *  by path, and the sibling remotes re-read counts an unknown or raw-path identity on
 *  either side as a sibling. */
export function peekRepoIdentity(repoPath: string): string | undefined {
  return memo.peek(repoPath);
}

/** Picks the queries of a `[family, repo]` key whose list shows the records stored under
 *  `key`: it reads those of its repository's identity and those of its own path. */
export function readsUnder(key: string) {
  return ({ queryKey }: { queryKey: readonly unknown[] }): boolean => {
    const repo = queryKey[1];
    if (typeof repo !== "string") return false;
    return repo === key || peekRepoIdentity(repo) === key;
  };
}

/** {@link peekRepoIdentity} bounded by age — the seam for a query READER that would
 *  rather show the last identity than an error while a re-validation is failing.
 *  Reader-only by design: a bound is affordable where running out of it renders an
 *  error body, and unaffordable where it would silently redirect a write (see
 *  {@link repoIdentity}). `maxAgeMs` is the caller's policy — pick one comfortably
 *  above the resolver's own timeout: ages run from the ISSUE stamp, so the window
 *  can expire up to one resolver-timeout early. */
export function settledIdentityWithin(
  repoPath: string,
  maxAgeMs: number,
): string | undefined {
  return memo.within(repoPath, maxAgeMs);
}

/** Whether an answer settled for `path` within {@link IDENTITY_TTL_MS} differs
 *  from `identity` under normPath, the raw-path no-identity fallback included. The
 *  recents click's veto and the row hint's read this one predicate so they can't
 *  drift on it; the click still checks more than the hint can see. */
export function identityContradictsWithin(
  path: string,
  identity: string,
): boolean {
  const known = settledIdentityWithin(path, IDENTITY_TTL_MS);
  return known !== undefined && normPath(known) !== normPath(identity);
}

/** {@link repoIdentityStrict} for callers with nowhere to put a failure: never
 *  rejects, standing in the LAST KNOWN identity when the IPC call fails, and in the
 *  raw path only for a path this session never resolved — the same key the Rust
 *  fallback produces. For one-shot store/fold callers; observers that can retry use
 *  the strict form. */
export async function repoIdentity(repoPath: string): Promise<string> {
  try {
    return await repoIdentityStrict(repoPath);
  } catch {
    // Unaged, unlike the query reader's bounded grace, because the two non-refusing
    // surfaces lose differently. Here a fallback REDIRECTS a write: no other
    // checkout reads a raw-path record, nor do some healed reads (branch rules, the
    // Jira link) once an identity-keyed one exists. The local pull requests and issues,
    // the deleted branches and the commit options move it on their next write; in the
    // other stores foldIdentityKey's once-per-session guard can leave it there, or
    // nothing moves it, and nothing on screen says so. A reader running out of grace
    // only renders an error body, which is visible and self-corrects. So a path
    // resolved once never answers the raw path again, unless a later answer of the
    // command's was that path itself, as for a folder that is gone; the TTL still heals a
    // reused path within its window whenever git is answering at all.
    return peekRepoIdentity(repoPath) ?? repoPath;
  }
}

/** Merge two id-bearing lists, dropping duplicates by `id`; `keep`'s items come
 *  first and win on a shared id, and first occurrence wins within `extra` too.
 *  `keep` itself passes through verbatim (never deduped). Used to fold a legacy
 *  path-keyed record list into the identity key's list during migration. */
export function mergeById<T extends { id: string }>(
  keep: T[] | undefined,
  extra: T[],
): T[] {
  const base = keep ?? [];
  const seen = new Set(base.map((x) => x.id));
  const rest: T[] = [];
  for (const x of extra) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    rest.push(x);
  }
  return [...base, ...rest];
}

// In-flight/settled fold per (store, path), so the legacy migration runs at most
// once per session and concurrent callers await the SAME fold (a single save)
// rather than each redoing it. A rejected fold is dropped from the map so a later
// call retries. Keyed `tag::repoPath` (a printable separator — never an invisible
// sentinel, which git treats as a binary file). Deliberately NOT expired alongside
// the identity memo: a guard that outlives a path changing hands only skips records
// that came back under the raw path, and a store whose writes must find those calls
// moveToIdentityKey instead.
const folds = new Map<string, Promise<string>>();

/** Moves the records stored under the raw checkout path into `id`, as
 *  {@link foldIdentityKey} does but on every call: an old key can come back after a move,
 *  from a rollback or another window's write. For the local pull requests and issues, whose
 *  lists merge that key on every read: a record that is back under it shows, so it must stay
 *  changeable. The caller holds the store's queue and lock. */
export async function moveToIdentityKey<T>(
  store: Store,
  repoPath: string,
  id: string,
  merge: (identityVal: T | undefined, legacyVal: T) => T,
): Promise<string> {
  // Fallback fired (git unresolved): the raw path IS the key, so there's no
  // distinct legacy entry to fold.
  if (id === repoPath) return id;
  const legacy = await store.get<T>(repoPath);
  if (legacy != null) {
    const current = await store.get<T>(id);
    await store.set(id, merge(current, legacy));
    await store.delete(repoPath);
    await store.save();
  }
  return id;
}

/** Once per session, fold any record still stored under the raw checkout path
 *  (pre-identity-keying) into `id` — the identity the caller already resolved with
 *  {@link repoIdentity}, outside any store lock, since a fold under a cross-instance
 *  lock must never wait on a git spawn — then delete the legacy key. Returns the key
 *  to read/write under. `merge(identityVal, legacyVal)` combines the two — for list
 *  stores use {@link mergeById}; for single-value stores prefer the identity value
 *  (`(id, legacy) => id ?? legacy`). `tag` namespaces the once-guard per store.
 *  Idempotent: a no-op passthrough once folded (or when the identity couldn't be
 *  resolved and equals the raw path). Callers that serialize their own writes
 *  should invoke this inside that queue so the fold is ordered with their ops. */
export async function foldIdentityKey<T>(
  store: Store,
  tag: string,
  repoPath: string,
  id: string,
  merge: (identityVal: T | undefined, legacyVal: T) => T,
): Promise<string> {
  if (id === repoPath) return id;
  const guard = `${tag}::${repoPath}`;
  // Register the fold synchronously (before the first await) so two concurrent
  // callers share one fold + one save. On failure, drop it so a later call retries.
  let fold = folds.get(guard);
  if (!fold) {
    fold = moveToIdentityKey(store, repoPath, id, merge).catch((e) => {
      folds.delete(guard);
      throw e;
    });
    folds.set(guard, fold);
  }
  await fold;
  return id;
}
