// Removes links to local files, and the user's own folders, from AI text that is
// shown, saved or posted: the links work for nobody else, and both spell out where
// the user keeps things. `marked`'s inline lexer finds the complete links, code and
// tags; one path reader handles whatever the lexer refuses.
import { Lexer } from "marked";

/** A text, and a same-length copy in which nothing but link, code and tag syntax
 *  is live. Positions are found in the copy and cut from the text. */
interface Source {
  text: string;
  view: string;
  /** The answer ends with this text and may still be growing. */
  open: boolean;
  folders: FolderPatterns | null;
}

/** The user's own folders, as absolute paths. */
export interface UserFolders {
  /** The folders a run works in. */
  projects: readonly string[];
  /** Other checkouts the run's text can name. A path in one starts with `.../` and
   *  the checkout's own name, so it never reads like a path in a project. */
  checkouts?: readonly string[];
  /** The home folder, or null when it isn't known. */
  home: string | null;
}

/** The user's own folders in every spelling, the longest first. A project folder
 *  captures its last separator and its last name, another checkout only its last
 *  name, and a home folder nothing. */
interface FolderPatterns {
  /** One at a position. */
  path: RegExp;
  /** One at a position, behind the start of a `file:` or editor URL, or behind the
   *  `/` that a URL's path has before a drive. */
  url: RegExp;
  /** The next one in prose. */
  next: RegExp;
  /** One on a Windows drive or share, at the end of a text. Case doesn't count in the
   *  paths under it. */
  anyCase: RegExp;
  /** How much of a URL can stand before the end of the folder it leads into, with
   *  each of that folder's characters escaped. */
  reach: number;
}

/** A complete link, code span or tag, by position. */
interface Span {
  kind: "link" | "autolink" | "code" | "tag";
  start: number;
  end: number;
  /** Where a link's label sits. */
  label: [start: number, end: number];
  destination: string;
  /** Where a link's title can start. */
  title: number;
}

/** Output text; `fixed` marks a web address, a kept link's destination or a path that
 *  has its one form already, which stay byte for byte even inside a label that is
 *  being shortened. */
interface Piece {
  text: string;
  fixed?: boolean;
  /** A whole code span, its backticks included. */
  code?: boolean;
  /** Where in the text a link's own characters were taken out. What stands behind
   *  one of these places never touched what is now in front of it. */
  seams?: readonly number[];
}

const SEAM: Piece = { text: "", seams: [0] };

interface Destination {
  url: string;
  /** Where the link ends. */
  end: number;
  /** The end of the text cut it off, so its line can be incomplete. */
  cut?: boolean;
}

const DRIVE = String.raw`[a-zA-Z](?::|%3[aA])[\\/]`;
const UNC = String.raw`\\\\[\w.?$-]+\\`;
/** A home folder as macOS, Linux, Git Bash, WSL and Cygwin spell it. */
const HOME = String.raw`(?:(?:(?:\/mnt|\/cygdrive)?\/[a-zA-Z])?\/(?:Users|home)|\/var\/home)\/[^\s/]|\/root\/`;
const FILE_SCHEME = /^file:/i;
/** One letter before the colon is a drive, not a scheme. */
const ANY_SCHEME = String.raw`[a-zA-Z][a-zA-Z0-9+.\-]+:`;
/** `file//` lost its colon. */
const SCHEME = new RegExp(String.raw`^(?:${ANY_SCHEME}|file\/\/)`);
const WEB = /^(?:https?|mailto):/i;
/** What stands in front of a path on this machine in a URL: a `file:` host, `file`
 *  or a remote window's whole name (`wsl+Ubuntu`) after an editor's scheme, or a
 *  parameter in the same ASCII run. Any other host is another machine. */
const URL_START = String.raw`(?:(?:[fF][iI][lL][eE]:(?:\/\/[\w.\-]*)?|${ANY_SCHEME}\/\/(?:file|(?:[^\s\\/]{0,80}\/)?[^\s\\/+]{0,80}\+[^\s\\/]{0,80}(?![^\s\\/])))[\\/]*|${ANY_SCHEME}(?:(?![<>()"'\x60|,;])[!-~]){0,300}?=)`;
/** Whitespace after the scheme makes it a word: "(File: src/a.ts)". A lone name
 *  under `/home` can be a page of a site. */
const STARTS_LOCAL = new RegExp(
  String.raw`^(?!\/(?:Users|home)\/[^/]*$)(?:[fF][iI][lL][eE]:(?!\s)|${DRIVE}|${UNC}|(?:${ANY_SCHEME}(?:\/\/)?|file\/\/)?${HOME})`,
);
const HOLDS_LOCAL = /[/=][a-z]:[\\/]|:\/\/file\//i;
/** The start of a URL that names a file under a drive or home folder. */
const USER_URL = new RegExp(`${URL_START}(?=${DRIVE}|${HOME})`, "y");
const USER_PATH = new RegExp(`${DRIVE}|${HOME}`, "y");

/** A Windows path up to its end; one space is part of it when the next word holds
 *  a separator. */
const WINDOWS_RUN =
  /(?:(?<![a-z0-9])[a-z]:|\\\\[\w.?$-]+)\\(?:[^\s<>"|`]| (?=[^\s<>"|`\\]*\\))*/gi;
const URL_SCHEME = /(?<![a-z0-9])(?:file:|[a-z][a-z0-9+.-]{1,30}:\/\/)/gi;
const SYNTAX = new RegExp(String.raw`!?\[|\]|<?${URL_SCHEME.source}`, "gi");
const DESTINATION_OPEN = /\(\s*(<?)/y;
/** What may follow a destination: an optional title, then the closing paren. */
const LINK_END =
  /\s*(?:(?:"[^"]{0,999}"|'[^']{0,999}'|\([^()]{0,999}\))\s*)?\)/y;
const ANGLE_END = /[^<>\n]*>/y;
/** Starts at a run's first space only, since each further one would reread the run. */
const TITLE = /(?<!\s)\s+(?:"[^"]*"|'[^']*')\s*$/;
/** What the end of the text can leave after a destination without a word lost. */
const UNFINISHED_END = /^(?:[#L.,;:!?*_~-]*|\s+["'(]?)$/;

const EXTENSION =
  /\.(?=[a-z0-9]*[a-z])[a-z0-9]{1,8}(?:(?::\d+){1,2}(?:-\d+)?|#\S*)?$/i;
/** The space in an account's name, when the word after it is a folder's and starts
 *  no other path, URL or bracket. "and/or" is prose that reads like one. The copy
 *  it is read from has `^` for every emphasis mark. */
const ACCOUNT_SPACE =
  /(?<![\\/:!?]|[\\/]root) (?!\^*(?:[a-z][a-z0-9+.-]*:|[\\/]|and\/or(?![\w\\/]))|!?\[|[()\],;])[^\s<>[\]"`|\\/]+[\\/]/iy;
/** Prose that reads like a folder and a name in it. */
const AND_OR = /\s[*_~]*and\/or(?![\w\\/])/i;
const NEXT_LINK = /\[[^\][\n]{0,200}\]\(/y;
const UNDERSCORE_CLOSE = /_+(?=$|[\s,)\]*~`])/y;

/** A last name, then its query or anchor. It starts at a name, since a start at
 *  every mark would reread the marks after it. */
const QUERY = /(?<![^\\/])([^\\/?#]*)[?#][^\\/]*$/;

const LINE_ANCHOR = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const LINE_NUMBER = /:L?(\d+)(?::\d+)?(?:[-–]L?(\d+)(?::\d+)?)?$/i;
/** An editor's URL that wraps its path in a parameter. */
const IN_PARAMETER =
  /^(?!file:)[a-z][a-z0-9+.-]+:\S*?=(?:[\\/]|%2f|%5c|[a-z](?::|%3a))/i;
/** The parameters behind that path, without the mark that ends a sentence. */
const PARAMETERS = /(?:&[\w.-]+=[\w%+/-]*(?:[.:][\w%+/-]+)*)+/y;
const LINE_PARAMETER = /^(?!file:)[a-z][a-z0-9+.-]+:.*[?&]line=(\d+)(?![^&#])/i;
/** A line and column as they are written after a path. */
const LINE = String.raw`(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)`;
const LINE_START = new RegExp(LINE, "iy");
/** What stands around a code span's text. The closing run starts at its first
 *  character only, since each further one would reread it. */
const SPAN_OPEN = /^[`\s]*/;
const SPAN_CLOSE = /(?<![`\s])[`\s]*$/;
/** What stays behind a path's last name. */
const PATH_TAIL = new RegExp(
  String.raw`(?:${LINE}|(?<![\\/])[\\/]+)$|${LINE_NUMBER.source}`,
  "i",
);
/** An explicit line reference that ends a label (":5", "#L5-L8", "line 5", ":5/7"),
 *  or a label that is only the number. A number in a file or folder name is none. */
const LINE_REFERENCE =
  /(?:^[\s*_~`(]*|:L?|#L|(?<![\w./\\-])(?:L|lines?\s*))[*_~`]*(\d+)(?:C\d+|[:/]\d+)?(?:\s*(?:[-–—,&]|to|and)\s*[:#]?L?\d+(?:C\d+|:\d+)?)*[\s*_~`)\]}"'.,;:!?]*$/i;
const HOME_FOLDER =
  /^(?:(?:[a-z]:|(?:\/mnt|\/cygdrive)?\/[a-z]|\/\/[^/]+\/[^/]+)?\/+(?:var\/)?(?:users|home)\/[^/]+|\/root)$/i;

/** Where a path can start in a label: one that is local as it stands, or a
 *  `/`-led one, which can also be a route. */
const LABEL_PATH = new RegExp(
  String.raw`(?<![a-zA-Z0-9/\\.])(?:[fF][iI][lL][eE]:[\\/]|[a-zA-Z][a-zA-Z0-9+.-]+:\/\/file\/|${DRIVE}|${UNC}|(?<!:)\/[^/\s])`,
  "g",
);
const HOME_PATH = new RegExp(HOME, "y");
/** Not where the path only starts like the link's; `_` can be an emphasis mark. */
const OWN_GOES_ON = /_*(?:[a-z0-9\\/-]|\.\w)/iy;
/** How far a `/`-led label path is read before it is compared with the link's. */
const MAX_ROUTE = 500;

/** A folder too general to be the user's own: a drive, a root, a host, the parent
 *  of every account, or any single folder under `/` except `/root`. */
const SHARED_FOLDER =
  /^(?:(?:[a-z]:|(?:\/mnt|\/cygdrive)?\/[a-z]|\/var|\/\/[^/]+\/[^/]+)\/(?:users|home)|[a-z]:|(?:\/mnt|\/cygdrive)\/[a-z]|\/(?!root$)[^/]+|\/\/[^/]+)$/i;
const ABSOLUTE = /^(?:[a-z]:\/|\/)./i;
/** Between two names of a folder; JSON writes `\/`. */
const SEPARATOR = String.raw`[\\/]+`;
/** A letter or digit that belongs to the name beside it. Scripts written without
 *  spaces, or with particles joined on, touch a path that has ended. Unicode
 *  lists a few accents of Latin letters with them. */
const NAME_CHAR = String.raw`(?:[\u{300}-\u{36f}]|(?![\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}])[\p{L}\p{N}\p{M}])`;
/** Right behind a compiler option that starts a word and takes its folder without a
 *  space, as in `-I/x`. The `/IC:/x` form needs the drive, since `/I/x` is a path. */
const AFTER_OPTION = String.raw`(?<=(?<!${NAME_CHAR}|[_./\\~}%@+\-])(?:-(?:[a-zA-Z]|isystem|iquote|idirafter)|\/[a-zA-Z](?=[a-zA-Z]:)))`;
/** Not after a letter or digit unless that is an option's, and a folder written from
 *  a separator not where that goes on from a path, `~`, `${HOME}` or `%HOME%`;
 *  `~~` is strikethrough. */
const FOLDER_START = String.raw`(?:(?<!${NAME_CHAR})|${AFTER_OPTION})(?!(?<=[/\\.}%]|(?<!~)~)[\\/])`;
/** Where a path or web address ends whatever stands in it. A mark such as "—" or
 *  "。" belongs to the sentence. */
const PATH_STOP = /[ <>"`|,;]|[^ -~\p{L}\p{N}\p{M}]/uy;
const ADDRESS_STOP = /[ <>"`|]|[^ -~\p{L}\p{N}\p{M}]/uy;
/** An extension that no name goes on from. In a path written with `/`, a backslash
 *  after it is an escape such as `\n`. */
const EXTENSION_END = new RegExp(
  String.raw`\.(?=[a-zA-Z0-9]*[a-zA-Z])[a-zA-Z0-9]{1,8}(?!${NAME_CHAR}|[_%./\-]|\\(?<!\/[^\\/]*\\))`,
  "uy",
);
const NAME_GOES_ON = String.raw`(?:${NAME_CHAR}|%(?!2[fF]|5[cC])[0-9a-fA-F]{2})`;
/** Not where the folder's name goes on ("app2", "app-old", "app.bak", "app%20x"), an
 *  escaped mark in a path written with `/` included when more name follows it. A
 *  drive after a mark starts another path. */
const FOLDER_END = String.raw`(?!${NAME_GOES_ON}|(?:[-_.@+]+|(?<=\/[^\\/]*)\\[_*([~](?:\\?[-_.@+*([~])*)(?![a-zA-Z]:[\\/])${NAME_GOES_ON})`;
/** The backslash of a mark that Markdown would read. */
const ESCAPED_MARK = /\\(?=[_*()[\]~])/g;
/** The start of a name inside a folder: a glob, a closing mark or a sentence's
 *  punctuation is none. */
const NAME_START = /(?:\\?[._@$([{-])*[\p{L}\p{N}\p{M}]|\.{1,2}[\\/]/uy;
/** What goes on from an own folder in a URL: a path in it, a query or a line. In a
 *  folder written with `/` a backslash is an escape. */
const FOLDER_GOES_ON = /[/?#&]|\\(?<!\/[^\\/]*\\)|%2f|%5c|:\d/iy;
/** What a destination that is a folder itself can end in: a separator, then a
 *  query, a further parameter or a line. */
const AFTER_FOLDER = /^[\\/]*(?:[?#&][^\\/]*|:[\d:-]+)?$/;

const FENCE =
  /^[\s>]*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,}|~{3,})[^\S\r\n]*([^\r\n]*)/;
/** A fence label that marks prose, so a fence around a whole answer is only a
 *  wrapper. */
const PROSE_INFO = /^(?:md|markdown|text|plaintext|txt|(?:git)?commit)?$/i;
/** The labels of a first fence that is a wrapper whatever it holds. */
const MARKDOWN_INFO = /^(?:md|markdown)$/i;
/** A reference definition ends after its destination and an optional title; a line
 *  that goes on is prose. */
const DEFINITION =
  /^[\s>]*\[(?!\^)([^\][]{1,999})\]:[^\S\n]*(?:<([^<>\n]+)>|([^\s<>]+))(?:[^\S\n]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*$/;
/** What can be a reference's id, as `DEFINITION` reads one. */
const REFERENCE_ID = /\[([^\][]{1,999})\]/g;
const NO_DEFINITIONS: ReadonlyMap<string, string> = new Map();
const BLANK = /^[\s>]*$/;
const QUOTED = /^\s*>/;
/** A line that starts its own block, so no inline span reaches it from above. */
const BLOCK_START = /^[\s>]*(?:[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|\|)/;
/** Text without any of these holds nothing to clean. */
const MAY_HOLD_LOCAL =
  /file[:/]|[a-z](?::|%3a)(?:[\\/]|%[25])|\\\\|\/(?:Users|home|root)\/|%2f/i;

/** Whether a trimmed line closes a fence opened with `marks`. */
const isClose = (line: string, marks: string) =>
  line.startsWith(marks) && !line.replaceAll(marks[0], "");

/** `regex.exec` from one position. */
function at(regex: RegExp, text: string, index: number) {
  regex.lastIndex = index;
  return regex.exec(text);
}

/** The escapes of whole UTF-8 characters, so one that is cut off spoils no other. */
const ESCAPES =
  /(?:%[0-7][0-9a-f]|%[cd][0-9a-f]%[89ab][0-9a-f]|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-7](?:%[89ab][0-9a-f]){3})+/gi;

/** `location` with its escapes decoded; a stray `%` stays as written. */
const decoded = (location: string) =>
  location.replace(ESCAPES, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });

/** One name of a folder, in any case when `anyCase`, its spaces and marks as
 *  Markdown, a shell or a URL can escape them. Every character is written by its
 *  code point, so none of them is regex syntax. */
function nameSource(name: string, anyCase: boolean): string {
  const literal = (c: string) => `\\u{${c.codePointAt(0)?.toString(16)}}`;
  return Array.from(name, (c) => {
    if (c === " ") return String.raw`(?:\\? |%20)`;
    if (/[!-/:-@[-`{-~]/.test(c)) return String.raw`\\?` + literal(c);
    if (!anyCase) return literal(c);
    return `[${literal(c.toLowerCase())}${literal(c.toUpperCase())}]`;
  }).join("");
}

/** The spellings of one absolute folder, given with `/` between its names. */
function folderSource(
  folder: string,
  kind: "home" | "project" | "checkout",
): string {
  const drive = /^([a-z]):/i.exec(folder)?.[1];
  const share = folder.startsWith("//");
  const names = folder
    .split("/")
    .filter(Boolean)
    .slice(drive ? 1 : 0);
  let root = "";
  let first = String.raw`\/`;
  if (share) first = String.raw`[\\/]{2,}`;
  if (drive) {
    const letter = nameSource(drive, true);
    // `\\?\` and `\\.\` are Windows' own prefixes of a drive path; `//c/` is how
    // permission rules and Docker mounts write one.
    root = String.raw`(?:(?:[\\/]{2,4}[?.][\\/]{1,2})?${letter}:|(?:\/mnt|\/cygdrive|(?<!:)\/)?\/${letter})`;
    first = SEPARATOR;
  }
  // macOS links these two into `/private`, and git prints where they lead.
  if (/^\/(?:var|tmp)\//.test(folder)) root = String.raw`(?:\/private)?`;
  const spelled = names.map((name, i) => {
    const before = i === 0 ? first : SEPARATOR;
    const source = nameSource(name, !!drive || share);
    if (kind === "home" || i < names.length - 1) return before + source;
    return kind === "project"
      ? `(${before})(${source})`
      : `${before}(${source})`;
  });
  return root + spelled.join("");
}

function compileFolders({
  projects,
  checkouts = [],
  home,
}: UserFolders): FolderPatterns | null {
  // The sort is stable, so of one folder given twice the first kind here counts.
  const given = [
    { path: home ?? "", kind: "home" as const },
    ...projects.map((path) => ({ path, kind: "project" as const })),
    ...checkouts.map((path) => ({ path, kind: "checkout" as const })),
  ];
  const own = given
    .map(({ path, kind }) => {
      const folder = path.replaceAll("\\", "/").replace(/\/$/, "");
      return { folder, kind: HOME_FOLDER.test(folder) ? "home" : kind };
    })
    .filter(
      ({ folder }) => ABSOLUTE.test(folder) && !SHARED_FOLDER.test(folder),
    )
    .sort((a, b) => b.folder.length - a.folder.length);
  if (own.length === 0) return null;
  const sources = own.map(({ folder, kind }) => folderSource(folder, kind));
  const folder = `(?:${sources.join("|")})${FOLDER_END}`;
  const windows = sources.filter((_, i) =>
    /^(?:[a-z]:|\/\/)/i.test(own[i].folder),
  );
  return {
    // Without one, `(?!)` matches nothing.
    anyCase: new RegExp(`(?:${windows.join("|") || "(?!)"})$`, "u"),
    // A UTF-16 unit is up to three escaped bytes, and `URL_START` reads about 400.
    reach: 500 + 9 * own[0].folder.length,
    path: new RegExp(folder, "uy"),
    url: new RegExp(
      String.raw`(?:${URL_START}|${ANY_SCHEME}(?!\/\/[^\\/:]+\/)[\\/]*|\/(?=[a-zA-Z]:))${folder}`,
      "uy",
    ),
    next: new RegExp(FOLDER_START + folder, "gu"),
  };
}

/** The own folder that a path or URL at `start` leads into. */
function ownFolderAt(
  folders: FolderPatterns | null,
  text: string,
  start: number,
): RegExpExecArray | null {
  if (!folders) return null;
  return at(folders.path, text, start) ?? at(folders.url, text, start);
}

/** Where that folder ends, or -1. */
function ownFolderEnd(
  folders: FolderPatterns | null,
  text: string,
  start: number,
): number {
  const m = ownFolderAt(folders, text, start);
  return m ? start + m[0].length : -1;
}

/** Whether a destination is an own folder itself and nothing in it. */
function isOwnFolderAlone(destination: string, folders: FolderPatterns | null) {
  const url = decoded(destination);
  const end = ownFolderEnd(folders, url, 0);
  return end !== -1 && AFTER_FOLDER.test(url.slice(end));
}

/** What stands for the own folder `m`, and where the text goes on after it: `~` for
 *  the home folder, `.../` and its last name for another checkout, and for a project
 *  its last name, or nothing when a name inside it comes next. `separator` is how
 *  the text writes the one behind the folder, when that can differ from the
 *  folder's own. */
function folderForm(
  m: RegExpExecArray,
  text: string,
  end: number,
  separator?: string,
): [form: string, end: number] {
  const [name, before] = m.slice(1).filter(Boolean).reverse();
  if (!name) return ["~", end];
  if (!before) return [`.../${name}`, end];
  // Any other separator than the folder's own is an escape after it, as in `\n`.
  const next = separator ?? before;
  const inside =
    text.startsWith(next, end) && at(NAME_START, text, end + next.length);
  return inside ? ["", end + next.length] : [name, end];
}

/** Whether only the user's own machine can open a link's destination. */
function isLocal(destination: string, folders: FolderPatterns | null): boolean {
  const url = decoded(destination);
  if (WEB.test(url)) return false;
  return (
    ownFolderEnd(folders, url, 0) !== -1 ||
    STARTS_LOCAL.test(url) ||
    HOLDS_LOCAL.test(url) ||
    !!at(USER_URL, url, 0)
  );
}

const withoutLine = (path: string) =>
  path.replace(QUERY, "$1").replace(LINE_NUMBER, "");

/** The path a destination names: `/` between folders, no scheme, query or line. */
function pathOf(destination: string): string {
  let path = destination;
  if (FILE_SCHEME.test(path)) {
    path = path
      .replace(/^file:(?:\/\/[\w.-]*(?=\/))?\/*(?=[a-z](?::|%3a)|\/)/i, "")
      .replace(FILE_SCHEME, "");
  } else if (SCHEME.test(path)) {
    // An editor's URL wraps the path, as its own path or in a parameter.
    const url = decoded(path);
    path =
      /(?<==)(?:[a-z]:[\\/]|\/)[^&]*|(?<=\/)[a-z]:[\\/].*|(?<=:\/\/file)\/(?!\/*[a-z]:).*|\/(?:Users|home)\/.*/i.exec(
        url,
      )?.[0] ?? url;
  }
  path = withoutLine(path);
  // In a path written with backslashes they are separators, never escapes.
  if (!/^(?:[a-z]:|\\)\\/i.test(path)) path = path.replace(ESCAPED_MARK, "");
  return decoded(path).replaceAll("\\", "/");
}

/** A destination that leads into an own folder in that folder's form, without its
 *  query and line, or null for any other. */
function ownPath(
  destination: string,
  folders: FolderPatterns | null,
): string | null {
  const url = decoded(destination);
  const m = ownFolderAt(folders, url, 0);
  if (!m) return null;
  let path = url.slice(m[0].length);
  if (IN_PARAMETER.test(destination)) path = path.replace(/&.*/, "");
  // An editor can encode the mark before its query. In any other destination an
  // encoded one belongs to a name.
  path =
    SCHEME.test(destination) && !FILE_SCHEME.test(destination)
      ? withoutLine(path)
      : decoded(withoutLine(destination)).slice(m[0].length);
  if (!/(?:[a-z]:|^\\)\\/i.test(m[0])) path = path.replace(ESCAPED_MARK, "");
  path = path.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  const [form, end] = folderForm(m, path, 0, "/");
  return form + path.slice(end);
}

/** A removed link's label. A code span in it that is only the end of a path in another
 *  checkout or the home folder gets the front of that path's one form, since it would
 *  read as a path in the project. That front replaces a leading `./`; its other
 *  characters stay, its line included. */
function withFronts(
  label: Piece[],
  destination: string,
  folders: FolderPatterns | null,
): Piece[] {
  if (!folders || !label.some((p) => p.code)) return label;
  const m = ownFolderAt(folders, decoded(destination), 0);
  if (!m) return label;
  const [name = "", before] = m.slice(1).filter(Boolean).reverse();
  if (before) return label;
  const anyCase = folders.anyCase.test(m[0]);
  const namesOf = (path: string) =>
    (anyCase ? path.toLowerCase() : path).split(/[\\/]+/);
  // A backslash left in it escapes a mark of the checkout's name.
  const own = (ownPath(destination, folders) ?? "").replaceAll("\\", "");
  const [sign, ...names] = own.split("/");
  const above = m[0].slice(0, m[0].length - name.length);
  // Without the drive or scheme, since a whole path is shortened as any other.
  const whole = [
    ...namesOf(above).filter((n) => n && !n.endsWith(":")),
    ...names.flatMap(namesOf),
  ];
  return label.map((piece) => {
    if (!piece.code) return piece;
    const open = SPAN_OPEN.exec(piece.text)?.[0] ?? "";
    const shown = piece.text.slice(open.length).replace(SPAN_CLOSE, "");
    const close = piece.text.slice(open.length + shown.length);
    const path = shown.replace(/^\.[\\/]+/, "");
    const parts = namesOf(path.replace(PATH_TAIL, ""));
    const start = whole.length - parts.length;
    if (start < 0 || parts.some((part, i) => part !== whole[start + i]))
      return piece;
    const missing = names.length - parts.length;
    if (missing >= 0) {
      const front = [sign, ...names.slice(0, missing), ""].join("/");
      return { text: open + front + path + close, fixed: true };
    }
    // It names folders above the own one too, which that form leaves out.
    let rest = path;
    for (let i = missing; i < 0; i++) rest = rest.replace(/^[\\/]*[^\\/]*/, "");
    const text = name ? rest.replace(/^[\\/]+/, `${sign}/`) : sign + rest;
    return { text: open + text + close, fixed: true };
  });
}

/** The path of a destination in an own folder in that folder's form, and only the
 *  last segment of any other. A home folder itself is `~`, since its name is the
 *  account's. */
function shortDestination(
  destination: string,
  folders: FolderPatterns | null,
): string {
  const own = ownPath(destination, folders);
  if (own !== null) return own;
  // A path taken from JSON or code has its separators doubled.
  const path = pathOf(destination)
    .replace(/(?!^)\/+/g, "/")
    .replace(/\/$/, "");
  if (HOME_FOLDER.test(path)) return "~";
  return path.slice(path.lastIndexOf("/") + 1);
}

/** A destination's line as `:5` or `:5-8`, unless `label` already ends by naming
 *  the start line. */
function lineSuffix(destination: string, label = ""): string {
  const m =
    LINE_PARAMETER.exec(destination) ??
    LINE_ANCHOR.exec(destination) ??
    LINE_NUMBER.exec(destination);
  // Only the label's end is read, so nested labels stay cheap.
  if (!m || LINE_REFERENCE.exec(label.slice(-200))?.[1] === m[1]) return "";
  return m[2] ? `:${m[1]}-${m[2]}` : `:${m[1]}`;
}

/** Everything the lexer would spend time on, or read a path's own characters as,
 *  becomes inert. Emphasis and unclosed `<!` or `<?` are quadratic there, and the
 *  backslashes of a Windows path would read as escapes. `^` is what they become,
 *  since no scheme or name is read past it. */
function sourceOf(
  text: string,
  folders: FolderPatterns | null = null,
  open = false,
): Source {
  const view = text
    .replace(WINDOWS_RUN, (run) => run.replaceAll("\\", "/"))
    // A backtick stays: inside code its backslash is literal.
    .replace(/\\[!-/:-@[-_{-~]/g, "^^")
    .replace(/[*_~]|<(?=[!?])/g, "^");
  return { text, view, open, folders };
}

/** Two ids that Markdown reads as one have one key. Never taken from a view, where
 *  `x_y` and `x~y` look the same. */
const referenceKey = (id: string) =>
  id.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase().toLowerCase();

/** The definitions a text can refer to. */
function definitionsIn(
  text: string,
  definitions: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (definitions.size === 0) return definitions;
  const known = new Map<string, string>();
  for (const [, id] of text.matchAll(REFERENCE_ID)) {
    const key = referenceKey(id);
    const url = definitions.get(key);
    if (url !== undefined) known.set(key, url);
  }
  return known;
}

/** Where an inline destination in a link's `(…)` sits, which starts at `open`. */
function destinationIn(
  { view }: Source,
  open: number,
  end: number,
): [start: number, end: number] {
  const angle = at(DESTINATION_OPEN, view, open)?.[1];
  const start = DESTINATION_OPEN.lastIndex;
  const length = view.slice(start, end - 1).search(angle ? />/ : /[ \t\n]/);
  return [start, length === -1 ? end - 1 : start + length];
}

/** The complete links, code spans and tags of a text, in order. A reference whose id
 *  only looks like a known one in the view is a link without a destination. */
function spansOf(
  source: Source,
  definitions: ReadonlyMap<string, string>,
): Span[] {
  const { text } = source;
  const lexer = new Lexer({ gfm: false });
  if (definitions.size > 0)
    for (const { index, 1: id } of text.matchAll(REFERENCE_ID)) {
      if (!definitions.has(referenceKey(id))) continue;
      // The lexer looks up the id as the view has it.
      const seen = source.view.slice(index + 1, index + 1 + id.length);
      lexer.tokens.links[referenceKey(seen)] = { href: "", title: "" };
    }
  const spans: Span[] = [];
  let start = 0;
  for (const token of lexer.inlineTokens(source.view)) {
    const end = start + token.raw.length;
    const span = (
      kind: Span["kind"],
      label: Span["label"],
      destination = "",
      title = end,
    ) => spans.push({ kind, start, end, label, destination, title });
    if (token.type === "codespan") span("code", [start, start]);
    else if (token.type === "html") span("tag", [start, start]);
    else if (token.type === "link" && token.raw[0] === "<")
      span("autolink", [start, start], text.slice(start + 1, end - 1));
    else if (token.type === "link" || token.type === "image") {
      // The view holds no escaped bracket, so the token's text is the label as
      // written.
      const from = start + (token.type === "image" ? 2 : 1);
      const to = from + token.text.length;
      if (source.view[to + 1] === "(") {
        const inline = destinationIn(source, to + 1, end);
        span("link", [from, to], text.slice(...inline), inline[1]);
      } else {
        // `[label][id]`; in `[label][]` and `[label]` the label is the id.
        const id = text.slice(to + 2, end - 1) || text.slice(from, to);
        span("link", [from, to], definitions.get(referenceKey(id)));
      }
    }
    start = end;
  }
  return spans;
}

/** Whether the emphasis mark at `i` closes a run rather than belonging to a name
 *  such as `a_b.ts` or `__init__.py`. */
function closesEmphasis(text: string, i: number): boolean {
  if (text[i] === "~") return text[i + 1] === "~";
  // Only a run's first mark is tested, and one that starts a name closes nothing.
  if (text[i] === "_")
    return !/[\\/_]/.test(text[i - 1]) && !!at(UNDERSCORE_CLOSE, text, i);
  return text[i] === "*";
}

/** Where a path or URL written in prose ends: with its line, with a file's
 *  extension and an editor's parameters, or before a character that is not part of a
 *  path. */
function pathEnd(source: Source, start: number, limit: number): number {
  const { text, view } = source;
  const depth = { ")": 0, "]": 0 };
  // An own folder is known to end there, whatever its name holds.
  const known = ownFolderEnd(source.folders, text, start);
  if (known !== -1 && !at(FOLDER_GOES_ON, text, known))
    return Math.min(known, limit);
  // Neither a port nor a dot in a URL's start ends its path.
  const inUrl = at(USER_URL, text, start) ? USER_URL.lastIndex : start;
  let i = Math.min(Math.max(inUrl, known), limit);
  for (; i < limit; i++) {
    const c = view[i];
    if (c === " ") {
      if (!at(ACCOUNT_SPACE, view, i)) break;
      if (!HOME_FOLDER.test(pathOf(text.slice(start, i)))) break;
    } else if (at(PATH_STOP, text, i)) break;
    else if (c === "^" && closesEmphasis(text, i)) break;
    else if ((c === ":" || c === "#") && at(LINE_START, text, i))
      return LINE_START.lastIndex;
    else if (c === "." && at(EXTENSION_END, text, i)) {
      const end = EXTENSION_END.lastIndex;
      const next = view[end];
      const closes = (next === ")" || next === "]") && depth[next] > 0;
      const line = at(LINE_START, text, end);
      // An account's name can go on after a space.
      if (closes || next === " ") continue;
      if (line) return LINE_START.lastIndex;
      const more =
        next === "&" &&
        IN_PARAMETER.test(text.slice(start, end)) &&
        at(PARAMETERS, text, end);
      return more ? Math.min(PARAMETERS.lastIndex, limit) : end;
    } else if (c === "(") depth[")"]++;
    else if (c === "[") {
      if (at(NEXT_LINK, view, i)) break;
      depth["]"]++;
    } else if ((c === ")" || c === "]") && --depth[c] < 0) break;
  }
  while (i > start && /[.:!?'_]/.test(text[i - 1])) i--;
  return i;
}

/** The `)` that closes a link whose destination starts at `from`, on its line and
 *  before the next link, or -1. */
function closingParen(view: string, from: number, limit: number): number {
  let depth = 0;
  for (let i = from; i < limit && view[i] !== "\n"; i++) {
    if (view[i] === "]" && view[i + 1] === "(") break;
    if (view[i] === "(") depth++;
    else if (view[i] === ")" && depth-- === 0) return i;
  }
  return -1;
}

/** Whether the link whose destination starts at `from` stands in parentheses that
 *  its line leaves open. Only so far back that many links stay cheap. */
function isInParens(view: string, from: number): boolean {
  // The link's own parenthesis comes first.
  let depth = 1;
  for (let i = from - 1; i >= from - 500 && i >= 0 && view[i] !== "\n"; i--) {
    if (view[i] === ")") depth++;
    else if (view[i] === "(" && depth-- === 0) return true;
  }
  return false;
}

/** Whether `whole` is still one path although the reader stopped at a space, after
 *  `read`. In an `isComplete` link a few words are a name unless they read as a
 *  sentence. An own folder's name (`isOwn`) is known to have ended, so only a word
 *  with a separator right behind it makes a longer path. */
function readsAsPath(
  whole: string,
  read: string,
  isComplete: boolean,
  isOwn: boolean,
): boolean {
  const rest = whole.slice(read.length);
  if (AND_OR.test(rest)) return false;
  if (isOwn && !/^\s[^\s\\/]+[\\/]/.test(rest)) return false;
  if (!isOwn && HOME_FOLDER.test(pathOf(read)) && !/\s\S*\s/.test(rest))
    return true;
  if (EXTENSION.test(read)) return false;
  if (EXTENSION.test(whole) || /[\\/][^\s\\/]*$/.test(whole)) return true;
  if (!isComplete || isOwn) return false;
  return /^\S*(?:\s+\S+){1,3}$/.test(rest) && !/[,;:!?]\s/.test(rest);
}

/** The destination of a link the lexer refused: raw spaces, no closing paren, or
 *  cut off by the end of the text. As a path in prose it ends at `end`, and
 *  whatever follows it stays in the text. */
function refusedDestination(
  source: Source,
  from: number,
  end: number,
  angle: boolean,
  limit: number,
): Destination {
  const { text, view } = source;
  const url = text.slice(from, end);
  if (at(LINK_END, view, end) && LINK_END.lastIndex <= limit)
    return { url, end: LINK_END.lastIndex };
  if (angle && at(ANGLE_END, view, from) && ANGLE_END.lastIndex <= limit) {
    const close = ANGLE_END.lastIndex;
    return { url: text.slice(from, close - 1), end: close };
  }
  const close = closingParen(view, from, limit);
  if (close !== -1) {
    const whole = text.slice(from, close).replace(TITLE, "");
    const isOwn = isOwnFolderAlone(url, source.folders);
    if (readsAsPath(whole, url, !isInParens(view, from), isOwn))
      return { url: whole, end: close + 1 };
  }
  const isLast = source.open && limit === text.length;
  if (isLast && UNFINISHED_END.test(text.slice(end)))
    return { url, end: text.length, cut: true };
  return { url, end };
}

/** How many characters of the label at `start` spell the link's own path or a
 *  folder of it. This knows where a path with spaces ends. */
function ownLength(label: string, start: number, own: string): number {
  let length = 0;
  let i = start;
  for (let k = 0; k < own.length; k++, i++) {
    // An escaped mark of the path.
    if (label[i] === "\\" && own[k] !== "/" && label[i + 1] === own[k]) i++;
    const c = label[i] === "\\" ? "/" : label[i];
    if (c?.toLowerCase() !== own[k].toLowerCase()) break;
    const folder = k + 1 === own.length || own[k + 1] === "/";
    if (folder && !at(OWN_GOES_ON, label, i + 1)) length = i + 1 - start;
  }
  return length;
}

/** Whether a `/`-led path is the link's own path or a folder of it. A single
 *  segment is too general to tell from a route. */
function isOwnFolder(path: string, own: string): boolean {
  const folder = pathOf(path).replace(/\/+$/, "");
  return (
    /^\/[^/]+\/./.test(folder) &&
    (own === folder || own.startsWith(`${folder}/`))
  );
}

/** Where the path at `start` of a label ends, or -1 when it is a route that has to
 *  stay. */
function labelPathEnd(
  source: Source,
  start: number,
  own: string,
  homes: boolean,
): number {
  const { text } = source;
  const isRoute = text[start] === "/" && !(homes && at(HOME_PATH, text, start));
  const length = ownLength(text, start, own);
  if (
    length > 0 &&
    (!isRoute || isOwnFolder(text.slice(start, start + length), own))
  )
    return start + length;
  if (!isRoute) return pathEnd(source, start, text.length);
  const end = pathEnd(source, start, Math.min(text.length, start + MAX_ROUTE));
  return isOwnFolder(text.slice(start, end), own) ? end : -1;
}

/** A path or URL in a text in its short form, with its line as it is written, or as
 *  `:5` for `#L5` and an editor's parameter. A path that isn't in a URL is only cut,
 *  never decoded, as in the text around it. */
function shortPath(path: string, folders: FolderPatterns | null): string {
  const tail = IN_PARAMETER.test(path) ? "" : (PATH_TAIL.exec(path)?.[0] ?? "");
  const line = !tail || tail[0] === "#" ? lineSuffix(path) : tail;
  const m = folders && at(folders.path, path, 0);
  if (!m) return shortDestination(path, folders) + line;
  const plain = path.slice(0, path.length - tail.length);
  const [form, end] = folderForm(m, plain, m[0].length);
  return form + plain.slice(end) + line;
}

/** A label's text with its local paths shortened. A `/`-led path counts only when it
 *  is the link's `own` or, with `homes`, under a home folder. */
function shortenLabel(
  { text: label, seams = [] }: Piece,
  own: string,
  homes: boolean,
  folders: FolderPatterns | null,
): Piece {
  const source = sourceOf(label, folders);
  const moved: number[] = [];
  let out = "";
  let pos = 0;
  let from = 0;
  let next = 0;
  /** Adds the text up to `end`, and the seams in it. */
  const keep = (end: number) => {
    for (; next < seams.length && seams[next] <= end; next++)
      if (seams[next] >= pos) moved.push(out.length + seams[next] - pos);
    out += label.slice(pos, end);
  };
  for (;;) {
    const start = at(LABEL_PATH, label, from)?.index;
    if (start === undefined) break;
    const end = labelPathEnd(source, start, own, homes);
    from = end > start ? end : start + 1;
    if (end <= start) continue;
    keep(start);
    out += shortPath(label.slice(start, end), folders);
    pos = end;
  }
  keep(label.length);
  return { text: out, seams: moved };
}

const textOf = (pieces: Piece[]) => pieces.map((p) => p.text).join("");

/** `pieces` with neighbours that may be rewritten made one, since a path can sit
 *  across two. */
function joinPieces(pieces: Piece[]): (Piece & { seams: number[] })[] {
  const joined: (Piece & { seams: number[] })[] = [];
  for (const { text, fixed, seams = [] } of pieces) {
    let last = joined.at(-1);
    if (!last || last.fixed || fixed) {
      last = { text: "", fixed, seams: [] };
      joined.push(last);
    }
    for (const seam of seams) last.seams.push(last.text.length + seam);
    last.text += text;
  }
  return joined;
}

/** `shortenLabel` over a label's pieces, leaving the fixed ones alone. */
const shortenPieces = (
  pieces: Piece[],
  own: string,
  homes: boolean,
  folders: FolderPatterns | null,
): Piece[] =>
  joinPieces(pieces).map((p) =>
    p.fixed ? p : shortenLabel(p, own, homes, folders),
  );

/** What a local link leaves behind. A cut-off destination names no whole path, so
 *  nothing is taken from it, and the label's home paths are shortened instead. */
function unlinked(
  label: Piece[],
  { url, cut = false }: Destination,
  folders: FolderPatterns | null,
): Piece[] {
  if (cut) return [SEAM, ...shortenPieces(label, "", true, folders)];
  const shown = textOf(label).trim()
    ? shortenPieces(
        withFronts(label, url, folders),
        pathOf(url),
        false,
        folders,
      )
    : [{ text: shortDestination(url, folders) }];
  return [SEAM, ...shown, { text: lineSuffix(url, textOf(shown)) }, SEAM];
}

/** Whether a `file:` or editor URL points under an own folder. A prefix decides, so
 *  a long run without spaces is not reread per URL. */
const isOwnUrl = (url: string, folders: FolderPatterns | null) =>
  folders !== null &&
  ownFolderEnd(folders, decoded(url.slice(0, folders.reach)), 0) !== -1;

/** The same for any drive or home folder. */
const isUserUrl = (url: string, folders: FolderPatterns | null) =>
  !WEB.test(url) &&
  (!!at(USER_URL, decoded(url.slice(0, 300)), 0) || isOwnUrl(url, folders));

/** Where a web address ends, brackets that belong to it included. */
function addressEnd(text: string, start: number, limit: number): number {
  let depth = 0;
  let i = start;
  for (; i < limit && !at(ADDRESS_STOP, text, i); i++) {
    if (/[([]/.test(text[i])) depth++;
    else if (/[)\]]/.test(text[i]) && --depth < 0) break;
  }
  return i;
}

/** A tag, a title or a code span with the bare URLs in it that `isMeant` accepts
 *  shortened. */
function shortenUrls(
  text: string,
  folders: FolderPatterns | null,
  isMeant: typeof isUserUrl,
): Piece[] {
  const source = sourceOf(text, folders);
  const pieces: Piece[] = [];
  let pos = 0;
  let from = 0;
  for (;;) {
    const start = at(URL_SCHEME, source.view, from)?.index;
    if (start === undefined) return [...pieces, { text: text.slice(pos) }];
    from = URL_SCHEME.lastIndex;
    const rest = text.slice(start);
    const fixed = WEB.test(rest);
    if (!fixed && !isMeant(rest, folders)) continue;
    pieces.push({ text: text.slice(pos, start) });
    pos = fixed
      ? addressEnd(text, start, text.length)
      : pathEnd(source, start, text.length);
    const url = text.slice(start, pos);
    pieces.push({ text: fixed ? url : shortPath(url, folders), fixed });
    from = pos;
  }
}

/** `text` with the user's own folders in their short form. A folder also starts at
 *  one of the `seams`, or behind one `/` there, whatever stands in front of it.
 *  Everything else stays byte for byte. */
function shortenOwnFolders(
  text: string,
  folders: FolderPatterns,
  seams: readonly number[],
): string {
  let out = "";
  let pos = 0;
  let seam = 0;
  let next = at(folders.next, text, 0);
  for (;;) {
    if (next && next.index < pos) next = at(folders.next, text, pos);
    let m = next;
    for (; seam < seams.length && seams[seam] < (next?.index ?? Infinity); ) {
      const start = seams[seam++];
      if (start < pos) continue;
      let found = at(folders.path, text, start);
      if (!found && text[start] === "/")
        found = at(folders.path, text, start + 1);
      if (!found) continue;
      m = found;
      break;
    }
    if (!m) return out + text.slice(pos);
    const [form, end] = folderForm(m, text, m.index + m[0].length);
    out += text.slice(pos, m.index) + form;
    pos = end;
  }
}

/** One run of prose without its local links: no fenced code, and no block boundary
 *  an inline span could not cross. `atEnd`: the text ends here, so its last link can
 *  be cut off. */
function cleanInline(
  text: string,
  definitions: ReadonlyMap<string, string>,
  folders: FolderPatterns | null,
  atEnd: boolean,
): Piece[] {
  const source = sourceOf(text, folders, atEnd);
  const { view } = source;
  const spans = spansOf(source, definitions);
  const pieces: Piece[] = [];
  /** The pieces that hold an unclosed `[`. */
  const opens: number[] = [];
  let pos = 0;
  let next = 0;

  const keep = (end: number, fixed = false) => {
    if (end > pos) pieces.push({ text: text.slice(pos, end), fixed });
    pos = end;
  };
  /** The next span: what a path or a refused destination never reaches into. */
  const limitFrom = (index: number) => {
    // A refused `<…>` destination can read as an autolink of its own.
    const ahead = spans[next]?.start < index ? next + 1 : next;
    return spans[ahead]?.start ?? text.length;
  };

  const span = (s: Span) => {
    if (s.kind === "tag" || s.kind === "code") {
      const isCode = s.kind === "code";
      const isMeant = isCode ? isOwnUrl : isUserUrl;
      const shown = shortenUrls(text.slice(pos, s.end), folders, isMeant);
      if (isCode && shown.length === 1) shown[0].code = true;
      pieces.push(...shown);
    } else if (s.kind === "autolink" && isUserUrl(s.destination, folders))
      pieces.push({ text: shortPath(s.destination, folders) }, SEAM);
    else if (s.kind === "link") {
      const label = cleanInline(
        text.slice(...s.label),
        definitions,
        folders,
        false,
      );
      if (isLocal(s.destination, folders))
        pieces.push(
          ...unlinked(label, { url: s.destination, end: s.end }, folders),
        );
      else {
        keep(s.label[0]);
        pieces.push(...label);
        pos = s.label[1];
        keep(s.title, true);
        const title = text.slice(pos, s.end);
        pieces.push(...shortenUrls(title, folders, isUserUrl));
      }
    } else keep(s.end, s.kind === "autolink");
    pos = s.end;
  };

  /** A `]` outside every complete link. */
  const closeLabel = (end: number) => {
    const open = opens.pop();
    const angle = at(DESTINATION_OPEN, view, end)?.[1];
    if (angle === undefined) return keep(end);
    const from = DESTINATION_OPEN.lastIndex;
    const limit = limitFrom(from);
    const stop = pathEnd(source, from, limit);
    const url = text.slice(from, stop);
    if (!isLocal(url, folders)) keep(end);
    else if (open !== undefined) {
      const found = refusedDestination(source, from, stop, !!angle, limit);
      pieces.push(...unlinked(pieces.splice(open).slice(1), found, folders));
      pos = found.end;
    } else if (at(USER_PATH, text, from)) {
      // No link, so only the user's folder goes.
      keep(from);
      pieces.push({ text: shortPath(url, folders) });
      pos = stop;
    } else keep(end);
  };

  const bareUrl = (token: string, end: number) => {
    const angle = token[0] === "<";
    const start = pos + (angle ? 1 : 0);
    const limit = limitFrom(start);
    if (WEB.test(token.slice(start - pos))) {
      keep(start);
      return keep(addressEnd(text, start, limit), true);
    }
    if (!isUserUrl(text.slice(start), folders)) return keep(end);
    let stop = pathEnd(source, start, limit);
    let after = stop;
    if (angle && at(ANGLE_END, view, start) && ANGLE_END.lastIndex <= limit) {
      after = ANGLE_END.lastIndex;
      stop = after - 1;
    } else keep(start);
    pieces.push({ text: shortPath(text.slice(start, stop), folders) }, SEAM);
    pos = after;
  };

  /** Everything up to `until`, which holds no complete link, code or tag. */
  let mark = at(SYNTAX, view, 0);
  const prose = (until: number) => {
    for (;;) {
      if (mark && mark.index < pos) mark = at(SYNTAX, view, pos);
      if (!mark || mark.index >= until) break;
      keep(mark.index);
      const end = pos + mark[0].length;
      if (mark[0] === "]") closeLabel(end);
      else if (mark[0].endsWith("[")) {
        opens.push(pieces.length);
        keep(end);
      } else bareUrl(mark[0], end);
    }
    if (pos < until) keep(until);
  };

  for (; next < spans.length; next++) {
    prose(spans[next].start);
    if (spans[next].start >= pos) span(spans[next]);
  }
  prose(text.length);
  return pieces;
}

/** One run of prose without its local links and own folders. The folders come last
 *  and outermost, since a label is first compared with its link's whole path. */
function cleanProse(
  text: string,
  definitions: ReadonlyMap<string, string>,
  folders: FolderPatterns | null,
  atEnd: boolean,
): string {
  const pieces = cleanInline(text, definitions, folders, atEnd);
  if (!folders) return textOf(pieces);
  return joinPieces(pieces)
    .map((p) =>
      p.fixed ? p.text : shortenOwnFolders(p.text, folders, p.seams),
    )
    .join("");
}

interface Block {
  kind: "prose" | "code" | "definition";
  text: string;
}

/** One line of Markdown, with the fence it could open: its marks and its label. */
interface Line {
  text: string;
  quoted: boolean;
  fence: { marks: string; label: string } | null;
  /** The next line with a fence outside a quote. */
  next: Line | null;
}

const isBlank = (line: Line) => !line.text.trim();

function linesOf(text: string): Line[] {
  const lines = (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((line): Line => {
    const [, marks, label = ""] = FENCE.exec(line) ?? [];
    const opens = marks && !(marks[0] === "`" && label.includes("`"));
    return {
      text: line,
      quoted: QUOTED.test(line),
      fence: opens ? { marks, label: label.trim() } : null,
      next: null,
    };
  });
  let next: Line | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    lines[i].next = next;
    if (lines[i].fence && !lines[i].quoted) next = lines[i];
  }
  return lines;
}

/** Whether the backtick fence that line `at` opens only wraps prose and blocks. A
 *  labelled fence line that comes next is read as a nested block's, so a code block
 *  whose closing line is missing before one is cleaned as prose. A fence that starts
 *  the text (`first`) is a wrapper too when its label is Markdown's, or when a prose
 *  label's only closing line ends the text or is still missing. */
function isWrapper(lines: Line[], at: number, first: boolean): boolean {
  const { text, fence } = lines[at];
  // Not one that is quoted, of tildes or behind a list marker.
  if (!fence || !text.trimStart().startsWith("`")) return false;
  let next = lines[at].next;
  while (next && !next.fence?.marks.startsWith(fence.marks)) next = next.next;
  if (next?.fence?.label) return true;
  if (!first || !PROSE_INFO.test(fence.label)) return false;
  return (
    MARKDOWN_INFO.test(fence.label) ||
    !next ||
    (isClose(next.text.trim(), fence.marks) &&
      lines.slice(lines.indexOf(next) + 1).every(isBlank))
  );
}

/** Markdown block by block, its fenced code and reference definitions apart. Local
 *  definitions leave the text, and one is returned only when no other came before it
 *  under the same key, since the first one counts. The line that opens a wrapper, and
 *  every unlabelled one after it that could close it, ends a block and opens none. */
function blocksOf(text: string, folders: FolderPatterns | null) {
  const blocks: Block[] = [];
  const definitions = new Map<string, string>();
  const defined = new Set<string>();
  let prose = "";
  const flush = () => {
    if (prose) blocks.push({ kind: "prose", text: prose });
    prose = "";
  };
  let fence: { marks: string; quoted: boolean } | null = null;
  /** The shortest marks of a wrapper so far. */
  let wrapper = "";
  const lines = linesOf(text);
  const first = lines.findIndex((line) => !isBlank(line));
  for (const [i, { text: line, quoted, fence: opened }] of lines.entries()) {
    // Leaving a blockquote closes the fence it holds.
    if (fence?.quoted && !quoted) fence = null;
    if (fence) {
      blocks.push({ kind: "code", text: line });
      // Outside a quote, `>` is part of the code.
      const lead = fence.quoted ? /^[\s>]*/ : /^\s*/;
      const mark = line.replace(lead, "").trimEnd();
      if (isClose(mark, fence.marks)) fence = null;
      continue;
    }
    if (wrapper && isClose(line.trim(), wrapper)) {
      flush();
      blocks.push({ kind: "code", text: line });
      continue;
    }
    if (opened) {
      flush();
      blocks.push({ kind: "code", text: line });
      const { marks } = opened;
      if (!isWrapper(lines, i, i === first)) fence = { marks, quoted };
      else if (!wrapper || wrapper.startsWith(marks)) wrapper = marks;
      continue;
    }
    const definition = DEFINITION.exec(line);
    const url = definition?.[2] ?? definition?.[3];
    if (definition && url) {
      flush();
      const key = referenceKey(definition[1]);
      if (!isLocal(url, folders))
        blocks.push({ kind: "definition", text: line });
      else if (!defined.has(key)) definitions.set(key, url);
      defined.add(key);
      continue;
    }
    if (BLANK.test(line) || BLOCK_START.test(line)) flush();
    prose += line;
  }
  flush();
  return { blocks, definitions };
}

/**
 * A `withoutLocalFileLinks` for one streamed run. Each call takes the whole text
 * so far, since a link can be split across chunks, and cleans only the blocks that
 * are new or changed, or that name a local reference definition which is. Its result
 * is always the one-shot function's.
 */
export function createLocalLinkCleaner(
  userFolders?: UserFolders,
): (text: string) => string {
  const folders = userFolders ? compileFolders(userFolders) : null;
  let done: (Block & { last: boolean; links: string; cleaned: string })[] = [];
  return (text) => {
    if (!MAY_HOLD_LOCAL.test(text) && !(folders && /[\\/]/.test(text)))
      return text;
    const { blocks, definitions } = blocksOf(text, folders);
    done = blocks.map((block, i) => {
      const last = i === blocks.length - 1;
      const before = done[i];
      // The `[id]` of a definition is no reference to a local one.
      const known =
        block.kind === "prose"
          ? definitionsIn(block.text, definitions)
          : NO_DEFINITIONS;
      const links = known.size > 0 ? JSON.stringify([...known]) : "";
      if (
        before?.text === block.text &&
        before.kind === block.kind &&
        before.last === last &&
        before.links === links
      )
        return before;
      const cleaned =
        block.kind === "code"
          ? block.text
          : cleanProse(block.text, known, folders, last);
      return { ...block, last, links, cleaned };
    });
    return done.map((b) => b.cleaned).join("");
  };
}

/**
 * `text` without its links to local files. A link keeps its label, whose own local
 * paths are shortened, and its start line stays as `:5` or `:5-8`. A bare `file:` or
 * editor URL under a drive or home folder is shortened too; in a code span only one
 * under `folders` is.
 *
 * A path into one of `folders` has one short form wherever it stands, in plain text
 * and code spans too: `src/a.ts` in a project, `.../shop/src/a.ts` in another
 * checkout and `~/a.ts` in the home folder. A link into one is local wherever it is,
 * and a code span in its label that is only the end of a path outside the project gets
 * the front of that form. Any other shortened path becomes its file's name, and any
 * other plain path outside a link is left as written.
 *
 * Fenced code is not changed, but a backtick fence can be a wrapper, whose content
 * is cleaned: one whose next fence line is a labelled one, and one around the whole
 * text labelled as prose, or not at all, also while its closing line is missing. A
 * `md` or `markdown` fence that starts the text always is one. After a wrapper's first
 * line, an unlabelled fence line that could close it opens no code: nothing tells a
 * nested block from its end, so an unlabelled block there is cleaned as well.
 *
 * A closing line counts at any indentation. An indented code block is read as prose,
 * since nested list text has the same shape.
 */
export function withoutLocalFileLinks(
  text: string,
  folders?: UserFolders,
): string {
  return createLocalLinkCleaner(folders)(text);
}
