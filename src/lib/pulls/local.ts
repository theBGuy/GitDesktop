import { withAppStoreLock } from "@/lib/app-store-lock";
import { normPath } from "@/lib/git/path";
import {
  mergeById,
  moveToIdentityKey,
  peekRepoIdentity,
  readsUnder,
  repoIdentity,
} from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  type ReloadCaller,
  reloadToleratingEmptyStore,
  type StoreFile,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { queryClient } from "@/lib/query-client";
import { withoutApprovals } from "./approval";
import { isOver, namedIn } from "./named-resolves";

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
const getStore = memoizedStoreLoader(STORE_FILE);

/** What an operation did beyond its own repository's records. */
interface Reach {
  /** A damaged or lost file may have cost memory records or approvals under every key. */
  isEveryList: boolean;
}

/** Reads every repository's list again, or only those that read under `key`. It never fails, and
 *  no operation may wait for it: the lists it starts wait in the queue behind that operation. One
 *  that rejects starts no more. */
async function rereadLists(key?: string): Promise<void> {
  const predicate = key === undefined ? undefined : readsUnder(key);
  try {
    await queryClient.invalidateQueries({ queryKey: ["local-prs"], predicate });
  } catch {
    // The lists stay as they are until their next read.
  }
}

// Serialize every read-modify-write on this store (the lists and the reload too) through
// one in-process queue: two overlapping mutations would both reload the same disk
// snapshot before either saves, and the later would drop the earlier's change (e.g.
// the reconcile hook marking several PRs in a parallel forEach). With the force-save
// in writeAll (autosave is off for this store), each reload sees a current snapshot.
// Other writers (a second app instance, the MCP server) are kept out of the
// reload→save window by the cross-instance store lock each mutation takes.
let opChain: Promise<unknown> = Promise.resolve();
/** Runs `op` once everything asked for before it is over, with the store open: an open can ask for
 *  the store lock itself, so none may happen under it. */
function nextInQueue<T>(op: () => Promise<T>): Promise<T> {
  const next = async () => {
    await getStore();
    return op();
  };
  const run = opChain.then(next, next);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

/** Every rejection counts as reaching every list: a repair or a rollback that fails half-way
 *  can have changed memory too. */
function serialize<T>(op: (reach: Reach) => Promise<T>): Promise<T> {
  const reach: Reach = { isEveryList: false };
  const run = nextInQueue(() => op(reach));
  void run.then(
    () => {
      if (reach.isEveryList) void rereadLists();
    },
    () => rereadLists(),
  );
  return run;
}

/** Runs a relocate's move of this store's records to `newKey` in the queue, on the store this
 *  module has open: every open, list, re-read and write of this window is in there, so none lands
 *  inside the move. A failed open rejects; the relocate tries again unless the file was damaged.
 *  `move` takes the store lock itself, and must call nothing that waits for the queue: it would
 *  wait for itself. */
export function queueLocalPrMove(
  newKey: string,
  move: (store: LocalPrStore) => Promise<void>,
): Promise<void> {
  const run = serialize(async () => move(await getStore()));
  // A list under `newKey` that was read since a failed try lacks what this one moved. The old
  // location's list is left out, since that can still be on screen: whatever acts on it would
  // take the moved records as deleted. After a failed move, `serialize` re-reads every list.
  void run.then(
    () => rereadLists(newKey),
    () => undefined,
  );
  return run;
}

const RECORD_UNREADABLE =
  "This pull request's saved record couldn't be read, so nothing was merged, updated or published. Try again. If that doesn't help, edit the title or description, which saves the record again.";

/** The most looks at a file without a record in it, and the pause between two. The store lock
 *  is held meanwhile, so both stay small. */
const RECORD_LOOKS = 3;
const RECORD_LOOK_PAUSE_MS = 50;

/** Whether the re-read found no file with a record in it, so that memory stands in for it. */
const isGone = (found: StoreFile) => found === "empty" || found === "missing";

async function reloadRaw(
  reach: Reach,
  caller?: ReloadCaller,
): Promise<StoreFile> {
  const store = await getStore();
  const found = await reloadToleratingEmptyStore(store, caller);
  if (found !== "rewritten" && found !== "set-aside") return found;
  // Memory's values without their approvals, or another window's newer ones.
  reach.isEveryList = true;
  if (found === "rewritten") return found;
  // That answer doesn't say so when the newer file is gone again, and memory is as it was.
  const now = await reloadToleratingEmptyStore(store, caller);
  // Twice in a row, nobody knows whose values memory holds: another window's approval is given
  // again, but a withdrawn one of ours must not come back.
  if (now === "set-aside") return "missing";
  return isGone(now) ? now : found;
}

/** The re-read for an act that rests on the record the file holds: it rejects over a file that
 *  stays empty or missing, and over one that was damaged, whose place memory's values can have
 *  taken. The next look answers from that file. */
async function reloadForAct(reach: Reach): Promise<"read"> {
  for (let look = 1; ; look++) {
    const found = await reloadRaw(reach);
    if (found === "read") return found;
    if (!isGone(found) || look === RECORD_LOOKS)
      throw new Error(RECORD_UNREADABLE);
    await new Promise((r) => setTimeout(r, RECORD_LOOK_PAUSE_MS));
  }
}

/** The first step of a write over a file that is gone, whose save puts memory in its place:
 *  memory may stand in for the file, an approval in it never does. */
async function dropApprovals(store: LocalPrStore, reach: Reach): Promise<void> {
  const held = await store.entries<unknown>();
  const kept = withoutApprovals(held);
  for (const [i, [key, list]] of kept.entries()) {
    if (list === held[i][1]) continue;
    reach.isEveryList = true;
    await store.set(key, list);
  }
}

/** Re-read `local-prs.json` from disk into the in-memory store. The MCP server
 *  (with `--allow-write`) can mutate this file externally; without a reload the
 *  next GUI mutation's save would clobber those writes.
 *  `ignoreDefaults` fully matches the store to disk (so external deletes drop).
 *  Serialized so it can't land between another mutation's set and its flush.
 *  Takes the store lock only over a damaged or missing file. One that is empty, which may
 *  be an older version's save under way, leaves memory as it is, and so does one that is
 *  still missing under the lock. */
export async function reloadLocalPrs(): Promise<void> {
  await serialize((reach) => reloadRaw(reach, { isUnlocked: true }));
}

/** The record as the file holds it now, for a check right before an action that rests on
 *  it: another window or the MCP server may have changed it. Changes nothing in a file it can
 *  read, and rejects as {@link reloadForAct} does; the next write of a record makes a file that
 *  is gone again.
 *  Read under the store lock, since an older version's save leaves the file empty for a moment;
 *  where the lock couldn't be taken, the further looks are for that moment. */
export async function readLocalPrFromDisk(
  repo: string,
  id: string,
): Promise<LocalPr | undefined> {
  return serialize(async (reach) => {
    const identity = await repoIdentity(repo);
    const all = await withAppStoreLock(STORE_FILE, async () => {
      await reloadForAct(reach);
      return listUnder(await getStore(), repo, identity);
    });
    return all.find((p) => p.id === id);
  });
}

const withLabels = (p: LocalPr): LocalPr => ({ ...p, labels: p.labels ?? [] });

/** Records are keyed by the repo's worktree-stable identity ({@link repoIdentity}), so
 *  this read-only path also merges in records still under a legacy checkout-path key —
 *  a worktree-created PR shows up before the next mutation folds it. Never writes a record.
 *  Read between two operations: inside one, memory can hold a change whose save is refused
 *  later, and what acts on a PR that is gone would act on that. The identity is resolved ahead of
 *  the queue, which no list holds up with a git call. A write that the list waited for can have
 *  learned a newer one and moved the records there, so the list goes by the newest answer. */
export async function listLocalPrs(repo: string): Promise<LocalPr[]> {
  const identity = await repoIdentity(repo);
  return nextInQueue(async () =>
    endingMarks(
      await listUnder(
        await getStore(),
        repo,
        peekRepoIdentity(repo) ?? identity,
      ),
    ),
  );
}

/** The records under every key, for the clean-up of worktrees alone: after a relocate whose move
 *  was refused, a repository's own are still under its old location. Read as {@link listLocalPrs}
 *  reads, without a question to git. The file is untrusted JSON: what is no list, and an entry
 *  that is no object, is left out. */
export async function listEveryLocalPr(): Promise<LocalPr[]> {
  return nextInQueue(async () => {
    const lists = await (await getStore()).entries<unknown>();
    return endingMarks(
      lists
        .flatMap(([, list]): unknown[] => (Array.isArray(list) ? list : []))
        .filter((pr): pr is LocalPr => typeof pr === "object" && pr !== null)
        .map(withLabels),
    );
  });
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
 *  took the store lock), folding any legacy checkout-path-keyed records onto it.
 *  On every write, since `listLocalPrs` merges that key in on every read: records that come
 *  back under it must stay changeable and removable. Call under the lock after `reloadRaw`,
 *  so the fold is ordered with the mutation. */
async function keyFor(repo: string, identity: string): Promise<string> {
  const store = await getStore();
  return moveToIdentityKey<LocalPr[]>(store, repo, identity, mergeById);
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

interface NewLocalPr {
  title: string;
  body: string;
  base: string;
  head: string;
}

const openRecord = ({ title, body, base, head }: NewLocalPr): LocalPr => ({
  id: crypto.randomUUID(),
  title,
  body,
  base,
  head,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: new Date().toISOString(),
});

export async function createLocalPr(
  repo: string,
  input: NewLocalPr,
): Promise<LocalPr> {
  return serialize(async (reach) => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      // Fresh disk state first, so we don't drop a concurrent external MCP write.
      const found = await reloadRaw(reach);
      const store = await getStore();
      return writeWithRollback(store, async () => {
        if (isGone(found)) await dropApprovals(store, reach);
        const key = await keyFor(repo, identity);
        const pr = openRecord(input);
        const all = await readByKey(key);
        await writeAll(key, [pr, ...all]);
        return pr;
      });
    });
  });
}

/** A record that names the checkout or the journal entry of `work`, under any key and in any
 *  status, one that isn't over first. The file is untrusted JSON, read as {@link listEveryLocalPr}
 *  reads it. */
async function recordNaming(
  store: LocalPrStore,
  work: PendingMerge | PendingUpdate,
): Promise<LocalPr | undefined> {
  const path = normPath(work.worktreePath);
  const naming = (await store.entries<unknown>())
    .flatMap(([, list]): unknown[] => (Array.isArray(list) ? list : []))
    .filter((pr): pr is LocalPr => typeof pr === "object" && pr !== null)
    .filter(({ pendingMerge, pendingUpdate }) =>
      [pendingMerge, pendingUpdate].some(
        (pending) =>
          namedIn(pending, "worktreePath").some((p) => normPath(p) === path) ||
          namedIn(pending, "opId").some((opId) => opId === work.opId),
      ),
    );
  return naming.find((pr) => !isOver(pr)) ?? naming[0];
}

/** What the user is told of a record, which can hold anything in these two: a status that is no
 *  known word is no end (see {@link isOver}). */
const namedBy = (pr: LocalPr): Pick<LocalPr, "title" | "status"> => ({
  title:
    typeof pr.title === "string" && pr.title.trim() !== ""
      ? pr.title
      : "Untitled",
  status: isOver(pr) ? pr.status : "open",
});

export type ResumedLocalPr =
  { pr: LocalPr } | { namedBy: Pick<LocalPr, "title" | "status"> };

/** Writes one new open pull request that already carries the paused work. Writes nothing when a
 *  record under any key names that work by now, and answers which. It writes over a lost file
 *  too, since that is one way for the work to have lost its record. */
export async function createResumedLocalPr(
  repo: string,
  input: NewLocalPr &
    ({ pendingMerge: PendingMerge } | { pendingUpdate: PendingUpdate }),
): Promise<ResumedLocalPr> {
  return serialize(async (reach) => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      const found = await reloadRaw(reach);
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const work =
          "pendingMerge" in input
            ? { pendingMerge: input.pendingMerge }
            : { pendingUpdate: input.pendingUpdate };
        const naming = await recordNaming(
          store,
          work.pendingMerge ?? work.pendingUpdate,
        );
        if (naming) return { namedBy: namedBy(naming) };
        if (isGone(found)) await dropApprovals(store, reach);
        const key = await keyFor(repo, identity);
        const pr: LocalPr = { ...openRecord(input), ...work };
        const all = await readByKey(key);
        await writeAll(key, [pr, ...all]);
        return { pr };
      });
    });
  });
}

/** Apply `mutate` to the FRESH on-disk record for `id`, then persist. Reloads from
 *  disk first, so a concurrent external MCP write to the SAME PR (e.g. a comment the
 *  server appended while the GUI was open) is merged against — not clobbered by — a
 *  stale in-memory snapshot. `mutate` receives the current record and returns the next
 *  one: append to `cur.comments`, or set a field. Returning that very record
 *  saves nothing over a file that is there, though records still under an old key are moved;
 *  one that is gone is written from memory, without approvals, in any case. Throws if the PR
 *  no longer exists.
 *  `fromFile`: the write rests on a record the file holds, never on memory's. Where
 *  {@link readLocalPrFromDisk} would reject, so does it, without a call of `mutate`. */
export async function updateLocalPr(
  repo: string,
  id: string,
  mutate: (pr: LocalPr) => LocalPr,
  { fromFile = false }: { fromFile?: boolean } = {},
): Promise<LocalPr> {
  return serialize(async (reach) => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      const found = fromFile
        ? await reloadForAct(reach)
        : await reloadRaw(reach);
      const store = await getStore();
      return writeWithRollback(store, async () => {
        if (isGone(found)) await dropApprovals(store, reach);
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        const idx = all.findIndex((p) => p.id === id);
        if (idx === -1)
          throw new Error(
            `no local PR with id ${id} — it may have been deleted or belong to a different repository`,
          );
        const updated = mutate(all[idx]);
        // Over a gone file, a withdrawal can find its approval dropped already, above or by a
        // repair that failed, and the file can come back with it.
        if (updated === all[idx] && !isGone(found)) return updated;
        const next = [...all];
        next[idx] = updated;
        await writeAll(key, next);
        return updated;
      });
    });
  });
}

/** The worktree ids of the unfinished updates whose record this window deleted. */
const updatesDeletedHere = new Set<string>();

/** Ends the mark of every open update in `prs`, a list just read. Call in the queue, where only
 *  a list read after the delete finds the mark, so one that shows the update proves it is back. */
function endingMarks(prs: LocalPr[]): LocalPr[] {
  for (const pr of prs) {
    const update = openPendingUpdate(pr);
    if (update) updatesDeletedHere.delete(update.worktreeId);
  }
  return prs;
}

/** Whether this window deleted the record that named the update in `worktreeId`. One delete
 *  allows one discard, and none once a list read after it shows the update again: a backup can
 *  bring that back, with work in it that no delete was for. By the update, not the pull request,
 *  since such a record can get a new one too. A list that lacks a record proves no delete, since
 *  the file can be lost or older. */
export const takeUpdateDeletedHere = (worktreeId: string): boolean =>
  updatesDeletedHere.delete(worktreeId);

export async function deleteLocalPr(repo: string, id: string): Promise<void> {
  return serialize(async (reach) => {
    const identity = await repoIdentity(repo);
    const update = await withAppStoreLock(STORE_FILE, async () => {
      // Fresh disk state first, so we don't drop a concurrent external MCP write.
      const found = await reloadRaw(reach);
      const store = await getStore();
      return writeWithRollback(store, async () => {
        if (isGone(found)) await dropApprovals(store, reach);
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.filter((p) => p.id !== id),
        );
        return openPendingUpdate(all.find((p) => p.id === id));
      });
    });
    // In the queue still, and never for a save that was refused.
    if (update) updatesDeletedHere.add(update.worktreeId);
  });
}
