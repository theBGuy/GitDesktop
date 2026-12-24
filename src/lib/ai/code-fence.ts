/** `text` inside a code fence longer than any backtick run in it, so no line of the
 *  text can close the block. */
export function fencedBlock(text: string): string {
  let fence = "```";
  for (const [run] of text.matchAll(/`{3,}/g)) {
    if (run.length >= fence.length) fence = "`".repeat(run.length + 1);
  }
  return `${fence}\n${text}\n${fence}`;
}
