// What a press does to a session's branch while the session stays as it is.
import { toast } from "sonner";
import * as api from "@/features/agent/api";
import type { SessionCommits } from "@/features/agent/contract";
import {
  NAME_LEAD,
  PULL_NOT_BACK,
  PULL_UNSURE,
  pushCommits,
  RENAME_UNSURE,
} from "@/features/agent/words/branch";
import {
  createsOwnName,
  remoteHasBranch,
} from "@/features/repository/branch-sync-state";
import {
  branchesOptions,
  remoteBranchesOptions,
  remotesOptions,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { Branch } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { queryClient } from "@/lib/query-client";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { nameBranch, ownBusy } from "./actions";
import { branchRowOf } from "./branch-row";
import { type AgentDialog, useAgentDialogs } from "./dialogs";
import { type EndHold, endHold } from "./groups";
import { useAgentStore } from "./index";
import { openAgentDialog, promptAhead } from "./prompt-closed";

/** Where a pull request is created: on the repository's host, or in the app alone. */
export type PullPlace = Extract<AgentDialog, { kind: "name" }>["then"];

/** Why nothing may write to the session's branch now. Work that goes on behind a finished turn
 *  doesn't count: the engine takes a name beside it. */
export function branchHold(
  state: Parameters<typeof endHold>[0],
  id: string,
): Extract<EndHold, "elsewhere" | "working"> | null {
  const hold = endHold(state, id);
  return hold === "elsewhere" || hold === "working" ? hold : null;
}

const sessionAt = (id: string) => useAgentStore.getState().summaries[id];

/** Whether a press on the session's branch still holds, asked again after every wait. */
const pressOn = (id: string, repoPath: string) => () => {
  const state = useAgentStore.getState();
  return (
    useUiStore.getState().repoPath === repoPath &&
    useAgentDialogs.getState().dialog === null &&
    state.summaries[id] !== undefined &&
    !state.busy[id] &&
    branchHold(state, id) === null
  );
};

/** Whether what a press wants may open now, asked again once its reads have answered. */
const canOpen = (id: string, repoPath: string): boolean => {
  const { repoPath: shown, view } = useUiStore.getState();
  return (
    shown === repoPath &&
    view === "repo" &&
    sessionAt(id) !== undefined &&
    promptAhead() === null &&
    !anyOpenModal()
  );
};

/** Waits until no other question is open. False = the press no longer holds. */
async function pastPrompts(canPress: () => boolean): Promise<boolean> {
  if (!canPress()) return false;
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) {
    await ahead;
    if (!canPress()) return false;
  }
  return true;
}

const remotesOf = (repoPath: string) =>
  queryClient.getQueryData<string[]>(remotesOptions(repoPath).queryKey);

/** The branch here that the session was started from, never its own `branch`, which can carry
 *  that name by now. */
function baseOf(
  id: string,
  repoPath: string,
  branch: string,
  rows: Branch[] | undefined,
): string | undefined {
  const from = sessionAt(id)?.workspace.startedFrom;
  const remotes = remotesOf(repoPath);
  const own = rows?.filter(
    ({ name }) => name !== branch && !isSessionBranchName(name),
  );
  return (
    own?.find(({ name }) => name === from) ??
    // One of a remote stands for the branch of that name here.
    own?.find(({ name }) =>
      remotes?.some((remote) => `${remote}/${name}` === from),
    )
  )?.name;
}

/** The bare name of the branch that the session was started from, whether or not one of that name
 *  is here: a fork's parent can have it alone. */
function startName(
  id: string,
  repoPath: string,
  rows: Branch[] | undefined,
): string | undefined {
  const from = sessionAt(id)?.workspace.startedFrom;
  if (from === undefined) return undefined;
  // A branch here can have a slash in its name too, and so can a remote.
  const remote = rows?.some(({ name }) => name === from)
    ? undefined
    : remotesOf(repoPath)
        ?.filter((one) => from.startsWith(`${one}/`))
        .sort((a, b) => b.length - a.length)[0];
  const name = remote === undefined ? from : from.slice(remote.length + 1);
  return isSessionBranchName(name) ? undefined : name;
}

/** The repository's branches, read from now on: `fetchQuery` alone would join a read that was
 *  begun before. Undefined = they couldn't be read, or another press cancelled the read, which
 *  `fetchQuery` answers with the list from before. */
export async function readBranchesAnew(
  repoPath: string,
): Promise<Branch[] | undefined> {
  const list = branchesOptions(repoPath);
  await queryClient.cancelQueries({ queryKey: list.queryKey, exact: true });
  // Two reads can end in one millisecond, so the count tells them apart and no time does.
  const reads = () =>
    queryClient.getQueryState(list.queryKey)?.dataUpdateCount ?? 0;
  const before = reads();
  try {
    await queryClient.fetchQuery({ ...list, staleTime: 0, retry: false });
  } catch {
    return undefined;
  }
  return reads() > before
    ? queryClient.getQueryData<Branch[]>(list.queryKey)
    : undefined;
}

interface BranchLook {
  commits: SessionCommits | undefined;
  /** Undefined = the list couldn't be read. */
  rows: Branch[] | undefined;
  /** The session's own row, by its mark or an unmarked name. */
  row: Branch | undefined;
  /** What it goes by where it has no row. */
  named: string;
}

/** Looks for the session's branch at a press: the engine reads the folder, and a list read after
 *  its answer says whose the name is. `branch` = the name on record. */
async function lookForBranch(
  id: string,
  repoPath: string,
  branch: string,
): Promise<BranchLook> {
  const commits = await api.sessionCommits(id).catch(() => undefined);
  const rows = await readBranchesAnew(repoPath);
  const named = commits?.branch || branch;
  const kept = sessionAt(id)?.kept ?? false;
  const row =
    rows && branchRowOf(rows, { id, kept, workspace: { branch: named } });
  return { commits, rows, row, named };
}

/** The repositories where a press still reads for its create dialog. */
const opening = new Set<string>();

/** Opens the app's own create dialog on the session's branch, which has its name by now: `branch`,
 *  unless the engine finds it under another. A read that fails costs the dialog only what it
 *  would have filled in. Opens nothing once the user is elsewhere or something else has opened,
 *  and says so where the branch can't be told. `isProved` = the engine gave or confirmed the
 *  name in this same press; otherwise the list or the engine has to know the branch. */
export async function openPullCreate(
  id: string,
  repoPath: string,
  place: PullPlace,
  branch: string,
  isProved = true,
): Promise<void> {
  if (opening.has(repoPath) || !canOpen(id, repoPath)) return;
  opening.add(repoPath);
  try {
    const remotesRead =
      place === "forge"
        ? queryClient
            .fetchQuery({ ...remoteBranchesOptions(repoPath), retry: false })
            .catch(() => undefined)
        : undefined;
    const [{ commits, rows, row, named }, remotes] = await Promise.all([
      lookForBranch(id, repoPath, branch),
      remotesRead,
    ]);
    if (!canOpen(id, repoPath)) return;
    if (commits?.setAside) {
      toast.error(PULL_NOT_BACK);
      return;
    }
    const head = row?.name ?? named;
    // Another session's by now, or one of several with the mark.
    const isDoubtful = rows?.some(
      (one) => one.name === head || one.session === id,
    );
    // The engine leaves `tip` empty for a branch that it can't call the session's.
    if (!row && (isDoubtful || (!isProved && !commits?.tip))) {
      toast.error(PULL_UNSURE);
      return;
    }
    const known =
      rows ??
      queryClient.getQueryData<Branch[]>(branchesOptions(repoPath).queryKey);
    const from = baseOf(id, repoPath, head, known);
    // The host refuses a base that it doesn't have only after the push of the head.
    const isOnlyHere =
      from !== undefined && remoteHasBranch(remotes, "origin", from) === false;
    const parentBase = startName(id, repoPath, known);
    // Without a branch here to merge into, origin's own of that name will do for the host.
    const isOnOrigin =
      parentBase !== undefined &&
      parentBase !== head &&
      remoteHasBranch(remotes, "origin", parentBase) === true;
    const there = isOnOrigin ? parentBase : undefined;
    // Undefined = the create dialog proposes what it always does.
    const base = from === undefined || isOnlyHere ? there : from;
    const title = commits?.only?.title;
    const body = commits?.only?.description;
    const ui = useUiStore.getState();
    if (place === "local") {
      ui.openLocalPrCreate({
        defaultHead: head,
        defaultBase: base,
        title,
        body,
        stays: true,
      });
      return;
    }
    ui.openForgePrCreate({
      head,
      base,
      // The dialog asks the parent itself whether it has that one.
      parentBase,
      title,
      body,
      // Unknown counts as the first push, which overwrites nothing on the remote.
      creates: row === undefined || createsOwnName(row),
    });
  } finally {
    opening.delete(repoPath);
  }
}

/** Every way to create a pull request from a session: asks for the branch's name first where it
 *  has none of the user's. */
export async function createPull(id: string, place: PullPlace): Promise<void> {
  const { repoPath } = useUiStore.getState();
  if (repoPath === null) return;
  const canPress = pressOn(id, repoPath);
  if (!(await pastPrompts(canPress))) return;
  const { workspace, kept } = sessionAt(id);
  if (isSessionBranchName(workspace.branch)) {
    await openAgentDialog(
      { kind: "name", id, repoPath, then: place },
      NAME_LEAD,
      canPress,
    );
    return;
  }
  let { branch } = workspace;
  if (!kept) {
    try {
      // Commits what is left over, and finds the branch where it was renamed by hand.
      const done = await ownBusy(id, "name", () => nameBranch(id, {}));
      if (!done) return;
      branch = done.branch;
    } catch (error) {
      toastError(error);
      return;
    }
  }
  await openPullCreate(id, repoPath, place, branch, !kept);
}

/** Opens the dialog that pushes the `count` commits the remote doesn't have. */
export async function askPush(id: string, count: number): Promise<void> {
  const { repoPath } = useUiStore.getState();
  if (repoPath === null) return;
  const canPress = pressOn(id, repoPath);
  if (canPress())
    await openAgentDialog(
      { kind: "push", id, repoPath },
      pushCommits(count),
      canPress,
    );
}

/** The sessions whose branch a press on Rename still looks for. */
const renaming = new Set<string>();

/** Opens the app's rename dialog on the session's own branch, never on another's that has its
 *  name by now. `refuse` = `useRenameBranchHold`'s: a push that began since the button was
 *  drawn sends the name that would go. */
export async function askRename(
  id: string,
  refuse: (branch: string) => boolean,
): Promise<void> {
  const { repoPath } = useUiStore.getState();
  const recorded = sessionAt(id)?.workspace.branch;
  if (repoPath === null || recorded === undefined || renaming.has(id)) return;
  const canPress = pressOn(id, repoPath);
  if (!canPress() || refuse(recorded)) return;
  renaming.add(id);
  try {
    if (!(await pastPrompts(canPress))) return;
    const { commits, rows, row } = await lookForBranch(id, repoPath, recorded);
    const isShown = useAgentStore.getState().activeId === id;
    if (!isShown || !canPress() || !canOpen(id, repoPath)) return;
    // Without the engine's word, a branch that has only the name isn't the session's beside one
    // that has its mark.
    const isGuess =
      !commits &&
      row?.session !== id &&
      rows?.some(({ session }) => session === id);
    if (!row || isGuess) {
      toast.error(RENAME_UNSURE);
      return;
    }
    if (refuse(row.name)) return;
    await openAgentDialog(
      { kind: "rename", id, repoPath, branch: row.name },
      null,
    );
  } finally {
    renaming.delete(id);
  }
}
