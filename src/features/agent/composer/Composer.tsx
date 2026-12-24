import { newDraftKey } from "@/features/agent/store";
import { NewComposer } from "./NewComposer";
import { SessionComposer } from "./SessionComposer";
import type { StartPull } from "./start-choices";

/** The one message box of the Agent screen. `sessionId` null starts a new session in
 *  `repoPath`. What is typed belongs to the session or the repository, so each has a box
 *  of its own. */
export function Composer({
  repoPath,
  sessionId,
  asideOf,
  onStartFromPull,
}: {
  repoPath: string;
  sessionId: string | null;
  /** The session beside it, for a side chat. */
  asideOf?: string;
  /** Shows "Start from a pull request" and gets the one that was picked. */
  onStartFromPull?: (pull: StartPull) => void;
}) {
  return sessionId === null ? (
    <NewComposer
      key={newDraftKey(repoPath)}
      repoPath={repoPath}
      onStartFromPull={onStartFromPull}
    />
  ) : (
    <SessionComposer
      key={sessionId}
      repoPath={repoPath}
      sessionId={sessionId}
      asideOf={asideOf}
    />
  );
}
