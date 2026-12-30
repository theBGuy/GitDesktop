import { Marked, type MarkedToken, type Token } from "marked";

/** What positions count: the index of an element among all matches, in document
 *  order. They mirror the walk below; guide-outline.test.tsx compares the two. */
export const GUIDE_HEADING_SELECTOR = "h2, h3";
export const GUIDE_BLOCK_SELECTOR = "p, li, pre";

/** Its index in {@link GuidePageText.headings} is its position. */
export interface GuideHeading {
  level: 2 | 3;
  text: string;
}

export interface GuideBlock {
  /** Index among the {@link GUIDE_BLOCK_SELECTOR} matches. */
  position: number;
  /** Index into the headings of the nearest one above; -1 before the first. */
  heading: number;
  /** Text of the bold run the block starts with, else null. */
  lead: string | null;
  /** The block's own text, lead included. */
  text: string;
}

export interface GuidePageText {
  /** The first level 1 heading's text; "" without one. */
  title: string;
  headings: GuideHeading[];
  blocks: GuideBlock[];
}

/** A heading in the outline, by its index, with the level 3 ones nested in it. */
export interface GuideOutlineItem {
  heading: number;
  under: number[];
}

/** The outline's nesting: a level 3 heading goes under the level 2 one before
 *  it, and stands alone without one. */
export function nestHeadings(headings: GuideHeading[]): GuideOutlineItem[] {
  const items: GuideOutlineItem[] = [];
  for (const [heading, { level }] of headings.entries()) {
    const above = items.at(-1);
    if (level === 3 && above && headings[above.heading].level === 2)
      above.under.push(heading);
    else items.push({ heading, under: [] });
  }
  return items;
}

/** The option `<Markdown>` parses with, so both split a body into the same blocks. */
const marked = new Marked({ gfm: true });

const plain = (s: string) => s.replace(/\s+/g, " ").trim();

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** One pass, so an escaped entity (`&amp;lt;`) comes out as the text it shows. */
function decodeEntities(s: string): string {
  return s.replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi,
    (whole, hex, dec, name) => {
      if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : whole;
      const code = hex ? Number.parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

/** The text inline tokens draw. Raw HTML gives none: the sanitizer drops the
 *  tag, and what it wraps arrives as tokens of its own. */
function inlineText(tokens: Token[] | undefined): string {
  let out = "";
  for (const token of (tokens ?? []) as MarkedToken[]) {
    switch (token.type) {
      case "text":
        out += token.tokens
          ? inlineText(token.tokens)
          : decodeEntities(token.text);
        break;
      case "codespan":
      case "escape":
        out += token.text;
        break;
      case "strong":
      case "em":
      case "del":
      case "link":
        out += inlineText(token.tokens);
        break;
      case "br":
        out += " ";
        break;
    }
  }
  return out;
}

function leadOf(tokens: Token[] | undefined): string | null {
  const first = tokens?.find(
    (t) => t.type !== "checkbox" && t.raw.trim() !== "",
  );
  if (first?.type === "text" && first.tokens) return leadOf(first.tokens);
  if (first?.type !== "strong") return null;
  return plain(inlineText(first.tokens)) || null;
}

/** The headings and text blocks of a page, read from the output of `resolveBody`. */
export function readGuidePage(resolvedBody: string): GuidePageText {
  let title: string | null = null;
  let position = 0;
  const headings: GuideHeading[] = [];
  const blocks: GuideBlock[] = [];

  // Every element takes a position; only one with text of its own is a block.
  const addBlock = (text: string, lead: string | null) => {
    const own = plain(text);
    if (own)
      blocks.push({ position, heading: headings.length - 1, lead, text: own });
    position++;
  };

  const walk = (tokens: Token[]) => {
    for (const token of tokens as MarkedToken[]) {
      switch (token.type) {
        case "heading": {
          const text = plain(inlineText(token.tokens));
          if (token.depth === 1) title ??= text;
          else if (token.depth === 2 || token.depth === 3)
            headings.push({ level: token.depth, text });
          break;
        }
        case "paragraph":
          addBlock(inlineText(token.tokens), leadOf(token.tokens));
          break;
        case "code":
          addBlock(token.text, null);
          break;
        case "blockquote":
          walk(token.tokens);
          break;
        case "list":
          for (const item of token.items) {
            // A tight item's direct text is its `text` tokens; a loose one's is
            // in paragraphs, which are blocks of their own.
            const direct = item.tokens.filter((t) => t.type === "text");
            addBlock(
              direct.map((t) => inlineText([t])).join(" "),
              leadOf(item.tokens),
            );
            walk(item.tokens);
          }
          break;
      }
    }
  };

  walk(marked.lexer(resolvedBody));
  return { title: title ?? "", headings, blocks };
}
