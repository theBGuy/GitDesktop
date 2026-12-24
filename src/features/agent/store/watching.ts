import type { SessionSummary } from "@/features/agent/contract";
import { useUiStore } from "@/lib/stores/ui";
import type { AgentState } from "./types";

/** The session whose conversation the Agent screen shows: not one that stands behind a
 *  panel. Undefined = there was no screen yet, so the tab alone decides. */
let shown: string | null | undefined;

export const noteConversation = (id: string | null) => {
  shown = id;
};

/**
 * True when the user is actually looking at agent surface `id` right now: the
 * window is focused, the repository view is the screen it shows, the run's repo
 * (`runRepoPath`) is the open one, the **Agent tab** is the visible tab, and `id` is
 * the selected session.
 *
 * Decides whether news of a session still needs a notification, and whether it counts
 * as seen. `document.hasFocus()` alone is window-level, `repoTab` stays "agent" under
 * Settings and the other full screens, and the tab lists only the OPEN repo's runs.
 *
 * `runRepoPath` is the run's REPO, never its worktree (sessions run in per-task
 * worktrees, which never equal the open repo path), compared verbatim like every
 * other repo filter on this surface.
 */
function isWatchingAgentSurface(
  activeId: string | null,
  id: string,
  runRepoPath: string,
): boolean {
  const ui = useUiStore.getState();
  return (
    document.hasFocus() &&
    ui.view === "repo" &&
    ui.repoPath === runRepoPath &&
    ui.repoTab === "agent" &&
    activeId === id
  );
}

/** The same for a session of the Agent tab, which can show a side chat beside the
 *  selected one. */
export const isWatchingSession = (
  { activeId, sideId }: Pick<AgentState, "activeId" | "sideId">,
  { id, repoPath }: Pick<SessionSummary, "id" | "repoPath">,
): boolean =>
  ((shown === undefined || shown === id) &&
    isWatchingAgentSurface(activeId, id, repoPath)) ||
  isWatchingAgentSurface(sideId, id, repoPath);
