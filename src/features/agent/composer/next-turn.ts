// Which changes of a session wait for its next turn, by session id. It outlives the composer:
// a row that forgot it would name a level the running turn isn't at.
import { create } from "zustand";
import type {
  ConfigureResult,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import type { ConfigurePatch } from "@/features/agent/store";

type Session = Pick<Snapshot, "record" | "turns">;

interface Noted {
  /** What waits. Meant to be said too long rather than too short. Known to end too early: the
   *  tool servers, and what came into force while a message of ours waited. */
  fields: string[];
  /** The newest of `isFirstWith` when it was noted. */
  turn: string | undefined;
  /** What was changed at once since that turn began: its record holds only its start. */
  now: Record<string, unknown>;
  /** A change since then may be in force in part, so nothing says what the turn has. */
  unsure: boolean;
}

const useNoted = create<Record<string, Noted>>()(() => ({}));
const NONE: string[] = [];

/** A turn the agent begins itself goes on with the settings before the change, and one that
 *  is hidden never ran or was taken back. */
const isFirstWith = (turn: Turn) => turn.trigger !== "agent" && !turn.hidden;

/** Where the newest turn is that can have what waited before it. One of ours that stands
 *  behind a running turn of the agent's own hasn't begun. */
function newestAt(turns: Turn[]) {
  const own = turns.findIndex(
    (turn) => turn.trigger === "agent" && !turn.hidden && !turn.outcome,
  );
  return (own < 0 ? turns : turns.slice(0, own)).findLastIndex(isFirstWith);
}

/** A turn starts with what the session's record holds, unless its message was sent before the
 *  pick, which still waits then if the two differ. After a pick and its way back they don't.
 *  No turn records its tool servers, so for them the next turn counts whatever it has. */
function waitingAt(noted: Noted | undefined, { record, turns }: Session) {
  if (!noted) return NONE;
  const at = newestAt(turns);
  if (at <= turns.findIndex(({ id }) => id === noted.turn)) return noted.fields;
  const has: Record<string, unknown> = { ...turns[at] };
  const next: Record<string, unknown> = { ...record };
  return noted.fields.filter(
    (one) => one !== "mcpServers" && has[one] !== next[one],
  );
}

export function useNextTurn(sessionId: string, session: Session | undefined) {
  const noted = useNoted((all) => all[sessionId]);
  return session ? waitingAt(noted, session) : NONE;
}

/** Notes what a change came to. `session` = as it is when the answer is there. */
export function noteNextTurn(
  sessionId: string,
  session: Session,
  patch: ConfigurePatch,
  { now, nextTurn, unsure = false }: ConfigureResult,
) {
  const { turns } = session;
  const at = newestAt(turns);
  const turn = at < 0 ? undefined : turns[at];
  /** The record of the agent's own turn can already hold what waits. */
  const isNewest = at === turns.length - 1;
  const changed: Record<string, unknown> = { ...patch };
  const next: Record<string, unknown> = { ...session.record };
  /** Picked over since: what the turn has now isn't what the next one gets. */
  const isOld = (one: string) => next[one] !== changed[one];
  useNoted.setState((all) => {
    const before = all[sessionId];
    const since = before?.turn === turn?.id ? before : undefined;
    const has: Record<string, unknown> = { ...turn, ...since?.now };
    // An answer about an old value can be from before the newest turn.
    const isUnsure = unsure || since?.unsure === true || now.some(isOld);
    const isKnown = isNewest && !isUnsure;
    return {
      [sessionId]: {
        turn: turn?.id,
        now: {
          ...since?.now,
          ...Object.fromEntries(now.map((one) => [one, changed[one]])),
        },
        unsure: isUnsure,
        fields: [
          ...waitingAt(before, session).filter(
            (one) => !(one in changed) || isOld(one),
          ),
          ...now.filter(isOld),
          // What the running turn has already waits for nothing.
          ...nextTurn.filter((one) => !isKnown || changed[one] !== has[one]),
        ],
      },
    };
  });
}

export const forgetNextTurnForTests = () => useNoted.setState({}, true);
