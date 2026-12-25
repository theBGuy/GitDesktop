// A command's output as the page can show it: without its escape codes, and only its end
// while it is long.

export const TAIL_LINES = 200;
export const TAIL_CHARS = 16 * 1024;
/** Read back from the end before the codes come out, which take room of their own. */
const RAW_CHARS = 4 * TAIL_CHARS;

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const SPACE = 32;
const DEL = 127;

const ESCAPES = new RegExp(
  [
    // A window title or a link, up to its terminator.
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\|$)`,
    // Colors and cursor moves; one that is still arriving has no last letter yet.
    `${ESC}\\[[0-?]*[ -/]*(?:[@-~]|$)`,
    `${ESC}[ -/]*[0-~]?`,
  ].join("|"),
  "g",
);

const isText = (char: string) => {
  const code = char.charCodeAt(0);
  return char === "\t" || (code >= SPACE && code !== DEL);
};

/** A progress bar draws its line again after a carriage return: the last state counts. */
function lastDrawn(line: string): string {
  const drawn = line.replace(/\r+$/, "");
  const text = drawn.slice(drawn.lastIndexOf("\r") + 1);
  return [...text].every(isText) ? text : [...text].filter(isText).join("");
}

export const plainOutput = (raw: string): string =>
  raw
    .replace(ESCAPES, "")
    .split("\n")
    .map(lastDrawn)
    .join("\n")
    .replace(/\n+$/, "");

export interface Tail {
  text: string;
  /** What was left out before `text`; null = nothing. */
  cut: "lines" | "size" | null;
}

export function outputTail(raw: string): Tail {
  const isLong = raw.length > RAW_CHARS;
  const back = Math.max(raw.length - RAW_CHARS, 0);
  // From a line's start, so no code is cut in half, unless one line fills all of it.
  const next = raw.indexOf("\n", back) + 1;
  const from = isLong && next < raw.length ? Math.max(back, next) : back;
  const lines = plainOutput(raw.slice(from)).split("\n");
  const text = lines.slice(-TAIL_LINES).join("\n");
  if (text.length > TAIL_CHARS)
    return { text: text.slice(-TAIL_CHARS), cut: "size" };
  if (lines.length > TAIL_LINES) return { text, cut: "lines" };
  return { text, cut: isLong ? "size" : null };
}
