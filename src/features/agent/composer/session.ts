// The part of an open session the composer reads.
import { useRef } from "react";
import type { Snapshot, Turn } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { isPlanReady } from "./state";

const FIELDS = [
  "record",
  "capabilities",
  "requests",
  "takingBack",
  "queue",
  "paused",
  "phase",
  "heldElsewhere",
  "nextTurn",
] as const satisfies (keyof Snapshot)[];

/** `items` is for `hasReadyPlan` alone: it can be behind the conversation. */
export type ComposerSession = Pick<
  Snapshot,
  (typeof FIELDS)[number] | "turns" | "meter"
>;

const isSameTurn = (a: Turn, b: Turn | undefined) =>
  a === b ||
  (b !== undefined &&
    a.id === b.id &&
    a.trigger === b.trigger &&
    a.prompt === b.prompt &&
    a.hidden === b.hidden &&
    a.outcome === b.outcome &&
    isPlanReady(a) === isPlanReady(b));

/** Whether two states of one session draw the same composer. */
export const isSameForComposer = (a: Snapshot, b: Snapshot): boolean =>
  FIELDS.every((field) => a[field] === b[field]) &&
  a.meter?.context === b.meter?.context &&
  a.turns.length === b.turns.length &&
  a.turns.every((one, index) => isSameTurn(one, b.turns[index]));

/** Hands back the same object while only the conversation grows, which it does many times
 *  a second. */
export function useComposerSession(id: string): ComposerSession | undefined {
  const last = useRef<Snapshot | undefined>(undefined);
  return useAgentStore((s) => {
    const before = last.current;
    const now = s.open[id];
    if (before && now && isSameForComposer(before, now)) return before;
    last.current = now;
    return now;
  });
}
