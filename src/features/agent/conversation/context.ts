import { createContext, use } from "react";

export interface DiffTarget {
  path: string;
  turnId: string;
}

/** What every row needs and no event changes while a turn streams. */
export interface StepScope {
  sessionId: string;
  /** The session's folder. */
  folder: string;
  /** Every name it goes by, which paths are shown from. */
  folders: readonly string[];
  /** Whether one command can be stopped on its own. */
  canStopItem: boolean;
  /** The CLI's sentence on why it can't. */
  stopItemNote?: string;
  /** Why the conversation can't go back, or be copied, now. */
  rewindHold: string | null;
  forkHold: string | null;
  /** The newest turn's changes are being committed now. */
  isCommitting: boolean;
  /** Set for a side chat: the session it was started from. */
  asideOf?: string;
  onViewDiff?: (target: DiffTarget) => void;
  onOpenSubagents?: () => void;
}

export const StepScopeContext = createContext<StepScope | null>(null);

export function useStepScope(): StepScope {
  const scope = use(StepScopeContext);
  if (!scope) throw new Error("A timeline row needs a StepScopeContext.");
  return scope;
}
