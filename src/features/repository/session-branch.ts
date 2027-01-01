import { useAgentStore } from "@/features/agent/store";
import type { AgentState } from "@/features/agent/store/types";
import { quotedTitle } from "@/features/agent/words/copy";
import type { Branch } from "@/lib/git/types";

/** The agent session whose mark a branch carries, as the Agent page lists it. */
export interface BranchSession {
  id: string;
  /** `quotedTitle` of the session: cut, in the app's quotes. */
  title: string;
  /** Its folder is gone and it needs the branch to be resumed. False = it has the
   *  branch open in a folder of its own. */
  kept: boolean;
}

type Marked = Pick<Branch, "session">;
type Lookup = (branch: Marked) => BranchSession | null;

const NONE: AgentState["summaries"] = {};
let from = NONE;
let known: ReadonlyMap<string, BranchSession> = new Map();
let lookup: Lookup = () => null;

/** A new function only once a session came, went, or changed its title or `kept`: a
 *  running session reports every step, which moves no branch row. A list that is still
 *  read, or whose read failed, holds nothing. */
function lookupOf({ listState, summaries }: AgentState): Lookup {
  const listed = listState === "ready" ? summaries : NONE;
  if (listed === from) return lookup;
  from = listed;
  const sessions = new Map(
    Object.values(listed).map((s) => [
      s.id,
      { id: s.id, title: quotedTitle(s), kept: s.kept },
    ]),
  );
  const isSame =
    sessions.size === known.size &&
    [...sessions].every(([id, { title, kept }]) => {
      const before = known.get(id);
      return before?.title === title && before.kept === kept;
    });
  if (isSame) return lookup;
  known = sessions;
  lookup = ({ session }) => (session ? (sessions.get(session) ?? null) : null);
  return lookup;
}

/** The lookup from a branch's mark. Null for no mark and for a mark whose session the
 *  list doesn't hold. */
export function useBranchSessions(): Lookup {
  return useAgentStore(lookupOf);
}

/** The same answer read at fire time. */
export function branchSessionNow(branch: Marked): BranchSession | null {
  return lookupOf(useAgentStore.getState())(branch);
}

export const isOpenSession = (session: BranchSession | null): boolean =>
  session?.kept === false;
export const isKeptSession = (session: BranchSession | null): boolean =>
  session?.kept === true;

/** Why `branch` can't be checked out here, or null: an open session has it in a folder
 *  of its own, which no worktree list names. */
export const sessionSwitchHold = (
  branch: string,
  session: BranchSession | null,
): string | null =>
  session !== null && isOpenSession(session)
    ? `${branch} is open in the agent session ${session.title}. Keep that session first, or go on working in it there.`
    : null;

/** The same as the reason on a menu item. */
export const OPEN_SESSION_ITEM_REASON = "open in an agent session";

export const SESSION_CHIP_TEXT = "agent session";
export const sessionChipTitle = (
  branch: string,
  session: BranchSession,
): string =>
  sessionSwitchHold(branch, session) ??
  `The kept agent session ${session.title} works on this branch.`;

/** What deleting a kept session's branch costs. `branch` names it where the prompt is
 *  about others too. */
export const keptSessionDeleteNote = (branch = "this branch"): string =>
  `An agent session you kept works on ${branch}. Without it the session can't be resumed.`;

/** The same for a batch of `total` branches, of which `kept` are kept sessions'; null
 *  for none. */
export function keptSessionsDeleteNote(
  kept: readonly string[],
  total: number,
): string | null {
  if (kept.length === 0) return null;
  if (kept.length === 1)
    return keptSessionDeleteNote(total === 1 ? undefined : kept[0]);
  return `Agent sessions you kept work on ${kept.length} of these branches. Without them those sessions can't be resumed.`;
}
