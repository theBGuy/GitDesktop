// The agent's Markdown as plain words, where one line of it stands alone.
import { plainFirstLine } from "@/features/projects/status-summary";

export const plainTitle = (title: string): string =>
  plainFirstLine(title, true) || title;

/** All of a text on one line, up to about `most` characters. */
export function plainText(text: string, most: number): string {
  let plain = "";
  for (const line of text.split("\n")) {
    if (plain.length >= most) break;
    const words = plainFirstLine(line, true);
    if (words) plain += plain ? ` ${words}` : words;
  }
  return plain || text;
}

const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/;
/** The first line of a list, a quote or a table belongs to the rest of it. */
const IN_A_BLOCK = /^\s*(?:[-*+>|]|\d+[.)])(?:\s|$)/;
const MARKS_AROUND = /^[\s`'"]+|[\s`'"]+$/g;
const EMPTY_LINES_FIRST = /^(?:[ \t]*\r?\n)+/;

/** For comparing: the engine takes marks off a title that the text still has. */
const bare = (line: string) =>
  plainTitle(line).replace(MARKS_AROUND, "").replace(/\s+/g, " ");

/** The text without its first line when that is the title over again. A line that goes on in
 *  the next one is no title, and stays. */
export function withoutTitle(markdown: string, title: string): string {
  const text = markdown.replace(EMPTY_LINES_FIRST, "");
  const [first, next = "", ...rest] = text.split("\n");
  if (bare(first) !== bare(title)) return markdown;
  const isHeading = HEADING.test(first);
  const standsAlone = UNDERLINE.test(next) || next.trim() === "";
  if (!isHeading && (IN_A_BLOCK.test(first) || !standsAlone)) return markdown;
  const below = isHeading ? [next, ...rest] : rest;
  return below.join("\n").replace(EMPTY_LINES_FIRST, "");
}
