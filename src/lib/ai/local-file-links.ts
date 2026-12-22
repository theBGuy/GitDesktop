// Removes Markdown links to local files from AI text that can be published. Free
// of `@/` aliases and tauri imports: stream-settle.ts loads it under Node's type
// stripping.

/** Where a `file:` link points: its raw URL, and where its source ends. */
interface Target {
  url: string;
  end: number;
}

const FENCE =
  /^[\s>]*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,}|~{3,})[^\S\r\n]*([^\r\n]*)/;
const WHOLE_OPEN = /^\s*(`{3,})[^\S\r\n]*([^\r\n`]*)\r?\n/;
/** A fence label that marks prose; an answer wrapped in one is unwrapped later. */
const PROSE_INFO = /^(?:md|markdown|text)?$/i;
/** A reference definition ends after its destination and an optional title; a line
 *  that goes on is prose. */
const DEFINITION =
  /^[\s>]*\[(?!\^)([^\][]{1,999})\]:[^\S\n]*(?:<(file:[^<>\n]+)>|(file:[^\s<>]+))(?:[^\S\n]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*$/i;
const BLANK = /^[\s>]*$/;
/** A line that starts its own block, so no inline span reaches it from above. */
const BLOCK_START = /^[\s>]*(?:[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|\|)/;
const TOKEN = /\\[!-/:-@[-`{-~]|`+|!?\[|\]|<?file:/gi;
/** Whitespace after the scheme makes it a word: "(File: src/a.ts)". */
const LINK_OPEN = /\(\s*(<?)file:(?!\s)/iy;
/** What may follow a destination: an optional title, then the closing paren. */
const LINK_END =
  /\s*(?:(?:"(?:[^"\\]|\\[\s\S]){0,999}"|'(?:[^'\\]|\\[\s\S]){0,999}'|\([^()]{0,999}\))\s*)?\)/y;
const OTHER_DESTINATION = /\([^\s()]*/y;
/** A file URL under a drive letter or a home folder. */
const USER_URL =
  /file:(?:\/\/[\w.-]*)?(?:\/*[a-z](?::|%3a)[\\/]|\/+(?:users|home|root)\/)/iy;
const HOME_FOLDER = /^(?:[a-z]:)?\/+(?:users|home)\/[^/]+$/i;
const ABSOLUTE = /^(?:file:|[a-z]:[\\/]|\\\\|\/[^/\s]+\/)/i;
/** An explicit line reference that ends a label (":5", "#L5-L8", "line 5"), or a
 *  label that is only the number. A number in a file or folder name is none. */
const LINE_REFERENCE =
  /(?:^[\s*_~`(]*|:L?|#L|(?<![\w./\\-])(?:L|lines?\s*))[*_~`]*(\d+)(?:C\d+|:\d+)?(?:\s*(?:[-–—,&]|to|and)\s*L?\d+(?:C\d+|:\d+)?)*[\s*_~`)\]}"'.,;:!?]*$/i;
/** The nesting cmark allows in a link destination. */
const MAX_PAREN_DEPTH = 32;

/** Whether a trimmed line closes a fence opened with `marks`. */
const isClose = (line: string, marks: string) =>
  line.startsWith(marks) && !line.replaceAll(marks[0], "");

/** `regex.exec` from one position. */
function at(regex: RegExp, text: string, index: number) {
  regex.lastIndex = index;
  return regex.exec(text);
}

/** A file URL's path with its percent-encoding decoded. */
function pathOf(url: string): string {
  const path = url.replace(/[?#][\s\S]*$/, "").replace(/\\(?=[_*()[\]~])/g, "");
  try {
    return decodeURIComponent(path);
  } catch {
    // A stray `%` is not an escape: the path is used as written.
    return path;
  }
}

/** The last segment of a path or file URL; a home folder itself is `~`, since
 *  its name is the account's. */
function fileName(location: string): string {
  let path = location;
  if (/^file:/i.test(path)) {
    path = pathOf(path)
      .replace(/^file:(?:\/\/[\w.-]*(?=\/))?\/*(?=[a-z]:|\/)/i, "")
      .replace(/^file:/i, "");
  }
  path = path.replace(/\\/g, "/");
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (HOME_FOLDER.test(path)) return "~";
  return path.slice(path.lastIndexOf("/") + 1);
}

/** A URL's `#L5` or `#L5-L8` anchor as `:5` / `:5-8`, unless `label` already
 *  ends by naming the start line. */
function lineSuffix(url: string, label = ""): string {
  const m = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(url);
  // Only the label's end is read, so nested labels stay cheap.
  if (!m || LINE_REFERENCE.exec(label.slice(-200))?.[1] === m[1]) return "";
  return m[2] ? `:${m[1]}-${m[2]}` : `:${m[1]}`;
}

/** Whether a label spells the linked file's absolute path. A `/`-led label counts
 *  only when the URL holds it, since it can also be a route ("/api/users"). */
function isOwnPath(label: string, url: string): boolean {
  if (!ABSOLUTE.test(label)) return false;
  return (
    !label.startsWith("/") ||
    pathOf(url).includes(label.replace(/:\d+(?:-\d+)?$/, ""))
  );
}

/** Whether `inner` holds one of its wrapper's own delimiters, so the label is
 *  several spans. An underscore inside a word is part of a name. */
function splitsWrapper(inner: string, wrapper: string): boolean {
  return [...new Set(wrapper.match(/\*+|_+|~~|`+/g))].some((run) => {
    if (run[0] === "_") return /\s_|_\s/.test(inner);
    return inner.includes(run[0] === "*" ? "*" : run);
  });
}

/** The text a link leaves behind. */
function labelFor(label: string, url: string): string {
  const trimmed = label.trim();
  // Emphasis and code delimiters, closed by the same run mirrored. Capped, so a
  // run that grows with each nested link isn't reread at every level.
  const open = /^(?:[*_`]|~~){0,8}/.exec(trimmed)?.[0] ?? "";
  const close = [...open].reverse().join("");
  // Text after the wrapper ("**a.ts** (line 5)") stays as it is.
  const end = trimmed.lastIndexOf(close);
  const inner = trimmed.slice(open.length, end);
  const whole = end >= open.length && !splitsWrapper(inner, open);
  let shown = label;
  if (!trimmed) shown = fileName(url);
  else if (whole && isOwnPath(inner.trim(), url))
    shown = open + fileName(inner.trim()) + trimmed.slice(end);
  return shown + lineSuffix(url, shown);
}

/** The `(file:…)` destination at `index`, or null. A path with raw spaces still
 *  counts on one line, and one cut off by the end of the text ends there, so a
 *  run stopped mid-link leaves no path behind. */
function inlineTarget(text: string, index: number): Target | null {
  const open = at(LINK_OPEN, text, index);
  if (!open) return null;
  const angle = open[1] === "<";
  const start = LINK_OPEN.lastIndex - "file:".length;
  let depth = 0;
  let spaced = false;
  let nested = false;
  let linked = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (angle) {
      if (c === "\n" || c === "<") return null;
      if (c !== ">") continue;
      return at(LINK_END, text, i + 1)
        ? { url: text.slice(start, i), end: LINK_END.lastIndex }
        : null;
    }
    if (c === "\\" && /[()]/.test(text[i + 1] ?? "")) i++;
    else if (c === "(") {
      // Every unclosed link in a run adds a level, so the limit bounds how often
      // the text after it is rescanned.
      if (depth === MAX_PAREN_DEPTH) return null;
      nested ||= depth > 0;
      linked ||= text[i - 1] === "]";
      // An unbalanced destination has run into another link, not into a folder.
      if (nested && linked) return null;
      depth++;
    } else if (c === ")") {
      if (depth === 0) return { url: text.slice(start, i), end: i + 1 };
      depth--;
    } else if (/\s/.test(c)) {
      if (!spaced && depth === 0 && at(LINK_END, text, i))
        return { url: text.slice(start, i), end: LINK_END.lastIndex };
      spaced = true;
      if (c === "\n") return null;
    }
  }
  // Nested groups after a space can be prose, which must not go with the link.
  if (nested && spaced) return null;
  return { url: text.slice(start), end: text.length };
}

const referenceKey = (id: string) =>
  id.trim().replace(/\s+/g, " ").toLowerCase();

/** The defined file URL that a `[label][id]`, `[label][]` or `[label]` use at
 *  `close` (its label's `]`) points to, or null. */
function referenceTarget(
  text: string,
  labelStart: number,
  close: number,
  definitions: ReadonlyMap<string, string>,
): Target | null {
  if (definitions.size === 0) return null;
  let id = text.slice(labelStart, close);
  let end = close + 1;
  if (text[end] === "[") {
    const until = text.slice(end + 1, end + 1001).indexOf("]");
    if (until === -1) return null;
    if (until > 0) id = text.slice(end + 1, end + 1 + until);
    end += until + 2;
  }
  if (id.length > 999) return null;
  const url = definitions.get(referenceKey(id));
  return url === undefined ? null : { url, end };
}

/** The bare or `<…>` file URL at `index`, or null when it stays as it is. */
function bareTarget(text: string, index: number): Target | null {
  const angle = text[index] === "<";
  const start = angle ? index + 1 : index;
  const before = text[index - 1] ?? "";
  if (/[a-z0-9]/i.test(before) || !at(USER_URL, text, start)) return null;
  let i = USER_URL.lastIndex;
  if (angle) {
    while (i < text.length && !/[<>\n]/.test(text[i])) i++;
    return text[i] === ">" ? { url: text.slice(start, i), end: i + 1 } : null;
  }
  const open = { ")": 0, "]": 0 };
  for (; i < text.length; i++) {
    const c = text[i];
    if (/[\s<>"`|]/.test(c) || (c === "'" && before === "'")) break;
    if (c === "(") open[")"]++;
    else if (c === "[") open["]"]++;
    else if ((c === ")" || c === "]") && --open[c] < 0) break;
  }
  while (/[.,;:!?*_~]/.test(text[i - 1])) i--;
  return { url: text.slice(start, i), end: i };
}

/** Cleans one run of prose: no fenced code, and no block boundary an inline
 *  span could not cross. */
function cleanInline(
  text: string,
  definitions: ReadonlyMap<string, string>,
): string {
  const out: string[] = [];
  const opens: { out: number; source: number }[] = [];
  // Backtick runs by length, last first, so an unclosed run never rescans.
  const runs = new Map<number, number[]>();
  for (const m of text.matchAll(/`+/g)) {
    const same = runs.get(m[0].length);
    if (same) same.push(m.index);
    else runs.set(m[0].length, [m.index]);
  }
  for (const starts of runs.values()) starts.reverse();
  let pos = 0;
  for (;;) {
    const m = at(TOKEN, text, pos);
    if (!m) break;
    const token = m[0];
    const after = m.index + token.length;
    out.push(text.slice(pos, m.index));
    pos = after;
    if (token[0] === "`") {
      const same = runs.get(token.length) ?? [];
      while (same.length > 0 && same[same.length - 1] < after) same.pop();
      const close = same[same.length - 1];
      if (close !== undefined) pos = close + token.length;
      out.push(text.slice(m.index, pos));
    } else if (token === "[" || token === "![") {
      opens.push({ out: out.length, source: after });
      out.push(token);
    } else if (token === "]") {
      const open = opens.pop();
      const target =
        open &&
        (text[after] === "("
          ? inlineTarget(text, after)
          : referenceTarget(text, open.source, m.index, definitions));
      if (open && target) {
        const label = out.splice(open.out).slice(1).join("");
        out.push(labelFor(label, target.url));
        pos = target.end;
        continue;
      }
      out.push(token);
      // Another scheme's destination is never read for a bare file URL.
      if (open && !at(LINK_OPEN, text, after)) {
        const other = at(OTHER_DESTINATION, text, after);
        if (other) {
          out.push(other[0]);
          pos = after + other[0].length;
        }
      }
    } else if (/file:$/i.test(token)) {
      const target = bareTarget(text, m.index);
      if (target) {
        out.push(fileName(target.url) + lineSuffix(target.url));
        pos = target.end;
      } else if (token[0] === "<") {
        // Not an autolink: the URL after the `<` is read as a bare one.
        out.push("<");
        pos = m.index + 1;
      } else out.push(token);
    } else out.push(token);
  }
  out.push(text.slice(pos));
  return out.join("");
}

/** Splits text that is one backtick fence from its first line to its last, or
 *  null. Content with a labelled fence of its own still counts: CommonMark would
 *  end the outer fence at that inner fence's close, but the parsers that unwrap an
 *  answer take the first and last fence lines. */
function wholeFence(text: string) {
  const open = WHOLE_OPEN.exec(text);
  if (!open) return null;
  const last = text.trimEnd().lastIndexOf("\n") + 1;
  const close = text.slice(last).trim();
  if (last < open[0].length || !isClose(close, open[1])) return null;
  const inner = text.slice(open[0].length, last);
  for (const line of inner.split("\n")) {
    const fence = FENCE.exec(line);
    if (!fence?.[1].startsWith(open[1]) || fence[2].includes("`")) continue;
    if (fence[2]) break;
    // An unlabelled line closes the first fence, so the text holds separate ones.
    return null;
  }
  return {
    open: open[0],
    info: open[2].trim(),
    inner,
    close: text.slice(last),
  };
}

/**
 * `text` without its links to local files: they work for nobody else and spell
 * out the user's folders. A link keeps its label, and a line anchor stays as
 * `:5` or `:5-8`. A bare file URL under a drive or home folder becomes the
 * file's name. Fenced code and code spans are never changed, except that a fence
 * around the whole text labelled as prose, or not at all, is a wrapper whose
 * content is cleaned. An indented code block is read as prose, since nested list
 * text has the same shape.
 */
export function withoutLocalFileLinks(text: string): string {
  if (!/file:/i.test(text)) return text;
  const whole = wholeFence(text);
  if (!whole) return cleanBlocks(text);
  if (!PROSE_INFO.test(whole.info)) return text;
  return whole.open + cleanBlocks(whole.inner) + whole.close;
}

/** Cleans Markdown block by block, leaving its fenced code alone. */
function cleanBlocks(text: string): string {
  const blocks: { code: boolean; text: string }[] = [];
  const definitions = new Map<string, string>();
  let prose = "";
  const flush = () => {
    if (prose) blocks.push({ code: false, text: prose });
    prose = "";
  };
  let fence: { marks: string; quoted: boolean } | null = null;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const quoted = /^\s*>/.test(line);
    // Leaving a blockquote closes the fence it holds.
    if (fence?.quoted && !quoted) fence = null;
    if (fence) {
      blocks.push({ code: true, text: line });
      const mark = line.replace(/^[\s>]*/, "").trimEnd();
      if (isClose(mark, fence.marks)) fence = null;
      continue;
    }
    const opened = FENCE.exec(line);
    if (opened && !(opened[1][0] === "`" && opened[2].includes("`"))) {
      flush();
      blocks.push({ code: true, text: line });
      fence = { marks: opened[1], quoted };
      continue;
    }
    const definition = DEFINITION.exec(line);
    if (definition) {
      flush();
      const key = referenceKey(definition[1]);
      if (!definitions.has(key))
        definitions.set(key, definition[2] ?? definition[3]);
      continue;
    }
    if (BLANK.test(line) || BLOCK_START.test(line)) flush();
    prose += line;
  }
  flush();
  return blocks
    .map((b) => (b.code ? b.text : cleanInline(b.text, definitions)))
    .join("");
}
