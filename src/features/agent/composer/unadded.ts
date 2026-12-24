import { baseName } from "@/features/agent/conversation/paths";
import { lineWords } from "@/features/agent/panel/comments";
import type { Unfinished } from "@/features/agent/store/types";

/** What a press on Send says about line comments that are still being written, and would stay
 *  behind; null when there is none. */
export function unaddedText(unfinished: Unfinished[] = []): string | null {
  const [first, ...others] = unfinished.filter(({ text }) => text.trim());
  if (!first) return null;
  // A change to a comment that is added already has nothing to add.
  const isNew = [first, ...others].every(({ edits }) => edits === undefined);
  const where = `the comment on ${lineWords(first)} of ${baseName(first.path)}`;
  switch (true) {
    case others.length > 0:
      return `${others.length + 1} comments aren't ${isNew ? "added" : "finished"} yet, one of them on ${lineWords(first)} of ${baseName(first.path)}. ${isNew ? "Add" : "Finish"} or cancel them, or send again to leave them out.`;
    case first.edits !== undefined:
      return `Your change to ${where} isn't saved yet. Save it or cancel it, or send again to leave it out.`;
    default:
      return `T${where.slice(1)} isn't added yet. Add it or cancel it, or send again to leave it out.`;
  }
}
