/** Characters that show nothing, or make what is around them read in another order. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** The blanks that look like a space and are none: a shell or a file system tells them
 *  apart. */
const BLANK = /[\p{Zs}\u2800]/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
/** A pictograph as it may stand before a joiner, with its colour or skin. */
const DRAWN = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?$/u;
/** Picks the drawing of the character before it, and hides nothing there. */
const EMOJI_STYLE = "\uFE0F";
const JOINER = "\u200D";

/** `path` = one line, like a command in every other way. */
export type VisibleAs = "prose" | "command" | "path";

const codeOf = (char: string) =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

function isHidden(chars: string[], at: number, as: VisibleAs): boolean {
  const char = chars[at];
  if (char === "\n" || char === "\t") return as === "path";
  if (BLANK.test(char)) return char !== " " && as !== "prose";
  if (!UNSEEN.test(char)) return false;
  if (char === EMOJI_STYLE) return !PICTOGRAPH.test(chars[at - 1] ?? "");
  if (char !== JOINER) return true;
  const before = chars.slice(Math.max(at - 2, 0), at).join("");
  return !DRAWN.test(before) || !PICTOGRAPH.test(chars[at + 1] ?? "");
}

/** A text somebody decides on, with every character in it that wouldn't show as its
 *  code. */
export function Visible({
  text,
  as = "prose",
}: {
  text: string;
  as?: VisibleAs;
}) {
  const chars = [...text.replaceAll("\r\n", "\n")];
  const parts: { text: string; isCode: boolean }[] = [];
  chars.forEach((char, index) => {
    const isCode = isHidden(chars, index, as);
    const last = parts.at(-1);
    if (last && !isCode && !last.isCode) last.text += char;
    else parts.push({ text: isCode ? codeOf(char) : char, isCode });
  });
  return parts.map((part, index) =>
    part.isCode ? (
      <span
        key={index}
        className="mx-px border border-warning px-0.5 text-[10px] text-warning"
      >
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}
