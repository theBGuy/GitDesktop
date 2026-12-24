import type { SessionRecord } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { lenderOf } from "@/features/agent/store/groups";

/** The folder a session works in, which its paths are read from. A kept session's own is
 *  gone. */
export const folderOf = ({
  workspace,
  repoPath,
  kept,
}: Pick<SessionRecord, "workspace" | "repoPath" | "kept">): string =>
  kept ? repoPath : workspace.path || repoPath;

/** The folder a session's agent works in: a side chat, a copy that only reads and an agent
 *  that another one asked have none of their own. "" while the session isn't open. */
export const useWorkFolder = (sessionId: string): string =>
  useAgentStore((s) => {
    const record = s.open[sessionId]?.record;
    if (!record) return "";
    const lender = lenderOf(s.summaries[sessionId] ?? record, s.summaries);
    return folderOf(lender ?? record);
  });

/** Where a container session's agent sees its folder (agent_sandbox.rs mounts it there). */
const CONTAINER_MOUNT = "/workspace";

/** Every folder of the user's that a session's text can spell out: it can speak of its
 *  repository and of its worktree, and still does once that worktree is gone. */
export const ownFoldersOf = ({
  repoPath,
  workspace,
}: Pick<SessionRecord, "workspace" | "repoPath">): string[] =>
  workspace.path ? [repoPath, workspace.path] : [repoPath];

/** Every name that folder goes by in what the agent says, its own first. */
export const namesOf = (
  folder: string,
  { isolation }: Pick<SessionRecord, "isolation">,
): string[] =>
  isolation === "container" ? [folder, CONTAINER_MOUNT] : [folder];
