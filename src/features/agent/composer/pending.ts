// What a box holds beside its draft, by draft key. It outlives the composer, so switching
// to another session and back loses none of it.
import { create } from "zustand";
import type { Queued } from "@/features/agent/contract";
import type { DraftKey } from "@/features/agent/store";
import type { RemoteLens } from "@/lib/git/types";

/** A file or a reference on its way into a draft, drawn as a chip. */
export interface Waiting {
  id: string;
  label: string;
  /** An issue or a pull request: the repository it is of. */
  lens?: RemoteLens;
  /** A pull request whose commits are fetched, for a start from them. */
  fetches?: boolean;
}

/** What the user picked the empty box for: an open request, or a message as long as one of
 *  the requests that were open then still is. */
export type Aim = { request: string } | { request: null; whileOpen: string[] };

interface BoxState {
  files: Waiting[];
  references: Waiting[];
  /** The line under the box. */
  notice: string | null;
  /** The reason a press was refused, in that line until the reason is gone. */
  held: string | null;
  /** Null = nothing was picked. */
  aim: Aim | null;
  /** On a session's own key: an earlier prompt stands in the box. */
  recalling: boolean;
  /** The text whose press only warned, and of what: another press sends it. */
  warned: { text: string; of: string[] } | null;
  /** On a session's own key: "going" = it gets its folder and the box's message waits;
   *  "landing" = it has it, and its change of access isn't here yet. */
  moving: "going" | "landing" | null;
  /** On a session's own key: the queued message in the box, and whether it is saved now. */
  editing: Queued | null;
  saving: boolean;
}

const NOTHING: BoxState = Object.freeze({
  files: [],
  references: [],
  notice: null,
  held: null,
  aim: null,
  recalling: false,
  warned: null,
  moving: null,
  editing: null,
  saving: false,
});

export const useBoxes = create<Record<DraftKey, BoxState>>()(() => ({}));

export const boxAt = (key: DraftKey): BoxState =>
  useBoxes.getState()[key] ?? NOTHING;

export const patchBox = (key: DraftKey, patch: Partial<BoxState>) =>
  useBoxes.setState((all) => ({
    [key]: { ...(all[key] ?? NOTHING), ...patch },
  }));

export const useBoxState = (key: DraftKey): BoxState =>
  useBoxes((all) => all[key] ?? NOTHING);

export function say(key: DraftKey, notice: string | null) {
  const box = boxAt(key);
  if (box.notice !== notice || box.held !== null)
    patchBox(key, { notice, held: null });
}

/** Says what a press on `text` has to say first, unless one said it all before. True = it was
 *  said now, and nothing goes out. */
export function warns(
  key: DraftKey,
  text: string,
  warnings: (string | null)[],
): boolean {
  const { warned } = boxAt(key);
  const heard = warned?.text === text ? warned.of : [];
  const now = warnings.filter((one) => one !== null);
  if (now.every((one) => heard.includes(one))) return false;
  say(key, now.join(" "));
  patchBox(key, { warned: { text, of: [...heard, ...now] } });
  return true;
}

/** That warning is about something else by now, and counts as not said. */
export function unwarn(key: DraftKey, warning: string) {
  const { warned } = boxAt(key);
  if (warned)
    patchBox(key, {
      warned: { ...warned, of: warned.of.filter((one) => one !== warning) },
    });
}

/** Says why a press did nothing. */
export const sayHold = (key: DraftKey, held: string) =>
  patchBox(key, { notice: null, held });

/** What was in the box went away, and with it all that was said and awaited about it. */
export const forgetBox = (key: DraftKey) =>
  patchBox(key, {
    files: [],
    references: [],
    notice: null,
    held: null,
    aim: null,
    warned: null,
  });

/** The same for what the box refers to, when other work takes its place. */
export const forgetReferences = (key: DraftKey) =>
  patchBox(key, { references: [], notice: null, held: null });

/** Nothing is picked for that request any more. */
export function endAim(key: DraftKey, requestId: string) {
  if (boxAt(key).aim?.request === requestId) patchBox(key, { aim: null });
}

interface Takes {
  /** The text for a request that is picked on its card. */
  answer: (requestId: string) => void;
  /** An unsent text, by its row. Null = the one that is in the box already. */
  row: (rowId: string | null) => void;
}
const boxes = new Map<DraftKey, Takes>();

/** What the box on screen for `key` takes from outside it. Returns how to take it back. */
export function takeFromOutside(key: DraftKey, take: Takes): () => void {
  boxes.set(key, take);
  return () => {
    if (boxes.get(key) === take) boxes.delete(key);
  };
}

export const answerBelow = (key: DraftKey, requestId: string) =>
  boxes.get(key)?.answer(requestId);

export const editInBox = (key: DraftKey, rowId: string | null) =>
  boxes.get(key)?.row(rowId);

type Kind = "files" | "references";

export function startWaiting(key: DraftKey, kind: Kind, one: Waiting) {
  patchBox(key, { [kind]: [...boxAt(key)[kind], one] });
}

export const isWaiting = (key: DraftKey, kind: Kind, id: string): boolean =>
  boxAt(key)[kind].some((one) => one.id === id);

/** Resolves once it waits no more, however that came about. */
export function untilOff(key: DraftKey, kind: Kind, id: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = useBoxes.subscribe(() => {
      if (isWaiting(key, kind, id)) return;
      stop();
      resolve();
    });
  });
}

/** False = it was taken off the draft meanwhile. */
export function stopWaiting(key: DraftKey, kind: Kind, id: string): boolean {
  const all = boxAt(key)[kind];
  const left = all.filter((one) => one.id !== id);
  if (left.length === all.length) return false;
  patchBox(key, { [kind]: left });
  return true;
}
