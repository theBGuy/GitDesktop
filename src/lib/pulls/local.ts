import { withAppStoreLock } from "@/lib/app-store-lock";
import {
  foldIdentityKey,
  mergeById,
  repoIdentity,
} from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
  type StoreFile,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { approvalIsSet, clearApproval } from "./approval";

export interface LocalPrComment {
  id: string;
  body: string;
  createdAt: string;
  /** Display name of a synthetic author (e.g. "GitDesktop" for AI-posted
   *  reviews). Optional: user-authored comments have none, and comments stored
   *  before this field existed stay valid (rendered authorless). */
  author?: string;
  /** Collapsed in the conversation (local equivalent of GitHub's "hide"). */
  hidden?: boolean;
}

export type LocalPrStatus = "open" | "merged" | "closed";

/** A local-PR merge that hit conflicts and is paused for the user to resolve in an
 *  isolated worktree. Carries everything `git_finish_local_pr_merge` /
 *  `git_abort_local_pr_merge` need to commit the result or roll it back. The
 *  conflicts are unmerged paths in the hidden worktree at `worktreePath` — the
 *  user's branch and working tree stay untouched. */
export interface PendingMerge {
  base: string;
  head: string;
  strategy: "merge" | "squash" | "rebase";
  /** The intended commit message (`pr.title\n\npr.body`). */
  message: string;
  /** The detached worktree holding the in-progress merge — point the conflict
   *  editor (and a worktree-scoped `git status`) at this path to resolve. */
  worktreePath: string;
  /** The worktree's id, passed to finish so the backend can locate/prune it. */
  worktreeId: string;
  /** The oplog entry id, passed to finish/abort (null if none was recorded). */
  opId: string | null;
  /** The checkout path the journal entry is filed under; absent on merges paused before it existed. */
  journalRepo?: string;
  startedAt: string;
}

/** The checkout a paused merge's journal entry is filed under, or null when the record
 *  predates the field or holds no usable value (the stored record is untrusted JSON). */
export function pendingMergeJournalRepo(merge: PendingMerge): string | null {
  const raw: unknown = merge.journalRepo;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** A local PR whose base is being merged INTO its head to resolve conflicts, paused in
 *  an isolated worktree. A field of its own, never `pendingMerge`: a build that predates
 *  it ignores it, so it can never finish this worktree into the base. */
export interface PendingUpdate {
  base: string;
  head: string;
  worktreePath: string;
  worktreeId: string;
  /** The journal entry the finish reads its stale-tip anchor from; never null. */
  opId: string;
  /** The checkout path that entry is filed under (the journal is keyed per checkout). */
  journalRepo: string;
  startedAt: string;
}

export interface LocalPr {
  id: string;
  title: string;
  body: string;
  base: string;
  head: string;
  status: LocalPrStatus;
  approved: boolean;
  /** The full object id of the head branch's tip the approval was given for: an approval
   *  is for that commit alone. Absent on records stored before it existed; an older build
   *  that withdraws leaves it behind. Read through `approvalState` (./approval). */
  approvedCommit?: string;
  /** Free-form labels (local PRs aren't tied to the repo's GitHub labels). */
  labels: string[];
  comments: LocalPrComment[];
  createdAt: string;
  mergedAt?: string;
  /** When this PR was last closed (set alongside `status: "closed"`, cleared on
   *  reopen). Absent on PRs closed before this field existed — render a
   *  timestamp-less "closed" marker in that case rather than crashing. */
  closedAt?: string;
  /** Hidden from the list unless "Show archived" — a soft alternative to delete. */
  archived?: boolean;
  /** Set while a merge of this PR is paused on conflicts (resolved in an isolated
   *  worktree); cleared by setting `undefined`, which JSON omits. Absent on PRs
   *  stored before it existed. */
  pendingMerge?: PendingMerge;
  /** Set while a conflict-resolving update of this PR's branch is unfinished. Meaningful
   *  only while the PR is open: read it through {@link openPendingUpdate}. */
  pendingUpdate?: PendingUpdate;
}

/** Why a write refuses a record marked merged meanwhile, by another window's merge or by the
 *  check for branches merged outside the app (./reconcile). The MCP server can't merge a
 *  local pull request. */
export const LOCAL_PR_MERGED_REFUSAL: Record<
  "close" | "reopen" | "publish",
  string
> = {
  close: "This pull request was merged, so it can't be closed.",
  reopen: "This pull request was merged, so it can't be reopened.",
  publish: "This pull request was merged, so it can't be published.",
};

/** Whether `record` names other branches than `shown`, the ones an act was started with.
 *  An open record follows a rename made in GitDesktop or through its MCP server, and a new
 *  branch can take the old name. A rename in a terminal changes neither the record nor the
 *  page. */
export function localPrBranchesMoved(
  record: Pick<LocalPr, "base" | "head">,
  shown: Pick<LocalPr, "base" | "head">,
): boolean {
  return record.base !== shown.base || record.head !== shown.head;
}

// An agent's close reads the same seven: the list of this name in
// `src-tauri/src/local_prs.rs`. Change both.
const PENDING_UPDATE_FIELDS = [
  "base",
  "head",
  "worktreePath",
  "worktreeId",
  "opId",
  "journalRepo",
  "startedAt",
] as const satisfies readonly (keyof PendingUpdate)[];

/** The PR's unfinished update, or undefined when it has none, is not open, or the stored
 *  field is malformed (any of its seven fields is not a non-empty string). */
export function openPendingUpdate(
  pr: LocalPr | undefined,
): PendingUpdate | undefined {
  if (pr?.status !== "open") return undefined;
  // The stored record is untrusted JSON (the MCP server and older builds write it too).
  const raw: unknown = pr.pendingUpdate;
  if (typeof raw !== "object" || raw === null) return undefined;
  const fields = raw as Record<string, unknown>;
  return PENDING_UPDATE_FIELDS.every(
    (key) => typeof fields[key] === "string" && fields[key] !== "",
  )
    ? (raw as PendingUpdate)
    : undefined;
}

/** Why the stored record no longer takes an act the page started. */
export type LocalPrActHold =
  "gone" | "not-open" | "moved" | "merging" | "updating";

/** The first reason `record`, as stored now, no longer takes an act started with `shown`'s
 *  branches, or null when it does: the holds the page puts on its own copy, which another
 *  window or the MCP server can have outdated. A malformed pending field holds nothing. */
export function localPrActHold(
  record: LocalPr | undefined,
  shown: Pick<LocalPr, "base" | "head">,
): LocalPrActHold | null {
  if (record === undefined) return "gone";
  switch (true) {
    case record.status !== "open":
      return "not-open";
    case localPrBranchesMoved(record, shown):
      return "moved";
    case !!record.pendingMerge?.worktreePath:
      return "merging";
    case openPendingUpdate(record) !== undefined:
      return "updating";
    default:
      return null;
  }
}

/** Why the controls that would end an open pull request, and Update branch, hold while a
 *  conflict resolution of it is unfinished. */
export const UPDATE_UNFINISHED_REASON =
  "Finish or discard the unfinished conflict resolution first";

export type LocalPrAct = "merge" | "approve" | "publish" | "update" | "close";

const ACT_HOLD_WHY: Record<LocalPrActHold, string> = {
  gone: "This pull request no longer exists",
  "not-open": "This pull request is no longer open",
  moved: "This pull request's branches changed meanwhile",
  merging: "This pull request has a paused merge",
  updating: "This pull request has an unfinished conflict resolution",
};

const ACT_OUTCOME: Record<LocalPrAct, string> = {
  merge: "nothing was merged",
  approve: "it wasn't approved",
  publish: "it wasn't published",
  update: "nothing was updated",
  close: "it wasn't closed",
};

const MOVED_REMEDY: Record<Exclude<LocalPrAct, "close">, string> = {
  merge: " Check them, then merge.",
  approve: " Check them, then approve.",
  publish: " Check them, then publish.",
  update: " Check them, then try again.",
};

const HOLD_REMEDY: Record<Exclude<LocalPrActHold, "moved">, string> = {
  gone: "",
  "not-open": "",
  merging: " Finish or abort it first.",
  updating: " Finish or discard it first.",
};

/** What a refused act says. Close never asks about the branches, so it has no words for
 *  `moved`. */
export function localPrActRefusal(
  ...[hold, act]:
    | [hold: Exclude<LocalPrActHold, "moved">, act: LocalPrAct]
    | [hold: LocalPrActHold, act: Exclude<LocalPrAct, "close">]
): string {
  const remedy = hold === "moved" ? MOVED_REMEDY[act] : HOLD_REMEDY[hold];
  return `${ACT_HOLD_WHY[hold]}, so ${ACT_OUTCOME[act]}.${remedy}`;
}

// Personal app-data, keyed by the repo's worktree-stable identity — never written
// into the repo itself.
const STORE_FILE = "local-prs.json";
const getStore = memoizedStoreLoader(STORE_FILE, async (store, read) => {
  // Not "set-aside": an open holds nothing to save, so that file is another window's.
  if ("found" in read && read.found === "rewritten")
    noteRestored(await store.entries());
});

// Serialize every read-modify-write on this store (and the reconcile reload) through
// one in-process queue: two overlapping mutations would both reload the same disk
// snapshot before either saves, and the later would drop the earlier's change (e.g.
// the reconcile hook marking several PRs in a parallel forEach). With the force-save
// in writeAll (autosave is off for this store), each reload sees a current snapshot.
// Other writers (a second app instance, the MCP server) are kept out of the
// reload→save window by the cross-instance store lock each mutation takes.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

/** The approvals that memory put, or may put, into the file, until a save has taken them back.
 *  Memory may stand in for a file that is gone or damaged, but not for its approvals: another
 *  window can have been withdrawing one as it stopped. */
const restored = new Set<string>();
const approvalOf = (pr: LocalPr) =>
  JSON.stringify([pr.id, approvalIsSet(pr), pr.approvedCommit]);

/** The records under one key. The store is untrusted JSON, and one odd entry in another
 *  repository must not stop a write here. */
const isRecord = (pr: unknown): pr is LocalPr =>
  typeof pr === "object" && pr !== null;

function noteRestored(held: Array<[key: string, value: unknown]>): void {
  for (const [, list] of held)
    if (Array.isArray(list))
      for (const pr of list.filter(isRecord))
        if (clearApproval(pr) !== pr) restored.add(approvalOf(pr));
}

/** Whether the file may hold what memory held. "set-aside" can be that too: the step also
 *  saves memory over the name of another process's whole save, and its answer doesn't say so. */
const isMemorySaved = (found: StoreFile) =>
  found === "rewritten" || found === "set-aside";

const RECORD_UNREADABLE =
  "This pull request's saved record couldn't be read, so nothing was merged, updated or published. Try again. If that doesn't help, press Approve, which saves the record again.";

/** The most looks at a file without a record in it, and the pause between two. The store lock
 *  is held meanwhile, so both stay small. */
const RECORD_LOOKS = 3;
const RECORD_LOOK_PAUSE_MS = 50;

/** What the values are read for: to show them, to write them back changed, or for an act that
 *  rests on the record the file holds. */
type ReadFor = "list" | "write" | "act";

/** Names the approvals that memory may have put into the file, or will with the write that
 *  follows. They come from BEFORE the re-read, so that one which only another window's newer
 *  file holds is spared. An act rejects over a file that stays empty or missing. */
async function reloadRaw(readFor: ReadFor): Promise<StoreFile> {
  const store = await getStore();
  for (let look = 1; ; look++) {
    const held = await store.entries<unknown>();
    const found = await reloadToleratingEmptyStore(store);
    const isGone = found === "empty" || found === "missing";
    if (isMemorySaved(found) || (isGone && readFor === "write"))
      noteRestored(held);
    if (!isGone || readFor !== "act") return found;
    if (look === RECORD_LOOKS) throw new Error(RECORD_UNREADABLE);
    await new Promise((r) => setTimeout(r, RECORD_LOOK_PAUSE_MS));
  }
}

/** What one key holds, without the approvals {@link restored} names; the very same value when
 *  it has none of them. */
function withoutRestored(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  const next = list.map((pr) =>
    isRecord(pr) && restored.has(approvalOf(pr)) ? clearApproval(pr) : pr,
  );
  return next.some((pr, i) => pr !== list[i]) ? next : list;
}

/** What a rollback may put back: the snapshot is taken before {@link clearUnproven} runs. */
const keptOnRollback = (
  entries: Array<[string, unknown]>,
): Array<[string, unknown]> =>
  entries.map(([key, list]) => [key, withoutRestored(list)]);

/** The first step of a write: takes back the approvals {@link restored} names, under every
 *  key, since a save writes them all. */
async function clearUnproven(store: LocalPrStore): Promise<void> {
  if (restored.size === 0) return;
  for (const [key, list] of await store.entries<unknown>()) {
    const next = withoutRestored(list);
    if (next !== list) await store.set(key, next);
  }
  await store.save();
  restored.clear();
}

/** Re-read `local-prs.json` from disk into the in-memory store. The MCP server
 *  (with `--allow-write`) can mutate this file externally; without a reload the
 *  next GUI mutation's save would clobber those writes.
 *  `ignoreDefaults` fully matches the store to disk (so external deletes drop).
 *  Serialized so it can't land between another mutation's set and its flush.
 *  Takes the store lock only where there are approvals to take back ({@link restored}). An
 *  empty or missing file leaves memory as it is, under the lock too, which may not have been
 *  had: another window may be saving. */
export async function reloadLocalPrs(): Promise<void> {
  await serialize(async () => {
    await reloadRaw("list");
    if (restored.size > 0)
      await withAppStoreLock(STORE_FILE, async () => {
        const found = await reloadRaw("list");
        if (found === "empty" || found === "missing") return;
        const store = await getStore();
        return writeWithRollback(
          store,
          async () => {
            await clearUnproven(store);
          },
          keptOnRollback,
        );
      });
  });
}

/** The record as the file holds it now, for a check right before an action that rests on
 *  it: another window or the MCP server may have changed it. Changes nothing in a
 *  file it can read but approvals that are {@link restored}. A damaged one is moved aside, and
 *  the file in its place may hold what memory did; its approvals are taken back, that look
 *  rejects, and the next one answers from the new file.
 *  A file that stays empty or missing rejects too, since a stored pull request always has one;
 *  the next write of a record makes the file again.
 *  Read under the store lock, since another window's save leaves the file empty for a moment;
 *  where the lock couldn't be taken, the further looks are for that moment. */
export async function readLocalPrFromDisk(
  repo: string,
  id: string,
): Promise<LocalPr | undefined> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    const { found, all } = await withAppStoreLock(STORE_FILE, async () => {
      const found = await reloadRaw("act");
      const store = await getStore();
      const read = async () => ({
        found,
        all: await listUnder(store, repo, identity),
      });
      if (restored.size === 0) return read();
      return writeWithRollback(
        store,
        async () => {
          await clearUnproven(store);
          return read();
        },
        keptOnRollback,
      );
    });
    // Not inside the write, which would be rolled back for it.
    if (isMemorySaved(found)) throw new Error(RECORD_UNREADABLE);
    return all.find((p) => p.id === id);
  });
}

const withLabels = (p: LocalPr): LocalPr => ({ ...p, labels: p.labels ?? [] });

/** Records are keyed by the repo's worktree-stable identity ({@link repoIdentity}), so
 *  this read-only path also merges in records still under a legacy checkout-path key —
 *  a worktree-created PR shows up before the next mutation folds it. Never writes. */
export async function listLocalPrs(repo: string): Promise<LocalPr[]> {
  const store = await getStore();
  return listUnder(store, repo, await repoIdentity(repo));
}

type LocalPrStore = Awaited<ReturnType<typeof getStore>>;

async function listUnder(
  store: LocalPrStore,
  repo: string,
  id: string,
): Promise<LocalPr[]> {
  const primary = (await store.get<LocalPr[]>(id)) ?? [];
  const legacy = id === repo ? [] : ((await store.get<LocalPr[]>(repo)) ?? []);
  // Tolerate PRs saved before the labels field existed.
  return mergeById(primary, legacy).map(withLabels);
}

/** The identity store key for `repo` (`identity` resolved by the caller BEFORE it
 *  took the store lock), folding any legacy checkout-path-keyed records onto it
 *  once. Call under the lock after `reloadRaw` so the fold is ordered with the
 *  mutation and a delete/update can't leave a lingering legacy record that would
 *  reappear via `listLocalPrs`'s read-merge. */
async function keyFor(repo: string, identity: string): Promise<string> {
  const store = await getStore();
  return foldIdentityKey<LocalPr[]>(
    store,
    "local-prs",
    repo,
    identity,
    mergeById,
  );
}

async function readByKey(key: string): Promise<LocalPr[]> {
  const store = await getStore();
  return ((await store.get<LocalPr[]>(key)) ?? []).map(withLabels);
}

async function writeAll(key: string, prs: LocalPr[]): Promise<void> {
  const store = await getStore();
  await store.set(key, prs);
  // Autosave is off for this store, so only this save persists the change;
  // the next serialized reload reads it back, not a pre-write snapshot.
  await store.save();
}

export async function createLocalPr(
  repo: string,
  input: { title: string; body: string; base: string; head: string },
): Promise<LocalPr> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      // Fresh disk state first, so we don't drop a concurrent external MCP write.
      await reloadRaw("write");
      const store = await getStore();
      return writeWithRollback(
        store,
        async () => {
          await clearUnproven(store);
          const key = await keyFor(repo, identity);
          const pr: LocalPr = {
            id: crypto.randomUUID(),
            title: input.title,
            body: input.body,
            base: input.base,
            head: input.head,
            status: "open",
            approved: false,
            labels: [],
            comments: [],
            createdAt: new Date().toISOString(),
          };
          const all = await readByKey(key);
          await writeAll(key, [pr, ...all]);
          return pr;
        },
        keptOnRollback,
      );
    });
  });
}

/** Apply `mutate` to the FRESH on-disk record for `id`, then persist. Reloads from
 *  disk first, so a concurrent external MCP write to the SAME PR (e.g. a comment the
 *  server appended while the GUI was open) is merged against — not clobbered by — a
 *  stale in-memory snapshot. `mutate` receives the current record and returns the next
 *  one: append to `cur.comments`, or set a field. Returning that very record
 *  writes no record change, though records still under an old key are moved. Throws if the PR
 *  no longer exists.
 *  `fromFile`: the write rests on a record the file holds, never on memory's. Where
 *  {@link readLocalPrFromDisk} would reject, so does it, without a call of `mutate`. */
export async function updateLocalPr(
  repo: string,
  id: string,
  mutate: (pr: LocalPr) => LocalPr,
  { fromFile = false }: { fromFile?: boolean } = {},
): Promise<LocalPr> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    const written = await withAppStoreLock(STORE_FILE, async () => {
      const found = await reloadRaw(fromFile ? "act" : "write");
      const store = await getStore();
      return writeWithRollback(
        store,
        async () => {
          await clearUnproven(store);
          if (fromFile && isMemorySaved(found)) return null;
          const key = await keyFor(repo, identity);
          const all = await readByKey(key);
          const idx = all.findIndex((p) => p.id === id);
          if (idx === -1)
            throw new Error(
              `no local PR with id ${id} — it may have been deleted or belong to a different repository`,
            );
          const updated = mutate(all[idx]);
          if (updated === all[idx]) return updated;
          const next = [...all];
          next[idx] = updated;
          await writeAll(key, next);
          return updated;
        },
        keptOnRollback,
      );
    });
    // Not inside the write, which would be rolled back for it.
    if (written === null) throw new Error(RECORD_UNREADABLE);
    return written;
  });
}

export async function deleteLocalPr(repo: string, id: string): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      // Fresh disk state first, so we don't drop a concurrent external MCP write.
      await reloadRaw("write");
      const store = await getStore();
      return writeWithRollback(
        store,
        async () => {
          await clearUnproven(store);
          const key = await keyFor(repo, identity);
          const all = await readByKey(key);
          await writeAll(
            key,
            all.filter((p) => p.id !== id),
          );
        },
        keptOnRollback,
      );
    });
  });
}
