import { load } from "@tauri-apps/plugin-store";
import { withAppStoreLock } from "@/lib/app-store-lock";
import { validateRepo } from "@/lib/git/api";
import { peekRepoIdentity, repoIdentity } from "@/lib/git/repo-identity";
import { queueLocalIssueMove } from "@/lib/issues/local";
import {
  isDamagedStore,
  isSavedWhole,
  nothingToPreserve,
  savedWhole,
  storeLoadOptions,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { queueLocalPrMove } from "@/lib/pulls/local";
import { norm } from "@/lib/repo-key";
import {
  getRepoTabs,
  rehomeRepoTabs,
  repoTabsRead,
} from "@/lib/repo-tabs/store";
import { rehomeTaskScopes } from "@/lib/scripts/store";
import { invoke, isAppError } from "@/lib/tauri/invoke";
import { COLD_START, storeName } from "@/lib/test-mode";

// Best-effort re-homing of every per-repo app-data store when a recents row is
// *relocated* (features/repository/useOpenRepoByPath.ts): that rewrite moves only
// the settings.json entry, so every other store still keys its data under the OLD
// location and would orphan it.
//
// TS-side, not Rust: each store is one shared `@tauri-apps/plugin-store` instance
// app-wide, so loading it here with the same `storeName()` + options mutates the
// instance the feature modules cache — a Rust rewrite behind the plugin's back
// would be overwritten by that instance's next save. `reload()` first because
// local-prs.json and local-issues.json are also written by the Rust MCP server.
//
// review-notes.json is the exception: outside cold-start the GUI holds no plugin
// copy of it, so Rust re-homes it (`review_notes_relocate`) under its writers'
// locks, onto a fresh real identity it resolves, else the memoized one passed
// along; only cold-start's aliased file is walked here, since Rust always
// addresses the real one.
//
// The old key can't be recomputed (`--git-common-dir` needs the vanished folder),
// so we match both on-disk forms of the old path — `<oldPath>/.git` (identity) and
// `<oldPath>` verbatim (legacy raw / identity fallback) — collecting ALL matches,
// case-insensitively (Windows paths differ in case in the wild); a false merge
// would need two distinct repos on a case-sensitive filesystem at paths differing
// only by case, one at the exact old location of an explicitly relocated row.
//
// Merge classes — how an old value combines with any value already under the
// new key:
//   - `id-merge`  — arrays of `{ id }`: keep new-key records, append old records
//                   whose id isn't already present.
//   - `inner-key` — `Record`-valued maps: spread old then new, so the new key's
//                   inner entries win per inner key.
//   - `keep-new`  — single values: keep the new-key value if present, else the old.
//
// plans.json / research.json are handled separately: their items carry a RAW
// checkout `repoPath`, rewritten in place. Only builds before v0.19 write them, and the
// Rust import of old sessions reads them. scripts.json likewise: its tasks are one
// flat list carrying a per-repo `scope` plus per-repo run confirmations, re-homed
// by `rehomeTaskScopes`. repo-tabs.json too: each tab holds its folder's path
// beside the identity, re-homed by `rehomeRepoTabs` on the tab store's own queue.
//
// Deliberately excluded: settings.json (already moved — its MCP per-repo keys too, re-homed
// by `relocateRecentRepo` in settings/api.ts), sessions/*.jsonl (Rust-owned
// append-only; a moved repo's session worktrees are broken at the git level anyway),
// notifications.json (transient), analytics / agent-numbers / jira-field-maps
// (not per-repo).
//
// Accepted residuals: of the stores walked here, only local-prs.json and
// local-issues.json move in their own module's queue, which holds every open, list, re-read
// and write of this window. The others hold just the store lock, which a re-read of this
// window can go without: one that lands between the reload and the save puts the file's
// values back in memory, and the file can keep its old key, so values that only that key
// holds stay where the new location doesn't look. One between the delete and the read behind
// it can leave what moved under both keys, so what is deleted later at the new location comes
// back if the repository is moved back. (An open that is still going re-reads only a memory
// that it has just found without values.)
// A write of this window that got no lock can do more. One that read the new key before the
// move and saves its own value under it after the move replaces what was moved. One that
// re-reads between the first set and the delete, and saves between the delete and the second
// set, leaves the file with neither key if our own save is then refused. That set comes only
// when something that moved is gone by then: it overwrites whatever lands under the new key
// between the read ahead of it and itself, and brings back a moved record that a write has
// just deleted.
// A store that throws twice, or once over a missing, empty or damaged file, keeps its
// values under the old key, and so does every store that hasn't moved yet when the app
// quits in the middle. The two with a queue get a few more tries after a second refusal,
// while the app runs (`tryLater`), and a file that such a try finds missing, empty or damaged
// doesn't end them. A quit or a reload of the page does, and so does what `openMoves` names. A
// repository that is made at the old place only after a try's look at it, and gets records before
// that try's move, still loses them to the new place, and a last try whose place changes while it
// waits isn't made up for. The two rounds look at nothing: when another relocate of the same
// repository begins between them, the second can still bring records to the place that was left
// by then. Nothing else retries: the recents row names the new place by then, so the relocate
// isn't offered again, and the stores' own later folds and moves only re-home the CURRENT
// checkout's raw-path key, never the departed `<oldPath>/.git` key.

/** Load through `storeLoadOptions`: the plugin keeps one instance per file and the
 *  first opener fixes its options, so this load must not arm autosave on a
 *  force-saving store. Through `savedWhole`, since every save of a store has to go one way.
 *  A store with a queue comes from its module instead: each `load` is one more that can reach
 *  the plugin after the quit guard has closed the store. */
async function loadStore(file: string) {
  return savedWhole(file, await load(storeName(file), storeLoadOptions(file)));
}

type OpenedStore = Awaited<ReturnType<typeof loadStore>>;

/** How a store's per-repo values combine when both the old and new keys hold data. */
type MergeClass = "id-merge" | "inner-key" | "keep-new";

/** An identity-keyed store: a top-level `Record<repoKey, V>` we re-home by key. */
interface IdentityStore {
  file: string;
  merge: MergeClass;
  /** Runs the migration in the queue of the module that owns the store, on the store that has
   *  open, and has that module's lists under `newKey` read again. It must not wait for that queue
   *  again from inside. Absent: it runs beside it. */
  queue?: (
    newKey: string,
    move: (store: OpenedStore) => Promise<void>,
  ) => Promise<void>;
  /** For nested layouts (automations.json), the top-level key holding the config
   *  object, plus how to read/write the per-repo `Record<repoKey, V>` within it. */
  nested?: {
    configKey: string;
    getMap: (
      config: Record<string, unknown>,
    ) => Record<string, unknown> | undefined;
  };
}

const IDENTITY_STORES: IdentityStore[] = [
  { file: "local-prs.json", merge: "id-merge", queue: queueLocalPrMove },
  { file: "local-issues.json", merge: "id-merge", queue: queueLocalIssueMove },
  { file: "pr-reviews.json", merge: "id-merge" },
  { file: "automation-results.json", merge: "id-merge" },
  // The reserved "global-markers" key is not a repo key, and the walk below only
  // touches keys matching the old checkout path — so it is naturally untouched.
  { file: "automation-history.json", merge: "id-merge" },
  // Its reader sorts and caps, so a merge that leaves the array unsorted or
  // over the cap needs nothing here.
  { file: "deleted-branches.json", merge: "id-merge" },
  { file: "pr-review-drafts.json", merge: "inner-key" },
  { file: "automation-dismissals.json", merge: "inner-key" },
  { file: "own-comments-digest.json", merge: "inner-key" },
  { file: "jira-links.json", merge: "keep-new" },
  { file: "repo-lens.json", merge: "keep-new" },
  { file: "conversation-filters.json", merge: "keep-new" },
  { file: "commit-options.json", merge: "keep-new" },
  { file: "last-checkout.json", merge: "keep-new" },
  { file: "branch-rules.json", merge: "keep-new" },
  {
    // The whole repo map lives under one store key, so the nested walk addresses
    // it with an identity getMap: `config` IS the map. No shape check here — the
    // walker narrows `config` before the call and re-checks the result after.
    file: "notification-overrides.json",
    merge: "keep-new",
    nested: { configKey: "overrides", getMap: (config) => config },
  },
  {
    file: "automations.json",
    merge: "keep-new",
    nested: {
      configKey: "config",
      getMap: (config) => {
        const repos = (config as { repos?: unknown }).repos;
        return repos && typeof repos === "object" && !Array.isArray(repos)
          ? (repos as Record<string, unknown>)
          : undefined;
      },
    },
  },
];

/** plans.json / research.json: `Record<topKey, Item[]>` whose items carry a raw
 *  checkout `repoPath` field (not an identity key). */
const RAW_PATH_STORES: { file: string; key: string }[] = [
  { file: "plans.json", key: "plans" },
  { file: "research.json", key: "research" },
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** Merge two id-bearing arrays: `keep` first, then old records whose id isn't
 *  already present. First occurrence of an id wins — within `old` as well as
 *  across the two arrays — and `undefined` is an id like any other, so an idless
 *  record suppresses every later idless old one. `keep` itself passes through
 *  verbatim (never deduped); non-object old entries are dropped (they can't be
 *  deduplicated). */
function mergeIds(keep: unknown[], old: unknown[]): unknown[] {
  const seen = new Set(
    keep.filter((r): r is { id: unknown } => isRecord(r)).map((r) => r.id),
  );
  const extra: unknown[] = [];
  for (const r of old) {
    if (!isRecord(r) || seen.has(r.id)) continue;
    seen.add(r.id);
    extra.push(r);
  }
  return [...keep, ...extra];
}

/** Collect the old-key candidates present in `keys` that match `oldPath` (either
 *  the `<oldPath>/.git` identity form or the raw `<oldPath>` form), ordered so the
 *  `/.git` form comes first (it wins on inner-value collisions). Never returns
 *  `newKey` itself. Mirrored with `combine`'s inner-key arm by `relocate_at` in
 *  src-tauri/src/review_notes.rs: a change here moves there in the same change. */
function matchingOldKeys(
  keys: string[],
  oldPath: string,
  newKey: string,
): string[] {
  const dotGit = `${norm(oldPath)}/.git`;
  const raw = norm(oldPath);
  const newNorm = norm(newKey);
  const gitForm: string[] = [];
  const rawForm: string[] = [];
  for (const k of keys) {
    const nk = norm(k);
    if (nk === newNorm) continue;
    if (nk === dotGit) gitForm.push(k);
    else if (nk === raw) rawForm.push(k);
  }
  return [...gitForm, ...rawForm];
}

/** Fold the values under all matched old keys into one, per the merge class (the
 *  first-listed old key, the `/.git` form, wins on collision), then combine that
 *  onto whatever's under `newKey`. Returns the value to store under `newKey`, or
 *  `undefined` when the combined result should NOT create an entry (empty map). */
function combine(
  merge: MergeClass,
  newVal: unknown,
  oldVals: unknown[],
): unknown {
  if (merge === "id-merge") {
    const keep = Array.isArray(newVal) ? newVal : [];
    // oldVals[0] (the `/.git` form) is the accumulator base, so it wins on a shared id.
    let mergedOld: unknown[] = [];
    for (const v of oldVals) {
      if (Array.isArray(v)) mergedOld = mergeIds(mergedOld, v);
    }
    return mergeIds(keep, mergedOld);
  }
  if (merge === "inner-key") {
    // Mirrored by Rust's `relocate_at` (review_notes.rs); change both together.
    const mergedOld: Record<string, unknown> = {};
    // Iterate in reverse so earlier-listed old keys overwrite later ones.
    for (let i = oldVals.length - 1; i >= 0; i--) {
      const v = oldVals[i];
      if (isRecord(v)) Object.assign(mergedOld, v);
    }
    const newInner = isRecord(newVal) ? newVal : {};
    const result = { ...mergedOld, ...newInner };
    // Empty map → don't create an entry (review-notes treats empty as delete).
    return Object.keys(result).length > 0 ? result : undefined;
  }
  // keep-new: the new key's value wins when present; else the first old value.
  // `undefined` IS the missing-key sentinel: plugin-store's `get` maps absent
  // keys to undefined (dist-js: `return exists ? value : undefined`), never null.
  return newVal !== undefined ? newVal : oldVals[0];
}

/** What of `combined` came from the old values: an old entry that lost to one of `newVal` never
 *  moved. Rests on `combine` keeping `newVal`'s records first, and its entries as they are. */
function movedPart(
  merge: MergeClass,
  newVal: unknown,
  combined: unknown,
): unknown {
  if (merge === "id-merge")
    return Array.isArray(combined) && Array.isArray(newVal)
      ? combined.slice(newVal.length)
      : combined;
  if (merge === "inner-key")
    return isRecord(combined) && isRecord(newVal)
      ? Object.fromEntries(
          Object.entries(combined).filter(([k]) => !Object.hasOwn(newVal, k)),
        )
      : combined;
  return newVal === undefined ? combined : undefined;
}

/** Whether `combine` has put something of the old values into `now`. It never takes anything out
 *  of a value of the class's shape, so more entries say so. */
function broughtBack(now: unknown, combined: unknown): boolean {
  if (now === undefined) return combined !== undefined;
  const count = (value: unknown) => Object.keys(value ?? {}).length;
  return count(combined) > count(now);
}

/** Longer than the pause a store's opener makes before its last read of a held file. */
const SECOND_TRY_MS = 300;

/** The pause ahead of each later try of a store with a queue: another program can hold its file
 *  for longer than opening the repository may wait. */
const LATER_TRIES_MS = [2_000, 10_000, 60_000];

/** Moves one store's records to a new key. A store with a queue asks `isDue` once it has read
 *  what there is to move, right ahead of its first change, and changes nothing on a no. */
type MoveTo = (newKey: string, isDue?: () => boolean) => Promise<void>;

interface Migration {
  migrate: () => Promise<void>;
  /** The same for a later try, once the repository is open. Only a store with a queue has it:
   *  the others move beside their modules' own writes. */
  later?: MoveTo;
}

/** Whether a migration that failed in one of the two rounds gets another try. A file that is
 *  missing, empty or damaged can be another instance in mid-save, but opening the repository
 *  doesn't wait on the chance. */
const canWorkYet = (error: unknown) =>
  nothingToPreserve(error) === null && !isDamagedStore(error);

/** Runs one store's migration. One that fails goes to `failed` for a second round, if another
 *  try can work. */
async function attempt(
  migrate: Migration["migrate"],
  failed: Migration[],
  later?: Migration["later"],
): Promise<void> {
  try {
    await migrate();
  } catch (e) {
    if (canWorkYet(e)) failed.push({ migrate, later });
  }
}

interface OpenMove {
  from: string;
  to: string;
}

/** The relocates that aren't over, each in here from its start to its last later try. Such a try
 *  acts only while its move is in here and leads where the try was going: it asks before every
 *  question to git and again right ahead of its first change to the store. A repository at the old
 *  place, and another relocate from there or to there, end a move for all its stores: what is
 *  under the old key can be another repository's by then. */
const openMoves = new Set<OpenMove>();

/** Has the open moves follow a relocate, or end. One from the same old place takes along
 *  everything that is under its key. */
function followRelocate(oldPath: string, newPath: string): void {
  for (const move of openMoves) {
    const isFrom = (path: string) => norm(move.from) === norm(path);
    if (isFrom(oldPath) || isFrom(newPath)) openMoves.delete(move);
    else if (norm(move.to) === norm(oldPath)) move.to = newPath;
  }
}

/** Whether there is a repository at `path`, or around it. Rejects when nobody can tell. */
async function isRepoAt(path: string): Promise<boolean> {
  try {
    await validateRepo(path);
    return true;
  } catch (e) {
    if (isAppError(e) && e.kind === "notARepo") return false;
    throw e;
  }
}

/** Tries again until it works, `move` has ended, or the last pause is over. A try that gets no
 *  answer from git about the old place moves nothing. A damaged file is no reason to stop: the
 *  next refresh repairs it, and that puts the old key back into it. It never fails, and logs
 *  nothing: the second round has. */
async function tryLater(move: OpenMove, moveTo: MoveTo): Promise<void> {
  for (const pause of LATER_TRIES_MS) {
    await new Promise((resolve) => setTimeout(resolve, pause));
    if (!openMoves.has(move)) return;
    try {
      if (await isRepoAt(move.from)) openMoves.delete(move);
      let to: string;
      let key: string;
      do {
        if (!openMoves.has(move)) return;
        to = move.to;
        key = await repoIdentity(to);
      } while (to !== move.to);
      await moveTo(key, () => openMoves.has(move) && move.to === to);
      // Otherwise its place changed meanwhile, and the next try goes to the new one.
      if (move.to === to) return;
    } catch {
      // On to the next pause.
    }
  }
}

/** Keeps `move` open until the last of its stores is done. */
async function tryAllLater(move: OpenMove, stores: MoveTo[]): Promise<void> {
  await Promise.all(stores.map((moveTo) => tryLater(move, moveTo)));
  openMoves.delete(move);
}

/** The second round, after one pause for all: opening the repository waits for it. A held file
 *  of the two queued stores that their module hasn't opened adds the pause of a new open, in
 *  either round. The plugin shares one store per file, so an opener that can't read it closes
 *  ours too; this try opens it afresh. Each try reads the disk first, so a half-done one is no
 *  matter. Answers the stores that get later tries. */
async function attemptAgain(failed: Migration[]): Promise<MoveTo[]> {
  const stores: MoveTo[] = [];
  if (failed.length === 0) return stores;
  await new Promise((resolve) => setTimeout(resolve, SECOND_TRY_MS));
  for (const { migrate, later } of failed) {
    try {
      await migrate();
    } catch (error) {
      // Best-effort: its records stay under the old key, and the rest still migrate.
      console.warn(
        "[repo-data-migration] couldn't move a store's records",
        error,
      );
      if (later && canWorkYet(error)) stores.push(later);
    }
  }
  return stores;
}

/** Migrate one identity-keyed store (optionally nested inside a config object). */
async function migrateIdentityStore(
  desc: IdentityStore,
  oldPath: string,
  newKey: string,
  isDue?: () => boolean,
): Promise<void> {
  if (!desc.queue) {
    const store = await loadStore(desc.file);
    return withAppStoreLock(desc.file, () =>
      migrateIdentityStoreLocked(store, desc, oldPath, newKey),
    );
  }
  return desc.queue(newKey, (store) =>
    withAppStoreLock(desc.file, () =>
      migrateIdentityStoreLocked(store, desc, oldPath, newKey, isDue),
    ),
  );
}

async function migrateIdentityStoreLocked(
  store: OpenedStore,
  desc: IdentityStore,
  oldPath: string,
  newKey: string,
  isDue = () => true,
): Promise<void> {
  // A plain reload keeps the keys the file lacks, so a whole key that another window moved or
  // folded away would come back from memory, its approvals included.
  await store.reload({ ignoreDefaults: isSavedWhole(desc.file) });
  return writeWithRollback(store, async () => {
    if (desc.nested) {
      const { configKey, getMap } = desc.nested;
      const config = await store.get<unknown>(configKey);
      if (!isRecord(config)) return;
      const map = getMap(config);
      if (!isRecord(map)) return;
      const oldKeys = matchingOldKeys(Object.keys(map), oldPath, newKey);
      if (oldKeys.length === 0) return;
      const oldVals = oldKeys.map((k) => map[k]);
      const combined = combine(desc.merge, map[newKey], oldVals);
      if (combined !== undefined) map[newKey] = combined;
      for (const k of oldKeys) delete map[k];
      await store.set(configKey, config);
      await store.save();
      return;
    }

    const oldKeys = matchingOldKeys(await store.keys(), oldPath, newKey);
    if (oldKeys.length === 0) return;
    const oldVals = await Promise.all(
      oldKeys.map((k) => store.get<unknown>(k)),
    );
    const newVal = await store.get<unknown>(newKey);
    const combined = combine(desc.merge, newVal, oldVals);
    // Nothing may be awaited between this and the first change.
    if (!isDue()) return;
    // The first set keeps memory from ever being empty: a module whose open looks at it just then
    // would read the old file back over the move (`readAtOpen` in plugin-store.ts). The second
    // is for a re-read that undid it, without the lock: it brings back what moved. With all of that
    // there, another write's value can be newer than ours, so there is no second set.
    if (combined !== undefined) await store.set(newKey, combined);
    for (const k of oldKeys) await store.delete(k);
    const moved = movedPart(desc.merge, newVal, combined);
    const now = await store.get<unknown>(newKey);
    const restored = combine(desc.merge, now, [moved]);
    if (broughtBack(now, restored)) await store.set(newKey, restored);
    await store.save();
  });
}

/** Migrate one raw-path store: rewrite each item's `repoPath` from old to new. */
async function migrateRawPathStore(
  file: string,
  key: string,
  oldPath: string,
  newPath: string,
): Promise<void> {
  const store = await loadStore(file);
  await withAppStoreLock(file, async () => {
    await store.reload();
    return writeWithRollback(store, async () => {
      const items = await store.get<unknown>(key);
      if (!Array.isArray(items)) return;
      const rawOld = norm(oldPath);
      let changed = false;
      for (const item of items) {
        if (
          isRecord(item) &&
          typeof item.repoPath === "string" &&
          norm(item.repoPath) === rawOld
        ) {
          item.repoPath = newPath;
          changed = true;
        }
      }
      if (!changed) return;
      await store.set(key, items);
      await store.save();
    });
  });
}

/** How long a relocate's open waits on the tab re-home while the tab list is
 *  unread and empty; the figure of the tab store's own bounded waits. */
export const TAB_REHOME_BOUND_MS = 1000;

/**
 * Re-home every per-repo app-data store from `oldPath` to `newPath` after a repo
 * was relocated on disk. Best-effort and never throws: each store is migrated in
 * its own try/catch (a corrupt store can't sink the rest), and the whole function
 * has a top-level catch. Skips any store where nothing matches — it never rewrites
 * a file that didn't change.
 */
export async function migrateRepoData(
  oldPath: string,
  newPath: string,
): Promise<void> {
  followRelocate(oldPath, newPath);
  const move: OpenMove = { from: oldPath, to: newPath };
  openMoves.add(move);
  try {
    const failed: Migration[] = [];
    // A fallback (raw-path) new key still proceeds. Stores that fold legacy keys
    // re-home it onto the true identity later; deleted-branches and commit-options
    // read a raw key beside the identity key and move it on their next write.
    // last-checkout does neither: its record names the old folder, which no reader
    // matches anyway.
    const newKey = await repoIdentity(newPath);
    // A real memoized identity rides along (the raw-path fallback means none);
    // Rust still prefers a fresh real identity and uses this only when its own
    // resolve fails or answers raw.
    const known = peekRepoIdentity(newPath);
    const notesKey = known !== undefined && known !== newPath ? known : null;
    for (const desc of IDENTITY_STORES) {
      const moveTo: MoveTo = (key, isDue) =>
        migrateIdentityStore(desc, oldPath, key, isDue);
      await attempt(
        () => moveTo(newKey),
        failed,
        desc.queue ? moveTo : undefined,
      );
    }
    await attempt(async () => {
      if (COLD_START)
        await migrateIdentityStore(
          { file: "review-notes.json", merge: "inner-key" },
          oldPath,
          newKey,
        );
      else
        await invoke<void>("review_notes_relocate", {
          oldPath,
          newPath,
          newKey: notesKey,
        });
    }, failed);
    for (const { file, key } of RAW_PATH_STORES)
      await attempt(
        () => migrateRawPathStore(file, key, oldPath, newPath),
        failed,
      );
    // Task scopes are identity keys, so they re-home onto newKey, not newPath.
    await attempt(() => rehomeTaskScopes(oldPath, newKey), failed);
    const stores = await attemptAgain(failed);
    void tryAllLater(move, stores);
    try {
      // Bounded only while the tab list is unread and empty, since its launch read
      // may be pending; the re-home then lands on the disk list later by itself.
      // Otherwise it is awaited: a late re-home could drop a tab the open re-points.
      const bounded = !repoTabsRead() && getRepoTabs().length === 0;
      const rehome = rehomeRepoTabs(oldPath, newPath, newKey);
      if (!bounded) await rehome;
      else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, TAB_REHOME_BOUND_MS);
        });
        await Promise.race([rehome, bound]);
        clearTimeout(timer);
      }
    } catch {
      // Unreadable/corrupt store — skip it, migrate the rest.
    }
  } catch {
    // Identity resolution or anything unforeseen — the open must never block on us. Nothing
    // rejects any more once the later tries have begun.
    openMoves.delete(move);
  }
}
