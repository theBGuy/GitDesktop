import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  gitBranchTips,
  gitCreateBranch,
  gitFindCommitsByPrefix,
  gitObjectsPresent,
  gitSetBranchKeepLocal,
  gitSetBranchSession,
  tipOf,
} from "@/lib/git/api";
import { FULL_OID_RE } from "@/lib/git/oid";
import { normPath } from "@/lib/git/path";
import { invalidateRepoAfterWrite, repoKeys } from "@/lib/git/queries";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastErrorWithNote } from "@/lib/toast";
import {
  couldntRestoreTitle,
  DELETED_TOAST_MS,
  NAME_EXISTS_DESCRIPTION,
  NAME_EXISTS_NOTICE_OPEN,
  prunedDescription,
  RECORD_KEPT_NOTE,
  RESTORED_ALL_UPSTREAMS,
  recordKeptNote,
  restoreActionLabel,
  restoredAllTitle,
  restoredDescription,
  restoredSomeTitle,
  restoredTitle,
  restoreFailedNote,
  restoreFailedNoticeOpenNote,
  UNREADABLE_RECORDED_TIP,
  UNRESTORED_REASON,
  unrecordedNote,
  unrestoredDescription,
  unrestoredNoticeOpenDescription,
} from "./copy";
import {
  DELETED_BRANCHES_KEY,
  type DeletedBranchEntry,
  forgetDeletedBranch,
} from "./store";

// Restores run as plain functions over the api module with the repo they were
// started for, never through mutation hooks: a toast outlives its host, and a
// mutate after a repo switch would build from the live repo's options.

export type TipState = "present" | "pruned" | "unknown";

export type RestoreOutcome =
  /** `alreadyBack`: the name was at the recorded commit before this restore,
   *  so nothing was created and that branch keeps whatever upstream it has.
   *  `recordKept`: removing the record failed, so the list may still hold it. */
  | { status: "restored"; alreadyBack?: true; recordKept?: true }
  | { status: "nameExists" }
  | { status: "pruned" }
  | { status: "failed"; error: unknown };

/** "pruned" needs both reads to agree: `git_objects_present` answers false on
 *  any failed spawn too, so its false is confirmed by the prefix lookup, and any
 *  failed read is "unknown". Never rejects. */
export async function readTipState(
  repoPath: string,
  tip: string,
): Promise<TipState> {
  try {
    if (await gitObjectsPresent(repoPath, [tip])) return "present";
    const matches = await gitFindCommitsByPrefix(repoPath, tip);
    const want = tip.toLowerCase();
    if (matches.some((m) => m.commit.hash.toLowerCase() === want))
      return "present";
    return matches.length === 0 ? "pruned" : "unknown";
  } catch {
    return "unknown";
  }
}

/** One call for a whole list. Never rejects. */
export async function readTipStates(
  repoPath: string,
  tips: readonly string[],
): Promise<Map<string, TipState>> {
  const distinct = [...new Set(tips)];
  const states = new Map<string, TipState>();
  if (distinct.length === 0) return states;
  try {
    if (await gitObjectsPresent(repoPath, distinct)) {
      for (const tip of distinct) states.set(tip, "present");
      return states;
    }
  } catch {
    // Read per tip below.
  }
  for (const tip of distinct)
    states.set(tip, await readTipState(repoPath, tip));
  return states;
}

/** Whether the entry's name is free, back at its recorded tip, or taken at
 *  another commit, from one tips read. It reads "absent" only from a read git
 *  answered: `git_branch_tips` rejects on a failed run, and that rejection
 *  propagates, so a failure never marks or creates. */
async function nameState(
  repoPath: string,
  entry: DeletedBranchEntry,
): Promise<"absent" | "atTip" | "elsewhere"> {
  const tip = tipOf(await gitBranchTips(repoPath, [entry.name]), entry.name);
  if (tip === undefined) return "absent";
  return tip.toLowerCase() === entry.tip.toLowerCase() ? "atTip" : "elsewhere";
}

/** `forgot` is the record removal's answer. */
function restored(forgot: boolean, alreadyBack = false): RestoreOutcome {
  const outcome: Extract<RestoreOutcome, { status: "restored" }> = {
    status: "restored",
  };
  if (alreadyBack) outcome.alreadyBack = true;
  if (!forgot) outcome.recordKept = true;
  return outcome;
}

/** Marks the branch that is back as its agent session's again. Best effort: the work is
 *  restored without it, and the session still finds its branch by name. */
async function markSessionAgain(repoPath: string, entry: DeletedBranchEntry) {
  if (entry.session === null) return;
  await gitSetBranchSession(repoPath, entry.name, entry.session).catch(
    () => undefined,
  );
}

/** Git work + record removal only; no toast, no cache work. Never rejects. */
export async function restoreDeletedBranch(
  repoPath: string,
  entry: DeletedBranchEntry,
): Promise<RestoreOutcome> {
  // A start point that isn't a full object id could resolve as a ref name.
  if (!FULL_OID_RE.test(entry.tip))
    return { status: "failed", error: new Error(UNREADABLE_RECORDED_TIP) };
  try {
    const state = await nameState(repoPath, entry);
    if (state === "elsewhere") return { status: "nameExists" };
    if (state === "atTip") {
      // Already at the recorded commit (another window's restore, or re-created
      // by hand), and a hand-made one has no mark: set it before forgetting.
      if (entry.keptLocal)
        await gitSetBranchKeepLocal(repoPath, entry.name, true);
      await markSessionAgain(repoPath, entry);
      return restored(await forgetDeletedBranch(repoPath, entry.id), true);
    }
    if ((await readTipState(repoPath, entry.tip)) === "pruned")
      return { status: "pruned" };
    // Marked before the branch exists, so it is never pushable for a moment.
    if (entry.keptLocal)
      await gitSetBranchKeepLocal(repoPath, entry.name, true);
    try {
      await gitCreateBranch(repoPath, entry.name, false, entry.tip, true);
    } catch (error) {
      return rollBackFailedCreate(repoPath, entry, error);
    }
    // After the create, which drops a leftover mark of that name.
    await markSessionAgain(repoPath, entry);
    return restored(await forgetDeletedBranch(repoPath, entry.id));
  } catch (error) {
    return { status: "failed", error };
  }
}

/** After a create that rejected: the Keep local mark stays, even on a name git
 *  confirms absent, since another restore of the name may have set it for a
 *  create still pending, and a leftover mark errs toward kept local. A present
 *  name at the recorded tip is this restore's own create landing despite the
 *  rejection. */
async function rollBackFailedCreate(
  repoPath: string,
  entry: DeletedBranchEntry,
  error: unknown,
): Promise<RestoreOutcome> {
  let state: Awaited<ReturnType<typeof nameState>>;
  try {
    state = await nameState(repoPath, entry);
  } catch {
    return { status: "failed", error };
  }
  if (state === "absent") return { status: "failed", error };
  if (state === "elsewhere") return { status: "nameExists" };
  await markSessionAgain(repoPath, entry);
  return restored(await forgetDeletedBranch(repoPath, entry.id));
}

/** One cache settle after one or many restores. Resolves once the refetches
 *  land, which a parked or slow forge read can hold indefinitely, so the
 *  reporters below start it and never wait on it before their toast. */
async function settleRestores(
  queryClient: QueryClient,
  repoPath: string,
): Promise<void> {
  const settles = [
    invalidateRepoAfterWrite(queryClient, repoPath),
    queryClient.invalidateQueries({ queryKey: DELETED_BRANCHES_KEY }),
  ];
  // Another checkout of the same repository lists the same branches.
  const live = useUiStore.getState().repoPath;
  if (live !== null && normPath(live) !== normPath(repoPath))
    settles.push(
      queryClient.invalidateQueries({ queryKey: repoKeys.branches(live) }),
    );
  await Promise.all(settles);
}

const joinNotes = (...notes: (string | undefined)[]) => {
  const present = notes.filter((n) => n !== undefined);
  return present.length > 0 ? present.join(" ") : undefined;
};

/** `noticeStays`: an unrecorded entry is still unsettled, so its delete notice
 *  stays open and is the place to retry; Recover lost work doesn't list it.
 *  `listed`: the entry was recorded, so a failed record removal can leave it
 *  listed; an unrecorded one never was. */
function reportOutcome(
  outcome: RestoreOutcome,
  entry: DeletedBranchEntry,
  away: string,
  noticeStays: boolean,
  listed: boolean,
) {
  switch (outcome.status) {
    case "restored": {
      const description = joinNotes(
        restoredDescription(
          entry.keptLocal,
          outcome.alreadyBack ? null : entry.upstream,
        ),
        listed && outcome.recordKept ? RECORD_KEPT_NOTE : undefined,
      );
      toast.success(
        restoredTitle(entry.name, away),
        description === undefined ? undefined : { description },
      );
      return;
    }
    case "nameExists":
      toast.info(couldntRestoreTitle(entry.name, away), {
        description: noticeStays
          ? NAME_EXISTS_NOTICE_OPEN
          : NAME_EXISTS_DESCRIPTION,
      });
      return;
    case "pruned":
      toast.error(couldntRestoreTitle(entry.name, away), {
        description: prunedDescription(entry.tip),
      });
      return;
    case "failed":
      toastErrorWithNote(
        outcome.error,
        noticeStays
          ? restoreFailedNoticeOpenNote(entry.name, away)
          : restoreFailedNote(entry.name, away),
      );
      return;
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

/** One follow-up toast for several restores; `noticeStays` and `listed` as
 *  above. */
function reportAll(
  outcomes: readonly RestoreOutcome[],
  entries: readonly DeletedBranchEntry[],
  away: string,
  noticeStays: boolean,
  listed: (entry: DeletedBranchEntry) => boolean,
) {
  const unrestored = { nameExists: 0, pruned: 0, failed: 0 };
  let restoredCount = 0;
  let upstreams = false;
  let recordsKept = 0;
  outcomes.forEach((outcome, i) => {
    if (outcome.status === "restored") {
      restoredCount++;
      if (entries[i].upstream !== null && !outcome.alreadyBack)
        upstreams = true;
      if (outcome.recordKept && listed(entries[i])) recordsKept++;
    } else {
      unrestored[outcome.status]++;
    }
  });
  const keptNote = recordsKept > 0 ? recordKeptNote(recordsKept) : undefined;
  const total = entries.length;
  if (restoredCount === total) {
    const description = joinNotes(
      upstreams ? RESTORED_ALL_UPSTREAMS : undefined,
      keptNote,
    );
    toast.success(
      restoredAllTitle(total, away),
      description === undefined ? undefined : { description },
    );
    return;
  }
  const reasons = (["nameExists", "pruned", "failed"] as const)
    .filter((k) => unrestored[k] > 0)
    .map((k) => UNRESTORED_REASON[k](unrestored[k]))
    .join("; ");
  toast.error(restoredSomeTitle(restoredCount, total, away), {
    duration: DELETED_TOAST_MS,
    description: joinNotes(
      (noticeStays ? unrestoredNoticeOpenDescription : unrestoredDescription)(
        total - restoredCount,
        reasons,
      ),
      keptNote,
    ),
  });
}

const everyListed = () => true;

/** Sequential restores, in order. */
async function restoreEach(
  repoPath: string,
  entries: readonly DeletedBranchEntry[],
): Promise<RestoreOutcome[]> {
  const outcomes: RestoreOutcome[] = [];
  for (const entry of entries)
    outcomes.push(await restoreDeletedBranch(repoPath, entry));
  return outcomes;
}

/** restore -> settle (started) -> the outcome toast. Returns the outcome. */
export async function restoreAndReport(
  queryClient: QueryClient,
  repoPath: string,
  entry: DeletedBranchEntry,
): Promise<RestoreOutcome> {
  const outcome = await restoreDeletedBranch(repoPath, entry);
  void settleRestores(queryClient, repoPath);
  reportOutcome(outcome, entry, landedIn(repoPath).away, false, true);
  return outcome;
}

/** Sequential restores, one settle, one follow-up toast. */
export async function restoreAllAndReport(
  queryClient: QueryClient,
  repoPath: string,
  entries: readonly DeletedBranchEntry[],
): Promise<void> {
  const outcomes = await restoreEach(repoPath, entries);
  void settleRestores(queryClient, repoPath);
  reportAll(outcomes, entries, landedIn(repoPath).away, false, everyListed);
}

let deletedToastSeq = 0;

/** The delete toast these options ride, exactly as the caller issued it. */
export type DeletedToastNotice = {
  kind: "success" | "error";
  title: string;
  /** The branch menu's delete, whose title names the commit. */
  single?: boolean;
};

/** sonner options for a delete toast: duration, Restore action, not-recorded
 *  note. An unrecorded entry has no other home, so its toast stays open
 *  (explicit id, default-prevented action click) until every unrecorded entry
 *  is restored or pruned, or the user closes it; a press retries only entries
 *  not yet settled, one run at a time, and while the toast is still open it is
 *  re-issued under its id with the note and label that fit what is left. */
export function deletedToastOptions(
  queryClient: QueryClient,
  repoPath: string,
  entries: readonly DeletedBranchEntry[],
  unrecordedIds: ReadonlySet<string>,
  notice: DeletedToastNotice,
): {
  id?: string;
  duration: number;
  description?: string;
  onDismiss?: () => void;
  action?: {
    label: string;
    onClick: (e: {
      currentTarget: HTMLElement;
      preventDefault: () => void;
    }) => void;
  };
} {
  const pinned = [...entries];
  const single = notice.single ?? false;
  const keepsOpen = unrecordedIds.size > 0;
  const id = keepsOpen ? `deleted-branches-${++deletedToastSeq}` : undefined;
  const options = {
    ...(id !== undefined && { id }),
    duration: keepsOpen ? Number.POSITIVE_INFINITY : DELETED_TOAST_MS,
    ...(keepsOpen && {
      description: unrecordedNote(unrecordedIds.size, pinned.length, single),
    }),
  };
  if (pinned.length === 0) return options;
  const label = restoreActionLabel(pinned.length);
  if (id === undefined) {
    // Only the first press acts: sonner keeps the action clickable while the
    // toast animates out.
    let pressed = false;
    return {
      ...options,
      action: {
        label,
        onClick: (e) => {
          // Blurred first so sonner's focus restore runs before anything it opens.
          e.currentTarget.blur();
          if (pressed) return;
          pressed = true;
          if (pinned.length === 1)
            void restoreAndReport(queryClient, repoPath, pinned[0]);
          else void restoreAllAndReport(queryClient, repoPath, pinned);
        },
      },
    };
  }
  const settled = new Set<string>();
  const listed = (entry: DeletedBranchEntry) => !unrecordedIds.has(entry.id);
  let running = false;
  let shown = { description: options.description, label };
  // sonner re-creates a dismissed id as a new toast, so a notice closed while
  // a run was pending is never issued again. Its close button, a swipe and
  // `toast.dismiss` all call this; an infinite duration never auto-closes.
  let closed = false;
  const onDismiss = () => {
    closed = true;
  };
  const run = async () => {
    const todo = pinned.filter((entry) => !settled.has(entry.id));
    const outcomes = await restoreEach(repoPath, todo);
    outcomes.forEach((outcome, i) => {
      if (outcome.status === "restored" || outcome.status === "pruned")
        settled.add(todo[i].id);
    });
    void settleRestores(queryClient, repoPath);
    const unrecordedLeft = [...unrecordedIds].filter((u) => !settled.has(u));
    const stays = unrecordedLeft.length > 0;
    const { away } = landedIn(repoPath);
    if (pinned.length === 1 && todo.length === 1)
      reportOutcome(outcomes[0], todo[0], away, stays, listed(todo[0]));
    else if (todo.length > 0) reportAll(outcomes, todo, away, stays, listed);
    if (!stays) {
      toast.dismiss(id);
      return;
    }
    const remaining = pinned.filter((entry) => !settled.has(entry.id)).length;
    const next = {
      description: unrecordedNote(unrecordedLeft.length, remaining, single),
      label: restoreActionLabel(remaining),
    };
    if (
      closed ||
      (next.description === shown.description && next.label === shown.label)
    )
      return;
    shown = next;
    // The notice is still open, so the same id updates it in place, and the
    // same handlers carry the running latch, settled set and close flag over.
    toast[notice.kind](notice.title, {
      id,
      duration: Number.POSITIVE_INFINITY,
      description: next.description,
      onDismiss,
      action: { label: next.label, onClick },
    });
  };
  const onClick = (e: {
    currentTarget: HTMLElement;
    preventDefault: () => void;
  }) => {
    // Keeps sonner from closing the toast on this click.
    e.preventDefault();
    e.currentTarget.blur();
    if (running) return;
    running = true;
    void run().finally(() => {
      running = false;
    });
  };
  return { ...options, onDismiss, action: { label, onClick } };
}
