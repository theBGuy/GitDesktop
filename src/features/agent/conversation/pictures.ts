// Keeps an agent's Markdown from loading anything off the network by itself: injected text
// could send data out in an address. Each remote picture becomes a placeholder that
// `items/PictureGate.tsx` turns into a button.
import { Marked, type Token, type Tokens } from "marked";

/** The grammar of the shared Markdown renderer. */
const marked = new Marked({ gfm: true });

export interface Picture {
  url: string;
  host: string;
  alt: string;
}

/** Leads a placeholder's title; random, so no text can write one. */
export const PLACEHOLDER = `gd-picture-${crypto.randomUUID()}-`;

/** What can load something; text without any of it is left alone. */
const MAY_LOAD =
  /!\[|<(?:img|image|source|picture|video|audio|track|input|svg|math|embed|object|iframe|link)\b|background/i;
const LOADER =
  /<(img|image|source|picture|video|audio|track|input|svg|math|embed|object|iframe|link)(?=[\s/>]|$)/gi;
const BACKGROUND = /(["'\s/])background(?=\s*=)/gi;

const HERE = "page.invalid";

/** The host an address reaches, or null when it stays on this page. Tried from both
 *  schemes: `https:x.y` is relative on an https page and a host of its own on any other. */
function remoteHost(url: string): string | null {
  for (const scheme of ["http", "https"]) {
    const base = `${scheme}://${HERE}/`;
    if (!URL.canParse(url, base)) continue;
    const { host, hostname } = new URL(url, base);
    if (hostname && hostname !== HERE) return host;
  }
  return null;
}

/** Reads markup in a document of its own, which loads nothing. */
const inert = (html: string) =>
  new DOMParser().parseFromString(html, "text/html");

/** Where the tag that starts at `from` ends, by the HTML tokenizer's own rules; -1 when it
 *  never does. */
function tagEnd(html: string, from: number): number {
  let at = from + 1;
  const skip = (chars: RegExp) => {
    while (at < html.length && chars.test(html[at])) at++;
  };
  skip(/[^\s/>]/);
  while (at < html.length) {
    skip(/[\s/]/);
    if (html[at] === ">") return at + 1;
    // A leading "=" is part of the name.
    at++;
    skip(/[^\s/>=]/);
    skip(/\s/);
    if (html[at] !== "=") continue;
    at++;
    skip(/\s/);
    const quote = html[at];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, at + 1);
      if (close < 0) return -1;
      at = close + 1;
    } else skip(/[^\s>]/);
  }
  return -1;
}

const firstOf = (srcset: string | null) =>
  srcset?.trim().split(/[\s,]+/)[0] ?? "";

const LOADING_TAGS = "video, audio, embed, object, iframe, link, svg, math";

/** Whether the rendered text would still load something from another host. */
function loadsRemote(text: string, shown: ReadonlySet<string>): boolean {
  const page = inert(marked.parse(text, { async: false }));
  if (page.querySelector(`${LOADING_TAGS}, [background], [srcset]`))
    return true;
  return [...page.querySelectorAll("[src]")].some((node) => {
    const src = node.getAttribute("src") ?? "";
    return remoteHost(src) !== null && !shown.has(src);
  });
}

/** Shown as written: in a code block of its own, where nothing loads or draws. */
function asText(text: string): string {
  const runs = text.match(/`{3,}/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return `\n\n${fence}text\n${text.trimEnd()}\n${fence}\n\n`;
}

function childrenOf(token: Token): Token[] {
  switch (token.type) {
    case "list":
      return (token as Tokens.List).items;
    case "table": {
      const { header, rows } = token as Tokens.Table;
      return [header, ...rows].flat().flatMap(({ tokens }) => tokens);
    }
    default:
      return "tokens" in token && token.tokens ? token.tokens : [];
  }
}

const INDENT = /^[ \t]+/gm;

interface Part {
  child: Token;
  start: number;
  end: number;
}

/** Where each child of `token` stands in `raw`, and the children that can't be found there.
 *  Both sides are compared without their lines' indents: the lexer takes them off before it
 *  reads inside a block, and can add some of its own. The places are in `raw` itself, so
 *  what goes out is what was written. */
function partsOf(token: Token, raw: string): { parts: Part[]; lost: Token[] } {
  // One entry per indent, not per character: a long text can stand in a thousand lists.
  const cuts: { at: number; gone: number }[] = [];
  let gone = 0;
  const flat = raw.replace(INDENT, (indent: string, start: number) => {
    const at = start - gone;
    gone += indent.length;
    cuts.push({ at, gone });
    return "";
  });
  let passed = 0;
  /** The place in `raw` of a place in `flat`. Never ask for one before the last: the cuts
   *  are passed only once. */
  const placeOf = (index: number) => {
    while (passed < cuts.length && cuts[passed].at <= index) passed++;
    return index + (passed > 0 ? cuts[passed - 1].gone : 0);
  };
  const parts: Part[] = [];
  const lost: Token[] = [];
  let read = 0;
  for (const child of childrenOf(token)) {
    const part = child.raw.replace(INDENT, "");
    if (!part) continue;
    const hit = flat.indexOf(part, read);
    if (hit < 0) {
      lost.push(child);
      continue;
    }
    read = hit + part.length;
    const start = placeOf(hit);
    parts.push({ child, start, end: placeOf(read - 1) + 1 });
  }
  return { parts, lost };
}

/** `text` with a placeholder for each remote picture that isn't in `shown` (by address),
 *  and those pictures in the order of their numbers. */
export function gatePictures(
  text: string,
  shown: ReadonlySet<string>,
): { text: string; pictures: Picture[] } {
  const pictures: Picture[] = [];
  if (!MAY_LOAD.test(text)) return { text, pictures };

  /** The picture as it may stand in the text; `written` = the way it came. */
  const picture = (img: Element | null, written: string): string => {
    if (!img) return "";
    const set = img.getAttribute("srcset");
    const url = img.getAttribute("src") ?? firstOf(set);
    const host = remoteHost(url);
    if (host !== null && !shown.has(url)) {
      const alt = img.getAttribute("alt")?.trim() ?? "";
      pictures.push({ url, host, alt });
      return `<span title="${PLACEHOLDER}${pictures.length - 1}">picture</span>`;
    }
    if (set === null) return written;
    // The other sizes can come from hosts nobody was asked about.
    img.removeAttribute("srcset");
    img.setAttribute("src", url);
    return img.outerHTML;
  };

  const media = (node: Element | null): string => {
    const url = node?.getAttribute("src");
    const host = url ? remoteHost(url) : null;
    if (!url || host === null) return "";
    const link = document.implementation
      .createHTMLDocument()
      .createElement("a");
    link.setAttribute("href", url);
    link.textContent = `Media from ${host}`;
    return link.outerHTML;
  };

  const markup = (html: string): string => {
    let out = "";
    let from = 0;
    for (const hit of html.matchAll(LOADER)) {
      // Inside a tag that is dealt with already.
      if (hit.index < from) continue;
      const end = tagEnd(html, hit.index);
      const tag = end < 0 ? "" : html.slice(hit.index, end);
      const name = hit[1].toLowerCase();
      out += html.slice(from, hit.index);
      from = end < 0 ? html.length : end;
      if (name === "img" || name === "image")
        out += picture(inert(tag).querySelector("img"), tag);
      else if (name === "video" || name === "audio" || name === "source")
        out += media(inert(tag).querySelector(name));
    }
    return (out + html.slice(from)).replace(BACKGROUND, "$1data-background");
  };

  /** `raw` is the token's text as it was written, indent included: without it a line could
   *  become a list or a heading. Null when a changed part can't be found there: a quote
   *  takes its marks off the lines inside it. */
  const rewrite = (token: Token, raw: string): string | null => {
    switch (token.type) {
      case "html":
        return markup(raw);
      case "image":
        return picture(
          inert(
            marked.parser([
              { type: "paragraph", raw, text: raw, tokens: [token] },
            ]),
          ).querySelector("img"),
          raw,
        );
      // A diagram asks for nothing its source names (markdown-mermaid-engine.ts).
      case "code":
        return raw;
    }
    // All places first: what the search holds is gone before the next level starts.
    const { parts, lost } = partsOf(token, raw);
    for (const child of lost) {
      if (rewrite(child, child.raw) !== child.raw) return null;
    }
    let out = "";
    let from = 0;
    for (const { child, start, end } of parts) {
      const next = rewrite(child, raw.slice(start, end));
      if (next === null) return null;
      out += raw.slice(from, start) + next;
      from = end;
    }
    return out + raw.slice(from);
  };

  const gated = marked
    .lexer(text)
    .map((block) => {
      const count = pictures.length;
      const next = rewrite(block, block.raw);
      if (next !== null) return next;
      pictures.length = count;
      return asText(block.raw);
    })
    .join("");
  return loadsRemote(gated, shown)
    ? { text: asText(text), pictures: [] }
    : { text: gated, pictures };
}
