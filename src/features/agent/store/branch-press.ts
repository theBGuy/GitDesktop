// What a press does to a session's branch while the session stays as it is.
import { toast } from "sonner";
import * as api from "@/features/agent/api";
import {
  NAME_LEAD,
  PULL_UNSURE,
  pushCommits,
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

/** The branch here that the session was started from, never its own `branch`, which can carry
 *  that name by now. Undefined = the create dialog proposes what it always does. */
function baseOf(
  id: string,
  repoPath: string,
  branch: string,
  rows: Branch[] | undefined,
): string | undefined {
  const from = sessionAt(id)?.workspace.startedFrom;
  const remotes = queryClient.getQueryData<string[]>(
    remotesOptions(repoPath).queryKey,
  );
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

/** The repository's branches, read from now on: `fetchQuery` alone would join a read that was
 *  begun before. Undefined = they couldn't be read. */
export async function readBranchesAnew(
  repoPath: string,
): Promise<Branch[] | undefined> {
  const list = branchesOptions(repoPath);
  await queryClient.cancelQueries({ queryKey: list.queryKey, exact: true });
  return queryClient
    .fetchQuery({ ...list, staleTime: 0, retry: false })
    .catch(() => undefined);
}

let isOpening = false;

/** Opens the app's own create dialog on the session's branch, which has its name by now: `branch`,
 *  unless the engine finds it under another. A read that fails costs the dialog only what it
 *  would have filled in. Opens nothing once the user is elsewhere or something else has opened,
 *  and says so where the branch can't be told. */
export async function openPullCreate(
  id: string,
  repoPath: string,
  place: PullPlace,
  branch: string,
): Promise<void> {
  const canOpen = () => {
    const { repoPath: shown, view } = useUiStore.getState();
    return (
      shown === repoPath &&
      view === "repo" &&
      sessionAt(id) !== undefined &&
      promptAhead() === null &&
      !anyOpenModal()
    );
  };
  if (isOpening || !canOpen()) return;
  isOpening = true;
  try {
    const remotesRead =
      place === "forge"
        ? queryClient
            .fetchQuery({ ...remoteBranchesOptions(repoPath), retry: false })
            .catch(() => undefined)
        : undefined;
    const commits = await api.sessionCommits(id).catch(() => undefined);
    // After the engine's answer, so that the list has the name it found.
    const [rows, remotes] = await Promise.all([
      readBranchesAnew(repoPath),
      remotesRead,
    ]);
    if (!canOpen()) return;
    const named = commits?.branch || branch;
    const { kept } = sessionAt(id);
    const row =
      rows && branchRowOf(rows, { id, kept, workspace: { branch: named } });
    const head = row?.name ?? named;
    // Another session's by now, or one of several with the mark.
    if (!row && rows?.some((one) => one.name === head || one.session === id)) {
      toast.error(PULL_UNSURE);
      return;
    }
    const from = baseOf(
      id,
      repoPath,
      head,
      rows ??
        queryClient.getQueryData<Branch[]>(branchesOptions(repoPath).queryKey),
    );
    // The host refuses a base that it doesn't have only after the push of the head.
    const isOnlyHere =
      from !== undefined && remoteHasBranch(remotes, "origin", from) === false;
    const base = isOnlyHere ? undefined : from;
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
      title,
      body,
      // Unknown counts as the first push, which overwrites nothing on the remote.
      creates: row === undefined || createsOwnName(row),
    });
  } finally {
    isOpening = false;
  }
}

/** Every way to create a pull request from a session: asks for the branch's name first where it
 *  has none of the user's. */
export async function createPull(id: string, place: PullPlace): Promise<void> {
  const { repoPath } = useUiStore.getState();
  if (repoPath === null) return;
  const canPress = pressOn(id, repoPath);
  if (!canPress()) return;
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) {
    await ahead;
    if (!canPress()) return;
  }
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
  await openPullCreate(id, repoPath, place, branch);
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

/** Opens the app's rename dialog on the session's branch. `refuse` = `useRenameBranchHold`'s:
 *  a push that began since the button was drawn sends the name that would go. */
export async function askRename(
  id: string,
  refuse: (branch: string) => boolean,
): Promise<void> {
  const { repoPath } = useUiStore.getState();
  const branch = sessionAt(id)?.workspace.branch;
  if (repoPath === null || branch === undefined) return;
  const isOn = pressOn(id, repoPath);
  const canPress = () =>
    isOn() && sessionAt(id)?.workspace.branch === branch && !refuse(branch);
  if (canPress())
    await openAgentDialog(
      { kind: "rename", id, repoPath, branch },
      null,
      canPress,
    );
}
