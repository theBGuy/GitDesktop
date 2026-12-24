import { create } from "zustand";
import type { SessionSummary } from "@/features/agent/contract";
import { pathIsDir } from "@/lib/git/api";
import { useAgentStore } from "./index";

/** The worktree folders found missing, by a pane's read or by a press. */
export const useGoneFolders = create<{ paths: ReadonlySet<string> }>()(() => ({
  paths: new Set(),
}));

function noteFolder(path: string, isThere: boolean) {
  const { paths } = useGoneFolders.getState();
  if (paths.has(path) !== isThere) return;
  const next = new Set(paths);
  if (isThere) next.delete(path);
  else next.add(path);
  useGoneFolders.setState({ paths: next });
}

/** Whether a folder is there, told to everything that shows a session of it. */
export async function checkFolder(path: string): Promise<boolean> {
  const isThere = await pathIsDir(path);
  noteFolder(path, isThere);
  return isThere;
}

/** A resume built it again. */
export const folderIsBack = (path: string) => noteFolder(path, true);

/** Whether the worktree of a session that should have one was found missing. */
export const isFolderGone = (
  { workspace, kept }: Pick<SessionSummary, "workspace" | "kept">,
  { paths } = useGoneFolders.getState(),
): boolean =>
  workspace.mode === "worktree" && !kept && paths.has(workspace.path);

/** The same, live. False too while nothing has looked. */
export function useIsFolderGone(id: string): boolean {
  const summary = useAgentStore(
    (s): SessionSummary | undefined => s.summaries[id],
  );
  return useGoneFolders(
    (s) => summary !== undefined && isFolderGone(summary, s),
  );
}
