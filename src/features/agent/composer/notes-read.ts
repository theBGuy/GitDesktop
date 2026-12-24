// Which notes of each agent the user has looked at, in every session and across restarts.
import { create } from "zustand";
import type { Agent } from "@/features/agent/contract";

const KEY = "gd-agent-notes-read";
/** A note can hold a number that changes, so old texts would pile up. */
const MAX_PER_AGENT = 40;

type Read = Partial<Record<Agent, string[]>>;

/** Nothing for what can't be read: the notes are then marked once more. */
function stored(): Read {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (typeof value !== "object" || value === null) return {};
    return Object.fromEntries(
      Object.entries(value).map(([agent, texts]) => [
        agent,
        Array.isArray(texts) ? texts.map(String) : [],
      ]),
    );
  } catch {
    return {};
  }
}

const useRead = create<Read>()(stored);
const NONE: string[] = [];

export const useNotesRead = (agent: Agent): string[] =>
  useRead((all) => all[agent] ?? NONE);

export function noteRead(agent: Agent, texts: string[]) {
  const before = useRead.getState()[agent] ?? NONE;
  if (texts.every((one) => before.includes(one))) return;
  // Another window can have added its own.
  const all = [...(stored()[agent] ?? NONE), ...before];
  const next = [...all.filter((one) => !texts.includes(one)), ...texts];
  useRead.setState({ [agent]: [...new Set(next)].slice(-MAX_PER_AGENT) });
  try {
    localStorage.setItem(KEY, JSON.stringify(useRead.getState()));
  } catch {
    // Full or refused: it counts until the page goes.
  }
}

/** Reads the stored ones again, as a new page does. */
export const reloadNotesRead = () => useRead.setState(stored(), true);
