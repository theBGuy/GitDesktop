import { matchesActionText, queryTokens } from "@/lib/hotkeys/search";
import type { GuidePageText } from "./guide-outline";

/** One visible page, its text read from the resolved body. */
export interface GuideSearchPage {
  id: string;
  label: string;
  text: GuidePageText;
}

/** Where a result lands: positions as guide-outline.ts counts them. */
export type GuideTarget =
  | { page: string; kind: "title" }
  | { page: string; kind: "heading"; heading: number }
  /** `heading` is the block's nearest one above, -1 before the first. `words`
   *  are the query's, some of which only that heading or the page may hold. */
  | {
      page: string;
      kind: "block";
      position: number;
      heading: number;
      words: string[];
    };

export interface GuideResult {
  title: string;
  /** The page, and the headings the entry sits under; "" when there is nothing to add. */
  context: string;
  /** A block's text around the match it opens at. A match in its lead opens at
   *  the block's top, so then what follows the lead; null when nothing does. */
  excerpt: string | null;
  target: GuideTarget;
}

interface GuideEntry {
  /** What at least one token has to be in. A page has two, its label and its
   *  title: words may be spread over both, a phrase has to be inside one. */
  own: string[];
  /** What the other tokens may be in as well. */
  around: string;
  lead: string | null;
  title: string;
  context: string;
  target:
    | Exclude<GuideTarget, { kind: "block" }>
    | Omit<Extract<GuideTarget, { kind: "block" }>, "words">;
}

export type GuideIndex = readonly GuideEntry[];

/** The entries of `pages`, which come in guide order: per page its title, its
 *  headings, then its blocks. */
export function buildGuideIndex(pages: GuideSearchPage[]): GuideIndex {
  return pages.flatMap(({ id, label, text }): GuideEntry[] => {
    const under = (path: string[]) => [label, ...path].join(" · ");
    // Each heading's text, after that of the level 2 heading it sits under.
    let section: string[] = [];
    const paths = text.headings.map((h) => {
      if (h.level === 3) return [...section, h.text];
      section = [h.text];
      return section;
    });
    return [
      {
        own: [label, text.title],
        around: label,
        lead: null,
        title: label,
        context: text.title === label ? "" : text.title,
        target: { page: id, kind: "title" },
      },
      ...text.headings.map((h, heading): GuideEntry => {
        const parents = paths[heading].slice(0, -1);
        return {
          own: [h.text],
          around: [...parents, label].join(" "),
          lead: null,
          title: h.text,
          context: under(parents),
          target: { page: id, kind: "heading", heading },
        };
      }),
      ...text.blocks.map((b): GuideEntry => {
        const path = paths[b.heading] ?? [];
        // Without a lead the nearest heading, else the page, is the title.
        const above = b.lead ? path : path.slice(0, -1);
        return {
          own: [b.text],
          around: [...path, label].join(" "),
          lead: b.lead,
          title: b.lead ?? path.at(-1) ?? label,
          context: b.lead || path.length > 0 ? under(above) : "",
          target: {
            page: id,
            kind: "block",
            position: b.position,
            heading: b.heading,
          },
        };
      }),
    ];
  });
}

const TIER: Record<GuideTarget["kind"], number> = {
  title: 0,
  heading: 1,
  block: 2,
};

/** The longest query searched for, in UTF-16 units. One of some 1,500 words makes
 *  a phrase pattern too large for the engine, which then throws. */
export const GUIDE_QUERY_LIMIT = 200;

/** The words searched for, and so the ones to mark. */
export const guideTokens = (query: string) =>
  queryTokens(query.slice(0, GUIDE_QUERY_LIMIT));

/** `tokens` in a row: only white space and hyphens between two, and inside one
 *  only hyphens, which `queryTokens` dropped. "Sign-in" holds "sign in"; "pull
 *  request stack" doesn't hold "pull requests". */
export function phrasePattern(tokens: string[]): RegExp {
  const words = tokens.map((token) =>
    Array.from(token, (c) => c.replace(/[\\^$.*+?()[\]{}|]/, "\\$&")).join(
      "-*",
    ),
  );
  return new RegExp(words.join("[\\s-]+"), "iu");
}

/** How far an entry is from the query: 0 holds it as one phrase, 1 holds every
 *  token, 2 only some. A lead that holds a token counts with the headings over
 *  it, since the three together are the row's title and path. */
function distanceOf(
  { own, lead, around }: GuideEntry,
  tokens: string[],
  phrase: RegExp,
  inLead: boolean,
): number {
  // A match always has one token in its own text, so one alone tells nothing apart.
  if (tokens.length === 1 || own.some((s) => phrase.test(s))) return 0;
  return matchesActionText(tokens, own.join(" "), "") ||
    (inLead && matchesActionText(tokens, lead ?? "", around))
    ? 1
    : 2;
}

/**
 * The `limit` best matches, best first, and how many there are in all. A match
 * has all the query's tokens in the entry and what it sits under, and at least
 * one in the entry's own text; a query with no token finds nothing.
 */
export function searchGuide(
  index: GuideIndex,
  query: string,
  openPageId: string,
  limit: number,
): { total: number; results: GuideResult[] } {
  const tokens = guideTokens(query);
  if (tokens.length === 0) return { total: 0, results: [] };
  const phrase = phrasePattern(tokens);
  const found = index
    .filter(({ own, around }) => {
      const text = own.join(" ");
      return (
        matchesActionText(tokens, text, around) &&
        tokens.some((t) => matchesActionText([t], text, ""))
      );
    })
    .map((entry) => {
      const { lead, target } = entry;
      const inLead = tokens.some((t) => matchesActionText([t], lead ?? "", ""));
      return {
        entry,
        tier: TIER[target.kind],
        distance: distanceOf(entry, tokens, phrase, inLead),
        // Below the distance: a short word is in many leads by chance.
        offLead: inLead ? 0 : 1,
        away: target.page === openPageId ? 0 : 1,
      };
    })
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        a.distance - b.distance ||
        a.offLead - b.offLead ||
        a.away - b.away,
    );
  // Only the rows asked for get an excerpt: cutting one is the costly part, and
  // a short query matches most of the guide.
  const results = found.slice(0, limit).map(({ entry }) => ({
    title: entry.title,
    context: entry.context,
    excerpt:
      entry.target.kind === "block"
        ? excerptOf(entry.own[0], entry.lead?.length ?? 0, tokens)
        : null,
    target:
      entry.target.kind === "block"
        ? { ...entry.target, words: tokens }
        : entry.target,
  }));
  return { total: found.length, results };
}

/** The one match a result stands for, in its row and where it opens: the first
 *  occurrence of the whole phrase, else the furthest of the words' first ones. */
export function matchIn(
  text: string,
  words: string[],
): [start: number, end: number] | null {
  const first = (some: string[]): [number, number] | null => {
    const hit = phrasePattern(some).exec(text);
    return hit && [hit.index, hit.index + hit[0].length];
  };
  const phrase = first(words);
  if (phrase) return phrase;
  let furthest: [number, number] | null = null;
  for (const word of words) {
    const hit = first([word]);
    if (hit && hit[0] >= (furthest?.[0] ?? 0)) furthest = hit;
  }
  return furthest;
}

/** Where `tokens` match in `text`, merged and in order. Hyphens are dropped and
 *  case is folded as `matchesActionText` does, then mapped back to `text`. */
function matchRanges(text: string, tokens: string[]): [number, number][] {
  let folded = "";
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const char of text) {
    const next = at + char.length;
    if (char !== "-") {
      const lower = char.toLowerCase();
      folded += lower;
      for (let i = 0; i < lower.length; i++) {
        from.push(at);
        to.push(next);
      }
    }
    at = next;
  }
  const found: [number, number][] = [];
  for (const token of tokens)
    for (
      let i = folded.indexOf(token);
      token && i !== -1;
      i = folded.indexOf(token, i + 1)
    )
      found.push([from[i], to[i + token.length - 1]]);
  found.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of found) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const EXCERPT_LENGTH = 120;
const EXCERPT_BEFORE = 40;
/** Punctuation that stands apart from the next word; the mark that opens
 *  `.gitignore` or `--force` is that word's own. */
const LOOSE_START = /^[\s\-–—:·,.]*\s/;
/** More than such punctuation. */
const SOME_TEXT = /[^\s\-–—:·,.]/;

/** The words around the match, without the lead, which is the row's title, unless
 *  the match runs from it into the text. For a match inside the lead, the words
 *  right after it; null when there are none. */
function excerptOf(
  text: string,
  leadLength: number,
  tokens: string[],
): string | null {
  let [hitStart, hitEnd] = matchIn(text, tokens) ?? [0, 0];
  if (leadLength > 0 && hitEnd <= leadLength) {
    const after = text.slice(leadLength);
    if (!SOME_TEXT.test(after)) return null;
    hitStart = leadLength + (LOOSE_START.exec(after)?.[0].length ?? 0);
    hitEnd = hitStart;
  }
  const first = hitStart >= leadLength ? leadLength : 0;

  let start = Math.min(hitStart - EXCERPT_BEFORE, text.length - EXCERPT_LENGTH);
  if (start <= first) start = first;
  else {
    const space = text.indexOf(" ", start);
    start =
      space !== -1 && space < hitStart
        ? space + 1
        : Math.max(first, text.lastIndexOf(" ", hitStart) + 1);
  }
  if (start > 0)
    start += LOOSE_START.exec(text.slice(start, hitStart))?.[0].length ?? 0;

  let end = Math.max(start + EXCERPT_LENGTH, hitEnd);
  if (end >= text.length) end = text.length;
  else {
    const space = text.lastIndexOf(" ", end);
    const after = text.indexOf(" ", hitEnd);
    if (space >= hitEnd) end = space;
    else end = after === -1 ? text.length : after;
  }

  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/** `text` split where `tokens` match, for marking; the parts join back to `text`. */
export function markParts(
  text: string,
  tokens: string[],
): { text: string; hit: boolean }[] {
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [start, end] of matchRanges(text, tokens)) {
    if (start > at) parts.push({ text: text.slice(at, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}
