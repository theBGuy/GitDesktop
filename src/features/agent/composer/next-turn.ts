// Which changes of a session wait for its next turn, by session id. It outlives the composer:
// a row that forgot it would name a level the running turn isn't at.
import { create } from "zustand";
import type { ConfigureResult } from "@/features/agent/contract";
import type { ConfigurePatch } from "@/features/agent/store";

interface Waiting {
  fields: string[];
  /** The turn it was said in. With another one it is over. */
  turn: string | undefined;
}

const useWaiting = create<Record<string, Waiting>>()(() => ({}));
const NONE: string[] = [];

const fieldsAt = (waiting: Waiting | undefined, turn: string | undefined) =>
  waiting?.turn === turn ? (waiting?.fields ?? NONE) : NONE;

export const useNextTurn = (
  sessionId: string,
  turn: string | undefined,
): string[] => useWaiting((all) => fieldsAt(all[sessionId], turn));

/** Notes what a change came to. `running` = the turn it was sent in. */
export function noteNextTurn(
  sessionId: string,
  running: { id: string } | undefined,
  patch: ConfigurePatch,
  { nextTurn }: ConfigureResult,
) {
  const turn = running?.id;
  const has: Record<string, unknown> = { ...running };
  const changed: Record<string, unknown> = { ...patch };
  useWaiting.setState((all) => ({
    [sessionId]: {
      turn,
      fields: [
        ...fieldsAt(all[sessionId], turn).filter((one) => !(one in changed)),
        // What the running turn has already waits for nothing.
        ...nextTurn.filter((one) => changed[one] !== has[one]),
      ],
    },
  }));
}

export const forgetNextTurnForTests = () => useWaiting.setState({}, true);
