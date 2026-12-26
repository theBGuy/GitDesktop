// The ways into the Agent tab from the rest of the app.
import { toast } from "sonner";
import { create } from "zustand";
import { SESSION_FOLDER_GONE, SESSION_GONE } from "@/features/agent/words/copy";
import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { type UiState, useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { bringForward } from "./front";
import {
  ensureWatching,
  newDraftKey,
  seedNewDraft,
  selectIn,
  useAgentStore,
} from "./index";
import { endScheduledLine } from "./schedules";
import type { DraftContext, DraftSeed, StartChoices } from "./types";

type Landing = Pick<
  Parameters<UiState["openAgentTab"]>[0],
  "carryHistory" | "stillValid" | "departure" | "place" | "onApplied"
>;

/** False = the caller's `stillValid` refused it at once. */
function showAgentTab(repoPath: string, landing: Landing = {}): boolean {
  const ui = useUiStore.getState();
  if (ui.repoPath === repoPath && ui.view === "repo") {
    if (landing.stillValid?.(ui.interactionEpoch) === false) return false;
    ui.setRepoTab("agent");
    landing.onApplied?.();
    return true;
  }
  const repoName =
    ui.repoPath === repoPath ? ui.repoName : repoNameFromPath(repoPath);
  ui.openAgentTab({
    ...landing,
    repoPath,
    repoName: repoName ?? repoNameFromPath(repoPath),
  });
  return true;
}

/** The new-session box that waits for the focus. `AgentScreen` puts it there once the box
 *  is on screen, and clears this. */
export const useBoxRequest = create<{ box: { repoPath: string } | null }>(
  () => ({ box: null }),
);
const endBoxRequest = () => useBoxRequest.setState({ box: null });
// Whoever goes elsewhere first no longer waits for it.
useAgentStore.subscribe(({ activeId }) => {
  if (activeId !== null && useBoxRequest.getState().box) endBoxRequest();
});
useUiStore.subscribe(({ repoPath, repoTab, view }) => {
  const { box } = useBoxRequest.getState();
  if (!box) return;
  if (repoPath !== box.repoPath || repoTab !== "agent" || view !== "repo")
    endBoxRequest();
});

/** Shows a repository's new-session composer. A seed fills it, and joins as context what
 *  the user typed there already. */
export function openNewSession(repoPath: string, seed: DraftSeed = {}): void {
  void ensureWatching();
  endScheduledLine();
  seedNewDraft(repoPath, seed);
  selectIn(repoPath, null);
  // Another repository, and unsaved settings, can hold the landing or keep it away.
  showAgentTab(repoPath, {
    onApplied: () => useBoxRequest.setState({ box: { repoPath } }),
  });
}

export type IssueWork = "plan" | "solve";

const SOLVE_TEXT = "Investigate this issue and fix it.";

/** Whether the new-session box holds something the user wrote or put there. */
function isFilled(repoPath: string): boolean {
  const draft = useAgentStore.getState().drafts[newDraftKey(repoPath)];
  return (
    draft !== undefined &&
    ((draft.text.trim() !== "" && draft.text !== draft.seedText) ||
      draft.attachments.length + draft.comments.length > 0)
  );
}

/** Opens the composer on an issue. Nothing starts: the user reads it and presses Start.
 *  The sentence is only a suggestion, so it stays away from a box the user filled. */
export function openOnIssue(
  repoPath: string,
  issue: Pick<DraftContext, "title" | "body" | "lens"> & { ref?: string },
  work: IssueWork,
): void {
  const block: DraftContext = { type: "issue", ...issue };
  openNewSession(repoPath, {
    context: [block],
    text: work === "solve" && !isFilled(repoPath) ? SOLVE_TEXT : undefined,
    start: { access: work === "solve" ? "edit" : "plan" },
  });
}

/** Opens the composer on a plan, with `start` picked. Nothing starts here either. */
export function openOnPlan(
  repoPath: string,
  { title, body }: { title: string; body: string },
  start: Partial<StartChoices>,
): void {
  openNewSession(repoPath, {
    // Sent whole and as part of the message: a quote is cut, and is no instruction.
    context: [{ type: "answer", title: `Plan: ${title}`, body }],
    text: isFilled(repoPath) ? undefined : `Carry out the plan “${title}”.`,
    start: {
      access: "edit",
      // Picked for other work.
      permission: undefined,
      compareWith: undefined,
      when: undefined,
      ...start,
    },
  });
}

/** How long the backend's first word on the import may take, once the list is here. */
const IMPORT_WORD_MS = 1000;

/** Waits for a session the list doesn't hold while older ones may still come over. Answers
 *  whether it had to. */
async function untilBroughtOver(id: string): Promise<boolean> {
  const { getState, subscribe } = useAgentStore;
  const isDecided = () => {
    const { summaries, listState, importState } = getState();
    return (
      id in summaries ||
      listState === "failed" ||
      importState?.running === false
    );
  };
  if (isDecided()) return false;
  await new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    const stop = subscribe(() => {
      if (isDecided()) end();
    });
    const timer = setTimeout(() => {
      if (getState().importState === null) end();
    }, IMPORT_WORD_MS);
  });
  return true;
}

const isSameFolder = (a: string, b: string) => normPath(a) === normPath(b);

/** Whether `path` itself is still a repository; git also answers for a folder above.
 *  Rejects when git couldn't tell. */
async function isStillThere(path: string): Promise<boolean> {
  try {
    const { root } = await validateRepo(path);
    return isSameFolder(root, path);
  } catch (error) {
    if (isAppError(error) && error.kind === "notARepo") return false;
    throw error;
  }
}

interface Origin {
  /** A checkout of the session's repository known to be there: when the session's own is
   *  gone, the tab opens in it with no session. Null = none is known, so nothing opens
   *  then. Absent = the session's own isn't checked. */
  folder?: string | null;
  /** Adds a tab for the session's folder first; false = nothing opens. */
  addTab?: (repoPath: string) => Promise<boolean>;
  /** Whether something newer took the caller's place, besides a move of the user's. */
  superseded?: () => boolean;
}

/** Shows one session, in its own repository. False = the session can't be shown, which it
 *  says, the landing was refused, or the user went elsewhere while it waited; true = the
 *  tab was asked for it, and selects it once the landing applied. The caller's
 *  `onApplied` runs only when it was selected. */
export async function openSession(
  id: string,
  { folder, addTab, superseded, ...landing }: Landing & Origin = {},
): Promise<boolean> {
  const { interactionEpoch } = useUiStore.getState();
  const loading = useAgentStore.getState().listState !== "ready";
  const hasMoved = () =>
    useUiStore.getState().interactionEpoch !== interactionEpoch ||
    superseded?.() === true;
  await ensureWatching();
  const waited = await untilBroughtOver(id);
  if (waited && hasMoved()) return false;
  const { summaries, listState, listError } = useAgentStore.getState();
  const summary = summaries[id];
  if (!summary) {
    if (listState === "failed") toastError(listError);
    else toast.error(SESSION_GONE);
    return false;
  }
  if (loading && hasMoved()) return false;
  const { repoPath } = summary;
  const isKnownThere =
    folder === undefined || (folder !== null && isSameFolder(folder, repoPath));
  if (!isKnownThere) {
    let isThere: boolean;
    try {
      isThere = await isStillThere(repoPath);
    } catch (error) {
      if (!hasMoved()) toastError(error);
      return false;
    }
    if (hasMoved()) return false;
    if (!isThere) {
      const sayGone = () =>
        toast.error(SESSION_FOLDER_GONE, { description: repoPath });
      if (folder === null) sayGone();
      else
        showAgentTab(folder, {
          ...landing,
          onApplied: () => {
            selectIn(folder, null);
            sayGone();
          },
        });
      return false;
    }
  }
  if (addTab && (!(await addTab(repoPath)) || hasMoved())) return false;
  return showAgentTab(repoPath, {
    ...landing,
    onApplied: () => {
      if (!(id in useAgentStore.getState().summaries)) {
        toast.error(SESSION_GONE);
        return;
      }
      bringForward(id);
      selectIn(repoPath, id);
      landing.onApplied?.();
    },
  });
}
