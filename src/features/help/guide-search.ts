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
  /** `heading` is the block's nearest one above, -1 before the first. */
  | { page: string; kind: "block"; position: number; heading: number };

export interface GuideResult {
  title: string;
  /** The page, and the heading the entry sits under; "" when there is nothing to add. */
  context: string;
  /** The text around the match, for a block matched outside its lead. */
  excerpt: string | null;
  target: GuideTarget;
}

interface GuideEntry {
  /** What at least one token has to be in. */
  own: string;
  /** What the other tokens may be in as well. */
  around: string;
  lead: string | null;
  title: string;
  context: string;
  target: GuideTarget;
}

/** `phrase` is `own` in lower case without spaces and hyphens. Made with the
 *  index, since folding every match on each key costs more than the search. */
export type GuideIndex = readonly (GuideEntry & { phrase: string })[];

const unspaced = (text: string) => text.toLowerCase().replace(/[\s-]/g, "");

/** The entries of `pages`, which come in guide order: per page its title, its
 *  headings, then its blocks. */
export function buildGuideIndex(pages: GuideSearchPage[]): GuideIndex {
  const entries = pages.flatMap(({ id, label, text }): GuideEntry[] => {
    const under = (heading: string | null) =>
      heading ? `${label} · ${heading}` : label;
    let section: string | null = null;
    return [
      {
        own: `${label} ${text.title}`,
        around: label,
        lead: null,
        title: label,
        context: text.title === label ? "" : text.title,
        target: { page: id, kind: "title" },
      },
      ...text.headings.map((h, heading): GuideEntry => {
        const parent = h.level === 3 ? section : null;
        if (h.level === 2) section = h.text;
        return {
          own: h.text,
          around: `${parent ?? ""} ${label}`,
          lead: null,
          title: h.text,
          context: under(parent),
          target: { page: id, kind: "heading", heading },
        };
      }),
      ...text.blocks.map((b): GuideEntry => {
        const heading = text.headings[b.heading]?.text ?? null;
        return {
          own: b.text,
          around: `${heading ?? ""} ${label}`,
          lead: b.lead,
          title: b.lead ?? heading ?? label,
          context: b.lead ? under(heading) : heading === null ? "" : label,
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
  return entries.map((entry) => ({ ...entry, phrase: unspaced(entry.own) }));
}

/** Pages, then headings, then blocks matched in their lead, then the others. */
function tierOf(entry: GuideEntry, tokens: string[]): number {
  if (entry.target.kind === "title") return 0;
  if (entry.target.kind === "heading") return 1;
  const { lead } = entry;
  return lead && tokens.some((t) => matchesActionText([t], lead, "")) ? 2 : 3;
}

/** How far an entry's own text is from the query: 0 holds it as one phrase
 *  ("sign in" is in "Sign-in"), 1 holds every token, 2 only some. */
function distanceOf(entry: GuideIndex[number], tokens: string[]): number {
  // A match always has one token in its own text, so one alone tells nothing apart.
  if (tokens.length === 1) return 0;
  if (entry.phrase.includes(tokens.join(""))) return 0;
  return matchesActionText(tokens, entry.own, "") ? 1 : 2;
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
  const tokens = queryTokens(query);
  if (tokens.length === 0) return { total: 0, results: [] };
  const found = index
    .filter(
      (e) =>
        matchesActionText(tokens, e.own, e.around) &&
        tokens.some((t) => matchesActionText([t], e.own, "")),
    )
    .map((entry) => ({
      entry,
      tier: tierOf(entry, tokens),
      distance: distanceOf(entry, tokens),
      away: entry.target.page === openPageId ? 0 : 1,
    }))
    .sort(
      (a, b) => a.tier - b.tier || a.distance - b.distance || a.away - b.away,
    );
  // Only the rows asked for get an excerpt: cutting one is the costly part, and
  // a short query matches most of the guide.
  const results = found.slice(0, limit).map(({ entry }) => ({
    title: entry.title,
    context: entry.context,
    excerpt:
      entry.target.kind === "block"
        ? excerptOf(entry.own, entry.lead?.length ?? 0, tokens)
        : null,
    target: entry.target,
  }));
  return { total: found.length, results };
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

/** The words around the first match that reaches past the lead; null without
 *  one. For a match after the lead they leave the lead out, which is the title. */
function excerptOf(
  text: string,
  leadLength: number,
  tokens: string[],
): string | null {
  const hit = matchRanges(text, tokens).find(([, end]) => end > leadLength);
  if (!hit) return null;
  const [hitStart, hitEnd] = hit;
  let first = 0;
  if (leadLength > 0 && hitStart >= leadLength) {
    const space = text.indexOf(" ", leadLength);
    first = space !== -1 && space < hitStart ? space : leadLength;
  }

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
