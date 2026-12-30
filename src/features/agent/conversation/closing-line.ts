// What of a turn isn't shown. The line an agent ends a goal's answer with is for the engine;
// the strip and the turn's footer say what it means.
import type { Item, Turn } from "@/features/agent/contract";

/** Without what Markdown puts around a line. */
const bare = (line: string) =>
  line.replace(/^[\s*_`>]+/, "").replace(/[\s*_`>]+$/, "");
/** KEEP IN SYNC with `line_of` in the engine's `goal.rs`. */
const CLOSING = /^goal (?:met\.?|(?:not met|blocked)(?:\.?|:.*))$/i;
const isFence = (line: string | undefined) => /^\s*`{3}/.test(line ?? "");

/** The text without its last line, where that is one of the three. */
export function withoutClosing(text: string): string {
  const lines = text.split("\n");
  const at = lines.findLastIndex((line) => bare(line) !== "");
  if (at === -1 || !CLOSING.test(bare(lines[at]))) return text;
  const kept = lines.slice(0, at);
  // It stood in a code block of its own, whose end went with it.
  if (lines.slice(at + 1).some(isFence) && isFence(kept.at(-1))) kept.pop();
  return kept.join("\n").trimEnd();
}

/** Whether the turn worked toward a goal: every message under one carries it. */
const isForGoal = ({ trigger, prompt }: Pick<Turn, "trigger" | "prompt">) =>
  trigger === "goal" || prompt.context.some(({ type }) => type === "goal");

/** The engine empties a text whose words became the plan's or the report's card, and one that the
 *  agent took back. */
const isEmptied = (item: Item) => item.type === "text" && !item.text.trim();

/** A turn's items as they are shown. Those that stay the same are the same objects. */
export function shownItems(turn: Turn): Item[] {
  const items = turn.items.filter((one) => !isEmptied(one));
  if (!isForGoal(turn)) return items;
  const at = items.findLastIndex((one) => one.type === "text" && one.final);
  const answer = items[at];
  if (answer?.type !== "text") return items;
  const text = withoutClosing(answer.text);
  if (text === answer.text) return items;
  return text === ""
    ? items.toSpliced(at, 1)
    : items.with(at, { ...answer, text });
}
