// Walking back through what the user already sent, like a shell's history.
import type { Turn } from "@/features/agent/contract";
import { typedText } from "@/features/agent/words/goal";

/** The earlier prompt in the box. The draft it covers stays in the store untouched. */
export interface Recall {
  index: number;
  text: string;
}

/** What the user sent, oldest first, those of turns they went back past included. */
export function promptHistory(
  turns: Pick<Turn, "trigger" | "prompt">[],
): string[] {
  const entries: string[] = [];
  for (const { trigger, prompt } of turns) {
    if (trigger !== "user" && trigger !== "queue") continue;
    const text = typedText(prompt);
    if (text.trim() && entries.at(-1) !== text) entries.push(text);
  }
  return entries;
}

export function olderEntry(
  entries: string[],
  at: Recall | null,
): Recall | null {
  const index = at
    ? Math.min(at.index, entries.length) - 1
    : entries.length - 1;
  return index < 0 ? at : { index, text: entries[index] };
}

/** Null = back to the draft. */
export function newerEntry(entries: string[], at: Recall): Recall | null {
  const index = at.index + 1;
  return index < entries.length ? { index, text: entries[index] } : null;
}
