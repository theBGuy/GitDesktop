import { formatBytes } from "../format-bytes.ts";
import type { BlobSizes, DiffStatEntry } from "./types";

/** Only \n delimits lines; JS's \r/U+2028/U+2029 breaks would miskey sections. */
export const DIFF_SECTION_BOUNDARY = /(?<![^\n])(?=diff --git )/;

const encoder = new TextEncoder();

/** git's `quote_c_style` single-character escapes, mapped to their byte. */
const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '"': 34,
  "\\": 92,
};

/**
 * Decodes the body of a git C-quoted path (the part inside the quotes).
 *
 * The `\ooo` escapes are BYTE-wise, so a multi-byte name arrives as several of
 * them (`café` → `caf\303\251`): decode to bytes and run UTF-8 over the whole
 * buffer at the end. Decoding escape-by-escape into characters would turn every
 * non-ASCII path into mojibake.
 */
function unescapeCQuoted(body: string): string {
  const bytes: number[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== "\\") {
      // Encode the whole unescaped RUN at once. Per-index encoding would hand
      // TextEncoder one UTF-16 code unit at a time, splitting a surrogate pair
      // into two lone halves that each become U+FFFD — mojibake for any
      // non-BMP name (`core.quotePath=false` emits those literally, and a
      // backslash or control char elsewhere in the path still forces quoting).
      const start = i;
      while (i < body.length && body[i] !== "\\") i++;
      // Byte by byte, never `push(...run)`: spreading a long run past the
      // engine's argument limit throws RangeError.
      for (const byte of encoder.encode(body.slice(start, i))) bytes.push(byte);
      continue;
    }
    i++; // consume the backslash
    const next = body[i];
    if (next === undefined) break;
    const mapped = C_ESCAPES[next];
    if (mapped !== undefined) {
      bytes.push(mapped);
      i++;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let octal = "";
      while (octal.length < 3 && body[i] >= "0" && body[i] <= "7") {
        octal += body[i];
        i++;
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      continue;
    }
    // Unknown escape: keep the character itself, by CODE POINT so a non-BMP one
    // survives whole.
    const char = String.fromCodePoint(body.codePointAt(i) as number);
    for (const byte of encoder.encode(char)) bytes.push(byte);
    i += char.length;
  }
  const buffer = new Uint8Array(bytes);
  try {
    return strictNameDecoder.decode(buffer);
  } catch {
    // A name whose bytes are not UTF-8 still labels its section, as U+FFFD
    // runs; the count lets the lookups tell it from a real U+FFFD name.
    lossyNameDecodes++;
    return lossyNameDecoder.decode(buffer);
  }
}

// `ignoreBOM`: a leading U+FEFF is part of the name, and a prefix-less
// rename/copy name starts the buffer with it.
const strictNameDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const lossyNameDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The C-quoted names {@link unescapeCQuoted} decoded with U+FFFD for bytes
 *  that are not UTF-8. */
let lossyNameDecodes = 0;

/**
 * The new-file path from a header token, which is `b/<path>` either bare or
 * C-quoted. A bare token can carry a trailing TAB field, which git adds when the
 * name contains a space — cut at the tab rather than trimming, so a name that
 * genuinely ends in a space survives.
 */
function newFilePath(token: string): string | undefined {
  return sideFilePath(token, "b/");
}

/** {@link newFilePath} for either side's prefix (`---` names take `a/`). */
function sideFilePath(token: string, prefix: "a/" | "b/"): string | undefined {
  if (!token) return undefined;
  let path: string;
  if (token.startsWith('"')) {
    const close = token.lastIndexOf('"');
    if (close <= 0) return undefined;
    path = unescapeCQuoted(token.slice(1, close));
  } else {
    path = token.split("\t")[0];
  }
  return path.startsWith(prefix) ? path.slice(2) : undefined;
}

/**
 * A rename/copy destination, which has no a/ or b/ prefix.
 * git's final b-side field repeats the escaped destination after `"b/`.
 * A producer that writes both raw puts the destination's quote after `b/`,
 * so this suffix cannot match; quote runs in the old name cannot change the
 * result.
 */
function movedFilePath(
  value: string,
  headerRest: string | undefined,
): string | undefined {
  const quoted =
    value.length >= 2 &&
    value.startsWith('"') &&
    value.endsWith('"') &&
    !!headerRest?.endsWith(`"b/${value.slice(1)}`);
  if (!quoted) return value || undefined;
  return unescapeCQuoted(value.slice(1, -1)) || undefined;
}

/**
 * The new path from a `diff --git` header's names. Unless the file was renamed
 * or copied, git writes the same name on both sides, so an equal-name midpoint
 * split is unique and wins; differing names fall back to separator search.
 */
function headerFilePath(rest: string): string | undefined {
  const equal = equalNameSplit(rest);
  if (equal !== undefined) return equal;
  // git never leaves quotes bare in a name and escapes them inside quoted
  // tokens, so ` "b/` can only be the separator.
  const quoted = rest.lastIndexOf(' "b/');
  if (quoted >= 0) return newFilePath(rest.slice(quoted + 1));
  if (rest.startsWith('"')) {
    let i = 1;
    // Skip both characters of escapes such as \"; bounds cover a trailing backslash.
    while (i < rest.length && rest[i] !== '"') i += rest[i] === "\\" ? 2 : 1;
    if (i < rest.length && rest[i + 1] === " ")
      return newFilePath(rest.slice(i + 2));
  }
  // git never emits differing bare names without rename/copy headers; the last
  // separator keys synthesized ones.
  const at = rest.lastIndexOf(" b/");
  return at < 0 ? undefined : newFilePath(rest.slice(at + 1));
}

/** A bare header's name when both sides spell the same one: the midpoint
 *  split at ` b/` is then unique. */
function equalNameSplit(rest: string): string | undefined {
  if (!rest.startsWith("a/")) return undefined;
  const names = rest.slice(2);
  const half = (names.length - 3) / 2;
  return Number.isInteger(half) &&
    half > 0 &&
    names.slice(half, half + 3) === " b/" &&
    names.slice(0, half) === names.slice(half + 3)
    ? names.slice(0, half)
    : undefined;
}

/**
 * The header's b-side when the first complete `--- ` line ahead of any hunk
 * spells its a-side field. The token ends at its first TAB (git's separator
 * after a name holding a space; a C-quoted token escapes its own TABs), and
 * `/dev/null` spells none. KEEP IN SYNC: read_forge.rs ports this as
 * `minus_witness_path`.
 */
function minusWitnessPath(
  complete: string,
  header: string,
): string | undefined {
  for (const raw of complete.split("\n").slice(1)) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("@@")) return undefined;
    if (!line.startsWith("--- ")) continue;
    const token = line.slice(4).split("\t")[0];
    if (!token || token === "/dev/null" || !header.startsWith(`${token} `))
      return undefined;
    return newFilePath(header.slice(token.length + 1)) || undefined;
  }
  return undefined;
}

/**
 * The header's new path when no complete line names the destination. A
 * complete `rename from` / `copy from` line fixes where the a-side field ends,
 * else a complete `--- ` line does ({@link minusWitnessPath}), so the rest is
 * the b-side field. Without that split, a bare header holding
 * several ` b/` candidates names no file when a complete line shows a rename
 * or copy (which never keeps its name, so the equal-name split is no answer
 * either) or when the header is the only complete line (the `similarity
 * index` line that would show one may be what was cut): any separator would be
 * a guess. So does a header with no equal-name split followed only by `old
 * mode` / `new mode` lines: differing names come only from a rename or copy,
 * whose similarity line git writes after its mode lines. With an equal-name
 * split those lines are also a whole pure mode change, which keeps the split.
 * KEEP IN SYNC: read_forge.rs ports this as `move_header_path`.
 */
function moveHeaderPath(complete: string, header: string): string | undefined {
  const source = complete
    .match(/(?<![^\n])(?:rename|copy) from ([^\n]+)/)?.[1]
    .replace(/\r$/, "");
  if (source) {
    const field = sourceIsQuoted(source, header)
      ? `"a/${source.slice(1)}`
      : `a/${source}`;
    if (header.startsWith(`${field} `)) {
      const named = newFilePath(header.slice(field.length + 1));
      if (named) return named;
    }
  }
  const witnessed = minusWitnessPath(complete, header);
  if (witnessed) return witnessed;
  const moving =
    /(?<![^\n])(?:similarity index |(?:rename|copy) (?:from|to) [^\n])/.test(
      complete,
    );
  const after = complete.split("\n").slice(1, -1);
  const headerOnly = after.length === 0;
  const modeOnly =
    !headerOnly &&
    after.every((l) => l.startsWith("old mode ") || l.startsWith("new mode "));
  const ambiguous =
    !header.startsWith('"') &&
    !header.includes(' "b/') &&
    header.split(" b/").length > 2;
  const cut =
    moving || headerOnly || (modeOnly && equalNameSplit(header) === undefined);
  return cut && ambiguous ? undefined : headerFilePath(header);
}

/**
 * A section's text through its last `\n`, the only lines a name is read from.
 * git ends every line with `\n`, so a final line without one is a fragment a
 * byte cap cut (the forge read limit), possibly inside a name. KEEP IN SYNC:
 * read_forge.rs ports this as `complete_lines`.
 */
function completeLines(section: string): string {
  return section.slice(0, section.lastIndexOf("\n") + 1);
}

/**
 * The decoded new-file path of one `diff --git` section.
 * Section keys and parallel file lists must share this decoder so AI-ignore
 * patterns match the same paths. A usable +++ path wins, then rename/copy
 * destinations, then the diff header ({@link moveHeaderPath}): extended headers
 * disambiguate renames whose header names also match as an unrenamed pair.
 * Only complete lines count ({@link completeLines}), so a cut header leaves no
 * name.
 *
 * Logical lines use only `\n`; JS `.` and /m treat `\r`, U+2028 and U+2029
 * as line breaks and can miskey names or content. Strip one trailing CR as
 * CRLF transport; embedded CRs belong to the name and must survive.
 * KEEP IN SYNC: read_forge.rs ports this as `section_file_path`.
 */
export function sectionFilePath(section: string): string | undefined {
  const complete = completeLines(section);
  const plus = complete
    .match(/(?<![^\n])\+\+\+ ([^\n]+)/)?.[1]
    .replace(/\r$/, "");
  const moved = complete
    .match(/(?<![^\n])(?:rename|copy) to ([^\n]+)/)?.[1]
    .replace(/\r$/, "");
  const header = complete
    .match(/(?<![^\n])diff --git ([^\n]+)/)?.[1]
    .replace(/\r$/, "");
  return (
    (plus && newFilePath(plus)) ||
    (moved && movedFilePath(moved, header)) ||
    (header && moveHeaderPath(complete, header)) ||
    undefined
  );
}

/** Whether a rename/copy SOURCE is C-quoted: exactly when the header's a-side
 *  field opens with the same escaped name (the mirror of `movedFilePath`'s
 *  b-side test). */
function sourceIsQuoted(
  value: string,
  headerRest: string | undefined,
): boolean {
  return (
    value.length >= 2 &&
    value.startsWith('"') &&
    value.endsWith('"') &&
    !!headerRest?.startsWith(`"a/${value.slice(1)}`)
  );
}

/** A rename/copy SOURCE, which has no a/ or b/ prefix, decoded when
 *  {@link sourceIsQuoted}. */
function movedSourcePath(
  value: string,
  headerRest: string | undefined,
): string | undefined {
  if (!sourceIsQuoted(value, headerRest)) return value || undefined;
  return unescapeCQuoted(value.slice(1, -1)) || undefined;
}

export type ModeTransition = "to-exec" | "from-exec" | "other";
export type HeaderOnlyKind =
  "new-empty" | "deleted-empty" | "mode" | "rename" | "copy";

/** A diff section that changes no content: only its header says what changed. */
export interface HeaderOnlyDiff {
  kind: HeaderOnlyKind;
  /** The `mode` kind, and a mode change riding a rename or copy. */
  transition?: ModeTransition;
  oldMode?: string;
  newMode?: string;
  /** The rename/copy kinds, decoded. */
  oldPath?: string;
  newPath?: string;
}

const MODE_LINE = /^(old|new) mode ([0-7]{6})$/;
// `[^\n]`, never `.`: a path may hold "\r", U+2028 or U+2029, which `.` skips.
const MOVE_LINE = /^(rename|copy) (from|to) ([^\n]+)$/;
/** Header lines that carry no change of their own. */
const QUIET_LINE =
  /^(?:index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?|(?:dis)?similarity index \d+%)$/;

function modeTransition(oldMode: string, newMode: string): ModeTransition {
  if (oldMode === "100644" && newMode === "100755") return "to-exec";
  if (oldMode === "100755" && newMode === "100644") return "from-exec";
  return "other";
}

/**
 * What a hunk-less diff section changed: a new or deleted empty file, a mode
 * change, or a rename or copy with no content change. Null for anything else:
 * an empty section, a hunk or file header line, git's binary marker, a line
 * after a blank one, or any header line this doesn't recognize (callers then
 * render it as they always did). A renamed empty file reads as a rename (git
 * pairs its delete and add), and a rename or copy beside a new or deleted file
 * header is unclassifiable, as is a rename or copy line that ends the text
 * with no `\n` (a byte cap may have cut its name). Lines are read one at a
 * time, so a diff with content stops at its first `---` or `@@` line.
 */
export function classifyHeaderOnlyDiff(text: string): HeaderOnlyDiff | null {
  /** The logical line from `at` (one trailing CR dropped), where the next one
   *  starts, and whether a `\n` ends it. */
  const lineAt = (at: number) => {
    const end = text.indexOf("\n", at);
    const stop = end < 0 ? text.length : end;
    return {
      line: text.slice(at, stop).replace(/\r$/, ""),
      next: stop + 1,
      complete: end >= 0,
    };
  };
  const first = lineAt(0);
  if (!first.line.startsWith("diff --git ")) return null;
  const header = first.line.slice("diff --git ".length);
  const modes: { old?: string; new?: string } = {};
  const moves: { kind?: "rename" | "copy"; from?: string; to?: string } = {};
  let created = false;
  let deleted = false;
  let blank = false;
  let at = first.next;
  while (at < text.length) {
    const { line, next, complete } = lineAt(at);
    at = next;
    // Trailing blank lines are transport; content after one is not a header.
    if (line === "") {
      blank = true;
      continue;
    }
    if (blank || line.startsWith("---") || line.startsWith("@@")) return null;
    const mode = MODE_LINE.exec(line);
    if (mode) {
      if (modes[mode[1] as "old" | "new"] !== undefined) return null;
      modes[mode[1] as "old" | "new"] = mode[2];
      continue;
    }
    const move = MOVE_LINE.exec(line);
    if (move) {
      if (!complete) return null;
      const kind = move[1] as "rename" | "copy";
      const end = move[2] as "from" | "to";
      if ((moves.kind && moves.kind !== kind) || moves[end] !== undefined)
        return null;
      moves.kind = kind;
      moves[end] =
        end === "from"
          ? movedSourcePath(move[3], header)
          : movedFilePath(move[3], header);
      if (moves[end] === undefined) return null;
      continue;
    }
    if (/^new file mode [0-7]{6}$/.test(line)) created = true;
    else if (/^deleted file mode [0-7]{6}$/.test(line)) deleted = true;
    else if (!QUIET_LINE.test(line)) return null;
  }
  // Both halves of a mode change, or neither.
  if ((modes.old === undefined) !== (modes.new === undefined)) return null;
  const modeChange =
    modes.old !== undefined && modes.new !== undefined
      ? {
          transition: modeTransition(modes.old, modes.new),
          oldMode: modes.old,
          newMode: modes.new,
        }
      : {};
  if (moves.kind) {
    if (moves.from === undefined || moves.to === undefined) return null;
    if (created || deleted) return null;
    return {
      kind: moves.kind,
      ...modeChange,
      oldPath: moves.from,
      newPath: moves.to,
    };
  }
  if (created && deleted) return null;
  if (created) return modes.old === undefined ? { kind: "new-empty" } : null;
  if (deleted)
    return modes.old === undefined ? { kind: "deleted-empty" } : null;
  return modes.old === undefined ? null : { kind: "mode", ...modeChange };
}

/** The mode-change sentence, shared by the `mode` title and the rename/copy
 *  detail line so both use one term. */
export const MODE_CHANGE: Record<
  ModeTransition,
  (oldMode: string, newMode: string) => string
> = {
  "to-exec": () => "File is now executable",
  "from-exec": () => "File is no longer executable",
  other: (oldMode, newMode) =>
    `File mode changed from ${oldMode} to ${newMode}`,
};

/** A section's mode change in words, or null when it carries none. */
export function modeChangeMessage(diff: HeaderOnlyDiff): string | null {
  if (diff.transition === undefined) return null;
  return MODE_CHANGE[diff.transition](diff.oldMode ?? "", diff.newMode ?? "");
}

/** What a header-only diff changed, in sentence case with no trailing period
 *  (the diff pane's placeholder style; a surface with sentence copy adds one). */
export const HEADER_ONLY_MESSAGE: Record<
  HeaderOnlyKind,
  (diff: HeaderOnlyDiff) => string
> = {
  "new-empty": () => "New empty file",
  "deleted-empty": () => "Deleted empty file",
  mode: (diff) => modeChangeMessage(diff) ?? "File mode changed",
  rename: () => "Renamed with no content changes",
  copy: () => "Copied with no content changes",
};

export function headerOnlyMessage(diff: HeaderOnlyDiff): string {
  return HEADER_ONLY_MESSAGE[diff.kind](diff);
}

/** True when a diff section carries git's own binary marker at line start —
 *  hunk body lines are prefixed (+/-/space), so content can't match. A
 *  section never STARTS with the marker (every section opens with
 *  `diff --git`, or `---`/`+++` for a headerless patch), so the \n-prefixed
 *  literal needs no start-of-string arm — and it must stay this literal:
 *  diffSectionStats' behavior is pinned on it. */
export function sectionIsBinary(section: string): boolean {
  return section.includes("\nBinary files ");
}

/** A binary section's `index` ids. A null side is absent: git spells its id
 *  as all zeros, at whatever width it abbreviates to. */
export interface BinaryIndexOids {
  old: string | null;
  new: string | null;
}

/** QUIET_LINE's index arm with capture groups: the two must agree on what an
 *  index line is. */
const INDEX_LINE = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: [0-7]{6})?$/;
const ABSENT_ID = /^0+$/;

/** The sections of `text` keyed to `path` itself. A local per-file diff's
 *  literal pathspec also matches files under a same-named directory, and
 *  their sections must never size, label or mode the row. */
function ownSections(text: string, path: string): string[] {
  return text
    .split(DIFF_SECTION_BOUNDARY)
    .filter((section) => sectionFilePath(section) === path);
}

/** The row's first binary section's lines, one trailing CR dropped from each.
 *  A typechange pairs a text section with a binary one in a single text. */
function binarySectionLines(text: string, path: string): string[] | null {
  const section = ownSections(text, path).find(sectionIsBinary);
  return section === undefined
    ? null
    : section.split("\n").map((line) => line.replace(/\r$/, ""));
}

/**
 * The ids on a binary section's `index` line, or null when the text has no
 * binary section or that section has no index line (forge-reconstructed
 * patches carry none). A present id outside 4..64 hex is not git's (its
 * shortest abbreviation is 4, its longest id 64), so the whole parse is null
 * and no lookup is sent for it.
 */
export function binaryIndexOids(
  text: string,
  path: string,
): BinaryIndexOids | null {
  const lines = binarySectionLines(text, path);
  if (lines === null) return null;
  for (const line of lines) {
    const ids = INDEX_LINE.exec(line);
    if (!ids) continue;
    const [old, next] = [ids[1], ids[2]].map((id) =>
      ABSENT_ID.test(id) ? null : id,
    );
    for (const id of [old, next])
      if (id !== null && (id.length < 4 || id.length > 64)) return null;
    return { old, new: next };
  }
  return null;
}

/** A binary section's mode change in words (the MODE_CHANGE sentence), or
 *  null without both mode lines. classifyHeaderOnlyDiff can't supply it: it
 *  rejects any section carrying the binary marker. */
export function parseModeChange(text: string, path: string): string | null {
  const lines = binarySectionLines(text, path);
  if (lines === null) return null;
  const modes: { old?: string; new?: string } = {};
  for (const line of lines) {
    const mode = MODE_LINE.exec(line);
    if (mode) modes[mode[1] as "old" | "new"] ??= mode[2];
  }
  if (modes.old === undefined || modes.new === undefined) return null;
  return MODE_CHANGE[modeTransition(modes.old, modes.new)](
    modes.old,
    modes.new,
  );
}

/** The binary placeholder's size line. `blank` reserves the line while sizes
 *  load, and whenever a read failed or couldn't size a present side. */
export type BinarySizeLine =
  | { kind: "blank" }
  | { kind: "same"; text: string; sr: string }
  | { kind: "size"; text: string; sr: string }
  | { kind: "pair"; sizes: string; delta: string; sr: string }
  | { kind: "end"; label: string; size: string; sr: string };

const BLANK_SIZE_LINE: BinarySizeLine = { kind: "blank" };

const END_LABEL: Record<"new" | "deleted", string> = {
  new: "New file",
  deleted: "Deleted file",
};

const DELTA_WORD: Record<"larger" | "smaller", string> = {
  larger: "larger",
  smaller: "smaller",
};

/** An exact byte count for the screen-reader sentences, singular at 1. */
function byteCount(n: number): string {
  return `${n.toLocaleString()} ${n === 1 ? "byte" : "bytes"}`;
}

/** A present side's line when the other is absent. A typechange's sections
 *  delete and create one path that exists on both sides, so it shows the size
 *  alone, never a new or deleted claim. */
function endLine(
  end: "new" | "deleted",
  size: number,
  typechange: boolean,
): BinarySizeLine {
  if (typechange)
    return { kind: "size", text: formatBytes(size), sr: `${byteCount(size)}.` };
  return {
    kind: "end",
    label: END_LABEL[end],
    size: formatBytes(size),
    sr: `${END_LABEL[end]}, ${byteCount(size)}.`,
  };
}

/** True when a FileDiff's text holds two sections of the row's own path: git
 *  splits a file↔symlink typechange into a deletion and a creation of it. */
export function isTypechangeDiff(text: string, path: string): boolean {
  return ownSections(text, path).length > 1;
}

/** A typechange's two sections when exactly one is binary, in git's order. */
export interface TypechangeHalves {
  binary: string;
  text: string;
  binaryFirst: boolean;
  /** Which end of the path the binary section holds. */
  binaryEnd: "added" | "removed";
}

const FILE_END_LINE = /^(new|deleted) file mode [0-7]{6}$/;

const BINARY_END: Record<"new" | "deleted", TypechangeHalves["binaryEnd"]> = {
  new: "added",
  deleted: "removed",
};

/**
 * The binary and text halves of a file↔symlink typechange: exactly two of the
 * path's own sections, exactly one of them binary, whose header names exactly
 * one end (`new file mode` or `deleted file mode`). Any other shape is null,
 * so the pane keeps its whole-file binary placeholder.
 */
export function typechangeHalves(
  text: string,
  path: string,
): TypechangeHalves | null {
  const sections = ownSections(text, path);
  if (sections.length !== 2) return null;
  const binaryAt = sections.findIndex(sectionIsBinary);
  if (binaryAt === -1 || sectionIsBinary(sections[1 - binaryAt])) return null;
  const binary = sections[binaryAt];
  const ends = binary
    .split("\n")
    .flatMap((line) => FILE_END_LINE.exec(line.replace(/\r$/, ""))?.[1] ?? []);
  if (ends.length !== 1) return null;
  return {
    binary,
    text: sections[1 - binaryAt],
    binaryFirst: binaryAt === 0,
    binaryEnd: BINARY_END[ends[0] as "new" | "deleted"],
  };
}

/** A size change's ratio, read once so the visible glyphs and the spoken
 *  words can't disagree. `value` is already formatted. */
type ChangeRatio =
  | { kind: "multiplier"; value: string }
  | { kind: "percent"; direction: "larger" | "smaller"; value: string }
  | { kind: "tiny"; direction: "larger" | "smaller" };

const RATIO_SIGN: Record<"larger" | "smaller", string> = {
  larger: "+",
  smaller: "−",
};

/** None over a 0-byte side, where a ratio is undefined; growth from 10x reads
 *  as a multiplier; whole shrink percents round toward zero, so a file that
 *  still exists never reads −100%. */
function changeRatio(oldSize: number, newSize: number): ChangeRatio | null {
  if (oldSize === 0 || newSize === 0) return null;
  const ratio = newSize / oldSize;
  if (ratio >= 10)
    return { kind: "multiplier", value: Math.round(ratio).toLocaleString() };
  const pct = ((newSize - oldSize) / oldSize) * 100;
  const magnitude = Math.abs(pct);
  const direction = pct > 0 ? "larger" : "smaller";
  if (magnitude < 0.1) return { kind: "tiny", direction };
  // A magnitude rounding to 1.0 takes the whole-percent spelling, as 1 does.
  const tenths = magnitude.toFixed(1);
  if (magnitude < 1 && tenths !== "1.0")
    return { kind: "percent", direction, value: tenths };
  const whole =
    pct > 0 ? Math.round(magnitude) : Math.max(1, Math.trunc(magnitude));
  return { kind: "percent", direction, value: `${whole}` };
}

/** The delta's visible parenthetical. */
function ratioGlyphs(ratio: ChangeRatio | null): string {
  if (ratio === null) return "";
  switch (ratio.kind) {
    case "multiplier":
      return ` (${ratio.value}×)`;
    case "tiny":
      return " (<0.1%)";
    case "percent":
      return ` (${RATIO_SIGN[ratio.direction]}${ratio.value}%)`;
  }
}

/** The same ratio as a spoken clause, words in place of the sign and glyphs. */
function ratioWords(ratio: ChangeRatio | null): string {
  if (ratio === null) return "";
  switch (ratio.kind) {
    case "multiplier":
      return `, ${ratio.value} times larger`;
    case "tiny":
      return `, less than 0.1 percent ${ratio.direction}`;
    case "percent":
      return `, ${ratio.value} percent ${ratio.direction}`;
  }
}

/**
 * The size line for a binary diff. Claims render only from an answer that
 * sized every present side: a pending or failed read (`sizes` undefined), a
 * side the lookup couldn't size, or two absent sides all stay blank. Exact
 * byte counts show when both sizes round to the same label, and always in
 * the screen-reader sentence. `typechange` (`isTypechangeDiff`) sizes a
 * lone side without the new or deleted label.
 */
export function binarySizeSummary(
  oids: BinaryIndexOids,
  sizes: BlobSizes | undefined,
  typechange = false,
): BinarySizeLine {
  if (sizes === undefined) return BLANK_SIZE_LINE;
  const { oldSize, newSize } = sizes;
  if (oids.old === null && oids.new === null) return BLANK_SIZE_LINE;
  if (oids.new === null)
    return oldSize === null
      ? BLANK_SIZE_LINE
      : endLine("deleted", oldSize, typechange);
  if (oids.old === null)
    return newSize === null
      ? BLANK_SIZE_LINE
      : endLine("new", newSize, typechange);
  if (oldSize === null || newSize === null) return BLANK_SIZE_LINE;
  if (oldSize === newSize)
    return {
      kind: "same",
      text: `Same size (${formatBytes(newSize)}), different contents`,
      sr: `Same size, ${byteCount(newSize)}, different contents.`,
    };
  const word = DELTA_WORD[newSize > oldSize ? "larger" : "smaller"];
  const change = Math.abs(newSize - oldSize);
  const sizesText =
    formatBytes(oldSize) === formatBytes(newSize)
      ? `${oldSize.toLocaleString()} → ${newSize.toLocaleString()} bytes`
      : `${formatBytes(oldSize)} → ${formatBytes(newSize)}`;
  const ratio = changeRatio(oldSize, newSize);
  return {
    kind: "pair",
    sizes: sizesText,
    delta: `${formatBytes(change)} ${word}${ratioGlyphs(ratio)}`,
    sr: `Size changed from ${byteCount(oldSize)} to ${byteCount(newSize)}, ${byteCount(change)} ${word}${ratioWords(ratio)}.`,
  };
}

/** The paths of the rows the PR Files list may flag binary: forge counts 0/0
 *  (forges report 0/0 for binaries; nonzero counts mean a huge-text fallback
 *  marker or a count/diff skew) AND the row's section carries the marker.
 *  Keyed exactly as the pane keys sections (the same map). */
export function binaryRowPaths(
  files: ReadonlyArray<{ path: string; additions: number; deletions: number }>,
  sections: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const file of files) {
    if (
      file.additions === 0 &&
      file.deletions === 0 &&
      sectionIsBinary(sections.get(file.path) ?? "")
    )
      paths.add(file.path);
  }
  return paths;
}

/**
 * Per-file `+added -deleted` counts read off a unified diff that arrived without
 * a file list. Paths come from `sectionFilePath`, the decoder `splitUnifiedDiff`
 * keys with, so the AI-ignore filter matches these entries by the same rule.
 * Only lines inside a hunk count: a `+++`/`---` header is never a change, and a
 * hunk line spelled that way always is one.
 */
export function diffSectionStats(diff: string): DiffStatEntry[] {
  if (typeof diff !== "string") return [];
  const stats: DiffStatEntry[] = [];
  for (const part of diff.split(DIFF_SECTION_BOUNDARY)) {
    if (!part.trim()) continue;
    try {
      const path = sectionFilePath(part);
      if (!path) continue;
      let added = 0;
      let deleted = 0;
      let inHunk = false;
      for (const line of part.split("\n")) {
        if (line.startsWith("@@")) inHunk = true;
        else if (!inHunk) continue;
        else if (line.startsWith("+")) added++;
        else if (line.startsWith("-")) deleted++;
      }
      stats.push({
        path,
        added,
        deleted,
        isBinary: sectionIsBinary(part),
      });
    } catch {
      // One malformed section must never cost the rest of the list.
    }
  }
  return stats;
}

/**
 * Splits a combined unified diff (e.g. `gh pr diff`) into per-file sections
 * keyed by the new-file path, so each can be fed to the file diff viewer.
 *
 * A section whose path can't be keyed is dropped rather than passed through:
 * an unkeyable section has no file row to attach to. A binary creation joins
 * its path's earlier section, so the size line sees the typechange; otherwise
 * the later section wins, since the text viewer parses one section per file
 * (a binary→symlink keeps its symlink text). `joinTypechanges` also joins a
 * section to an earlier BINARY one, so a binary→symlink keeps both halves; it
 * is opt-in, for hosts that draw both halves (the pull request views).
 */
export function splitUnifiedDiff(
  diff: string,
  opts?: { joinTypechanges?: boolean },
): Map<string, string> {
  const sections = new Map<string, string>();
  for (const part of diff.split(DIFF_SECTION_BOUNDARY)) {
    if (!part.trim()) continue;
    const path = sectionFilePath(part);
    if (!path) continue;
    const prev = sections.get(path);
    const join =
      prev !== undefined &&
      (sectionIsBinary(part) ||
        (opts?.joinTypechanges === true && sectionIsBinary(prev)));
    sections.set(path, join ? prev + part : part);
  }
  return sections;
}

/** A section's decoded `rename from` / `copy from` path, read from its own
 *  header; without one, its `--- a/<old>` name when that differs from the new
 *  path (GitLab drops the rename lines when it withholds a body). Undefined for
 *  any other section. Only complete lines count ({@link completeLines}).
 *  Read through {@link oldPathBeside}, which read_forge.rs ports. */
export function sectionOldPath(section: string): string | undefined {
  return oldPathBeside(section, sectionFilePath(section));
}

/** {@link sectionOldPath} given the section's already-read new path `file`,
 *  so a caller can bracket the two reads apart. KEEP IN SYNC: read_forge.rs
 *  ports this as `old_path_beside`. */
function oldPathBeside(
  section: string,
  file: string | undefined,
): string | undefined {
  const lines = completeLines(section).split("\n");
  const first = (lines[0] ?? "").replace(/\r$/, "");
  if (!first.startsWith("diff --git ")) return undefined;
  const header = first.slice("diff --git ".length);
  for (const raw of lines.slice(1)) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("--- ")) {
      const old = sideFilePath(line.slice(4), "a/");
      return old !== undefined && old !== file ? old : undefined;
    }
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("---") ||
      line.startsWith("@@")
    )
      return undefined;
    const move = MOVE_LINE.exec(line);
    if (move && move[2] === "from") return movedSourcePath(move[3], header);
  }
  return undefined;
}

/** A section's two decoded names: its file ({@link sectionFilePath}) and, when
 *  it has one, its old name ({@link sectionOldPath}). KEEP IN SYNC: read_forge.rs
 *  ports this as `section_names`. */
export function sectionNames(section: string): {
  file: string | undefined;
  old: string | undefined;
} {
  const file = sectionFilePath(section);
  return { file, old: oldPathBeside(section, file) || undefined };
}

/** {@link sectionNames} for a lookup to compare, per name: a name whose own
 *  C-quoted bytes are not UTF-8 is undefined, since its U+FFFD runs would also
 *  match a file really named with U+FFFD; the other name stays. KEEP IN SYNC:
 *  read_forge.rs ports this as `strict_section_names`. */
export function strictSectionNames(
  section: string,
): ReturnType<typeof sectionNames> {
  let before = lossyNameDecodes;
  const file = sectionFilePath(section);
  const fileExact = lossyNameDecodes === before;
  before = lossyNameDecodes;
  const old = oldPathBeside(section, file) || undefined;
  const oldExact = lossyNameDecodes === before;
  return {
    file: fileExact ? file : undefined,
    old: oldExact ? old : undefined,
  };
}

/** git's single-character escapes, by the control they spell (quote.c). */
const QUOTE_ESCAPES: Record<string, string> = {
  '"': '\\"',
  "\\": "\\\\",
  "\x07": "\\a",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\v": "\\v",
  "\f": "\\f",
  "\r": "\\r",
};

/** A C0 control or DEL: the characters git's quoting escapes besides `"`
 *  and `\`. */
function isControl(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
}

/** git's C-quoted spelling of `name` with its quotes, in the
 *  `core.quotePath=false` shape (quote.c, git v2.51.1): `"` and `\` escaped, the
 *  seven named escapes, every other control as three octal digits, everything
 *  else raw. KEEP IN SYNC: read_forge.rs ports this as `c_quote`. */
export function quoteCStyle(name: string): string {
  let out = '"';
  for (const ch of name) {
    const named = QUOTE_ESCAPES[ch];
    if (named !== undefined) out += named;
    else if (isControl(ch))
      out += `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** A name of only space, TAB, LF, CR, VT and FF, or none: the set the path
 *  tools refuse as a request, spelled out so it matches the Rust twins. */
const BLANK_NAME = /^[ \t\n\r\v\f]*$/;

/** A section name as the truncation markers print it: raw, or quoted by
 *  {@link quoteCStyle} when it begins with `"`, holds a C0 control or DEL, or
 *  is blank (the tools refuse a blank request), so a raw label never reads as a
 *  quoted request and a quoted one decodes back to the name. KEEP IN SYNC:
 *  read_forge.rs ports this as `name_label`. */
export function nameLabel(name: string): string {
  return name.startsWith('"') ||
    [...name].some(isControl) ||
    BLANK_NAME.test(name)
    ? quoteCStyle(name)
    : name;
}

/** The label truncation markers print for a section: its file, else its old
 *  name, through {@link nameLabel}. KEEP IN SYNC: read_forge.rs ports this as
 *  `marker_label`. */
export function markerLabel(section: string): string | undefined {
  const { file, old } = sectionNames(section);
  const name = file ?? old;
  return name === undefined ? undefined : nameLabel(name);
}

/**
 * A fully quoted request decoded under git's `unquote_c_style` escape set
 * (quote.c, git v2.51.1): the named escapes `\a \b \f \n \r \t \v \" \\` and
 * exactly three octal digits whose first is 0 to 3. Undefined for any other
 * escape, a trailing backslash, an unescaped inner `"`, or a decoding that is
 * not UTF-8 or holds a NUL, which no file name the tools hold can carry. Unlike
 * {@link unescapeCQuoted}, which reads forge diff text leniently, a miss here
 * leaves the request literal. KEEP IN SYNC: read_forge.rs ports this as
 * `strict_unquote`.
 */
export function decodeQuotedPath(request: string): string | undefined {
  if (request.length < 2 || !request.startsWith('"') || !request.endsWith('"'))
    return undefined;
  const body = request.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '"') return undefined;
    if (ch !== "\\") {
      // A whole unescaped run at once, so a surrogate pair encodes as one
      // character.
      const start = i;
      while (i < body.length && body[i] !== "\\" && body[i] !== '"') i++;
      for (const byte of encoder.encode(body.slice(start, i))) bytes.push(byte);
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    // git's `unquote_c_style` takes the same nine named escapes C_ESCAPES maps.
    const named = C_ESCAPES[next];
    if (named !== undefined) {
      bytes.push(named);
      i += 2;
      continue;
    }
    const digits = body.slice(i + 1, i + 4);
    if (!/^[0-3][0-7]{2}$/.test(digits)) return undefined;
    bytes.push(Number.parseInt(digits, 8));
    i += 4;
  }
  let name: string;
  try {
    // `ignoreBOM`: a leading U+FEFF is part of the name.
    name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      new Uint8Array(bytes),
    );
  } catch {
    return undefined;
  }
  return name.includes("\0") ? undefined : name;
}

/** The name a lookup compares: {@link decodeQuotedPath}'s decoding of a fully
 *  quoted request, else the request itself. KEEP IN SYNC: read_forge.rs ports
 *  this as `resolve_requested_path`. */
export function resolveRequestedPath(request: string): string {
  return decodeQuotedPath(request) ?? request;
}

const PATCH_HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * A diff text's lines, for every walk over its hunks. A final newline ends the
 * last line rather than starting an empty one, so a hunk a byte cap cut short
 * ends at the text's real end. Every other empty line stays: inside a hunk it
 * is a blank context line written without its space (`diff.suppressBlankEmpty`).
 */
export function diffLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * A diff text with each blank context line's leading space restored: inside a
 * hunk that still owes lines (bounded like {@link patchLines}), a row that is
 * empty or only "\r" becomes " " or " \r". The diff renderer refuses a CRLF
 * patch's bare "\r" row, so its input takes this; the hunk walks read the text
 * as it came. Returns `text` itself when no row changes.
 */
export function withBlankContextSpaces(text: string): string {
  const lines = diffLines(text);
  let oldLeft = 0;
  let newLeft = 0;
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (oldLeft <= 0 && newLeft <= 0) {
      const m = PATCH_HUNK.exec(l);
      if (m) {
        oldLeft = m[2] === undefined ? 1 : Number(m[2]);
        newLeft = m[4] === undefined ? 1 : Number(m[4]);
      }
      continue;
    }
    if (l.startsWith("\\")) continue;
    if (l === "" || l === "\r") {
      lines[i] = ` ${l}`;
      changed = true;
    }
    if (!l.startsWith("+")) oldLeft--;
    if (!l.startsWith("-")) newLeft--;
  }
  if (!changed) return text;
  const joined = lines.join("\n");
  return text.endsWith("\n") ? `${joined}\n` : joined;
}

/**
 * The line numbers each side of a section's hunks draws, each hunk bounded by
 * its header's counts (an omitted count is 1), so a second file's header in a
 * joined section is never read as a line. Every hunk-line walk agrees with it
 * (scripts/diff-split.test.mjs pins that).
 */
export function patchLines(section: string): {
  old: ReadonlySet<number>;
  new: ReadonlySet<number>;
} {
  const oldSide = new Set<number>();
  const newSide = new Set<number>();
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;
  for (const l of diffLines(section)) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const m = PATCH_HUNK.exec(l);
      if (m) {
        oldLine = Number(m[1]);
        oldLeft = m[2] === undefined ? 1 : Number(m[2]);
        newLine = Number(m[3]);
        newLeft = m[4] === undefined ? 1 : Number(m[4]);
      }
      continue;
    }
    if (l.startsWith("\\")) continue;
    if (!l.startsWith("+")) {
      if (oldLeft > 0) oldSide.add(oldLine);
      oldLine++;
      oldLeft--;
      if (l.startsWith("-")) continue;
    }
    if (newLeft > 0) newSide.add(newLine);
    newLine++;
    newLeft--;
  }
  return { old: oldSide, new: newSide };
}
