import { describe, expect, it } from "vitest";
import {
  createLocalLinkCleaner,
  type UserFolders,
  withoutLocalFileLinks,
} from "@/lib/ai/local-file-links";

// Random answers full of local paths, links and URLs. Every piece knows what it must
// become, so a complete answer is compared as a whole. A damaged or cut-off one has
// no single right result: there, no private name (`uu<n>q`: an account, or a folder
// above the project) may be left, and every numbered word stays, in order.

interface Shape {
  /** With the user's own folders: `unusual` is a home folder where no system keeps
   *  one, so its shape tells nothing. */
  own?: "usual" | "unusual";
  /** How often a folder has a space in its name. */
  space?: number;
  /** How often a label spells the link's own path. */
  pathLabel?: number;
  /** How often a link's closing parenthesis is missing. */
  unclosed?: number;
  /** For the judge of damaged texts: nothing private that has to stay, and only
   *  `file:` and editor URLs, since a deletion makes other links of the rest. */
  loose?: boolean;
  /** Without bare URLs, which a deletion can make plain text. */
  linksOnly?: boolean;
}

/** A part of an answer, and what it becomes. */
interface Piece {
  text: string;
  cleaned: string;
}

interface Answer extends Piece {
  own?: UserFolders;
}

/** Pieces in a row. Plain text stays as it is. */
function row(
  between: TemplateStringsArray,
  ...parts: (string | Piece)[]
): Piece {
  const side = (key: keyof Piece) =>
    between
      .map((text, i) => {
        const part = parts[i] ?? "";
        return text + (typeof part === "string" ? part : part[key]);
      })
      .join("");
  return { text: side("text"), cleaned: side("cleaned") };
}
const same = (text: string) => row`${text}`;
const joined = (pieces: Piece[], by = "") =>
  pieces.reduce((all, piece) => row`${all}${by}${piece}`);

/** A path that a link or URL leads to. */
interface Target {
  /** How a URL starts, in front of the path. */
  scheme: string;
  base: string;
  /** The folders in `base`, then the file. */
  names: string[];
  isFolder: boolean;
}

/** A line as written, as it stays behind a bare URL, and as a link names it. */
const LINES = [
  ["", "", ""],
  ["", "", ""],
  [":5", ":5", ":5"],
  [":5:2", ":5:2", ":5"],
  [":5-8", ":5-8", ":5-8"],
  ["#L5", ":5", ":5"],
  ["#L5-L8", ":5-8", ":5-8"],
  ["#L4C2", ":4", ":4"],
] as const;

const BACKSLASH = String.fromCharCode(92);
const DOUBLED = BACKSLASH.repeat(2);
const back = (path: string, by = BACKSLASH) => path.replaceAll("/", by);
const isDrive = (path: string) => path[1] === ":";

function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** One random answer. */
function answer(random: () => number, shape: Shape): Answer {
  let count = 0;
  const id = (prefix: string) => `${prefix}${++count}q`;
  const pick = <T>(items: readonly T[]) =>
    items[Math.floor(random() * items.length)];
  const maybe = (chance = 0) => random() < chance;
  const times = <T>(max: number, make: () => T) =>
    Array.from({ length: 1 + Math.floor(random() * max) }, make);

  /** An account's or another private name. */
  const secret = () =>
    maybe(shape.space) ? `${id("uu")} ${id("uu")}` : id("uu");
  const folder = () => {
    const name = id("d");
    if (maybe(shape.space)) return `${name} ${id("d")}`;
    return pick([
      name,
      name,
      `${name}_a_b`,
      `(${name})`,
      `(${name}(b))`,
      `[${name}]`,
      `.${name}`,
      `v1.${name}`,
      `größe${name}`,
      `文档${name}`,
      "home",
      "Users",
    ]);
  };
  const file = () => {
    const name = `f${++count}`;
    return pick([
      `${name}.ts`,
      `${name}_a.test.tsx`,
      `__${name}__.py`,
      `[...${name}].ts`,
    ]);
  };

  // The user's own folders.
  const root = pick(["C:", "C:", "", "//wsl.localhost/Ubuntu"]);
  const users = `${root}/${root ? "Users" : "home"}`;
  const home = {
    usual: () => `${users}/${secret()}`,
    unusual: () => `${pick([users, root])}/${id("uu")}/${secret()}`,
  }[shape.own ?? "usual"]();
  const above = pick([`${root}/${id("uu")}`, `${root}/${id("uu")}_a`, home]);
  const single = `${above}/${secret()}/app`;
  // Another checkout of the project's repository: anywhere, around it or inside it.
  const [project, checkout] = pick([
    [single, `${root}/${id("uu")}/${secret()}/web`],
    [single, `${home}/${secret()}/web`],
    [single, `${single}/${id("uu")}/web`],
    [`${above}/${secret()}/web/${id("uu")}/app`, ""],
  ]).map((path, _, [own]) => path || own.slice(0, own.indexOf("/web/") + 4));
  const owned = [home, project, checkout];

  /** An own folder and the separator it is written with. */
  const spell = (path: string): [at: string, separator: string] => {
    const forms: [string, string][] = [[path, "/"]];
    if (root)
      forms.push(
        [back(path), BACKSLASH],
        [back(path, DOUBLED), DOUBLED],
        [path.toLowerCase(), "/"],
        [back(path, `${BACKSLASH}/`), `${BACKSLASH}/`],
      );
    if (root === "C:")
      forms.push(
        [`/c${path.slice(2)}`, "/"],
        [`/mnt/c${path.slice(2)}`, "/"],
        [`//c${path.slice(2)}`, "/"],
        [`${DOUBLED}?${BACKSLASH}${back(path)}`, BACKSLASH],
        [`//?/${path}`, "/"],
      );
    return pick(forms);
  };
  /** An own folder in prose or code: only the folder itself changes. */
  const ownPath = (): Piece => {
    const own = pick([home, home, project, project, checkout]);
    const [at, separator] = spell(own);
    const name = at.slice(-3);
    const short = own === home ? "~" : own === checkout ? `.../${name}` : name;
    const marks = ["", ".", "_", "@", "$"].map((mark) => mark + id("t"));
    const starts = [...marks, `(${id("t")})`];
    const tail = [pick(starts), ...times(2, folder)].join(separator);
    const end = pick([
      "",
      ".ts",
      ".ts:5:2",
      ".ts:12/40",
      ".ts,b/c.ts",
      ".ts#L5",
    ]);
    const inside = {
      text: at + separator + tail + end,
      cleaned: (own === project ? "" : short + separator) + tail + end,
    };
    // An escape or a glob after the folder is no name in it.
    const after = pick(["", "", separator, `${separator}**`, ":12", "'s"]);
    const newline = separator === "/" ? `${BACKSLASH}nbranch` : "";
    const alone = {
      text: at + (after || newline),
      cleaned: short + (after || newline),
    };
    const other = same(at + pick(["2", "-old", "_x", ".bak", "é"]) + separator);
    const isInside = owned.some((path) => own.startsWith(`${path}/`));
    const stays = !shape.loose && !isInside;
    return pick([inside, inside, inside, alone, stays ? other : alone]);
  };

  /** A path in an own folder in that folder's form, any other as its last name. */
  const shortOf = ({ base, names }: Target): string => {
    const path = names.join("/");
    if (base === home) return `~/${path}`;
    if (base === checkout) return `.../web/${path}`;
    return base === project ? path : (names.at(-1) ?? "");
  };

  const target = (bare: boolean): Target => {
    const isFolder = maybe(0.2);
    const last = maybe(shape.space) ? `${id("d")} ${id("d")}` : id("d");
    const names = [...times(3, folder), isFolder ? last : file()];
    if (shape.own && maybe(0.7)) {
      const base = pick(owned);
      const ours = isDrive(base) ? "file:///" : "file://";
      const editor = `vscode://file${isDrive(base) ? "/" : ""}`;
      const scheme = base.startsWith("//") ? "file:" : pick([ours, editor]);
      return { scheme, base, names, isFolder };
    }
    const drive = pick([`C:/Users/${secret()}`, `D:/${id("uu")}`]);
    const unix = `/${pick(["Users", "home"])}/${secret()}`;
    const at = (scheme: string, base: string) => ({
      scheme,
      base,
      names,
      isFolder,
    });
    const urls = [
      at("file:///", drive),
      at("file://", unix),
      at(`${pick(["vscode", "vscode-insiders", "zed"])}://file/`, drive),
    ];
    if (bare || shape.loose) return pick(urls);
    return pick([
      ...urls,
      ...urls,
      at("idea://open?file=", unix),
      at("vscode://vscode-remote/wsl+Ubuntu", unix),
      at("fil:///", drive),
      at("", drive),
      at("", unix),
      at("", `/root/${id("uu")}`),
      at("", `/var/home/${secret()}`),
      at("", `${pick(["", "/mnt", "/cygdrive"])}/c/Users/${secret()}`),
    ]);
  };

  /** A label and the line it ends by naming. `inCode`: the path's name in code. */
  const label = (
    path: string,
    name: string,
    inCode: string,
  ): [Piece, line?: string] => {
    const open = pick(["", "", "*", "**", "_", "`", "**`", "~~"]);
    const close = [...open].reverse().join("");
    const wrap = (part: string | Piece) => row`${open}${part}${close}`;
    const own = { text: path, cleaned: open.includes("`") ? inCode : name };
    if (path && maybe(shape.pathLabel))
      return pick([
        [wrap(own)],
        [row`${wrap(own)}:4`, "4"],
        [wrap(row`${own}:4:2`), "4"],
        [row`${wrap(own)} (line **4**)`, "4"],
        [row`${wrap(own)}#L5-L8`, "5"],
        [row`${id("l")} ${wrap(own)}`],
        [row`${wrap(own)},${wrap(own)}`],
      ]);
    return pick<[Piece, string?]>([
      [wrap(`${id("l")} ${id("l")}`)],
      [wrap(`src/${id("l")}.ts`)],
      [wrap(`${id("l")}(x)`)],
      [wrap(`${id("l")}.ts:4/40`), "4"],
    ]);
  };

  const link = (): Piece => {
    const to = target(false);
    const { scheme, base, names, isFolder } = to;
    const [line, , shown] = isFolder ? LINES[0] : pick(LINES);
    const isPlain = scheme === "" && isDrive(base) && maybe(0.5);
    const path = isPlain
      ? back(`${base}/${names.join("/")}`)
      : `${base}/${names.join("/")}`;
    const name = shortOf(to);
    const spaced = names.findIndex((part) => part.includes(" "));
    const encoded = scheme !== "" && maybe(0.3);
    const url = scheme + (encoded ? encodeURI(path) : path) + line;
    // A backslash before `>` or a bracket is an escape in angle brackets.
    const angle = !isPlain && maybe(0.3);
    const unclosed = maybe(shape.unclosed);
    // Without its parenthesis or a `>`, a destination ends at a space.
    const rest = !encoded && !angle && unclosed && spaced !== -1;
    // More words than a folder's name has, or a link before it left open, read as
    // prose.
    const isProse = shape.unclosed || path.split(" ").length > 4;
    if (isFolder && !encoded && !angle && spaced !== -1 && isProse)
      return same(id("w"));
    // A share in a label isn't compared with the link's.
    const isShare = base.startsWith("//");
    const inCode = owned.includes(base) ? name : `.../${name}`;
    const [text, named] = label(rest || isShare ? "" : path, name, inCode);
    const image = maybe(0.05) ? "!" : "";
    const before = `${image}[${text.text}](${angle ? `<${url}>` : url}`;
    if (rest) {
      const tail = [...names.slice(spaced), ""].join("/").slice(0, -1) + line;
      return {
        text: before,
        cleaned:
          text.cleaned +
          tail
            .slice(tail.indexOf(" "))
            .replaceAll("/", isPlain ? BACKSLASH : "/"),
      };
    }
    const isNamed = named !== undefined && shown.startsWith(`:${named}`);
    return {
      text: before + (unclosed ? "" : `${maybe(0.1) ? ' "Title"' : ""})`),
      cleaned: text.cleaned + (isNamed ? "" : shown),
    };
  };

  const bareUrl = (): Piece => {
    const to = target(true);
    const { scheme, base, names, isFolder } = to;
    const [line, shown] = isFolder ? LINES[0] : pick(LINES);
    const path = `${base}/${names.join("/")}`;
    const name = shortOf(to);
    if (maybe(0.2))
      return {
        text: scheme + encodeURI(path) + line,
        cleaned: name + shown,
      };
    // What stands after a space is no path any more, and neither is its line.
    const spaced = names.findIndex((part) => part.includes(" "));
    const cut = owned.includes(base) ? name : names.slice(spaced).join("/");
    return {
      text: scheme + path + line,
      cleaned: spaced === -1 ? name + shown : cut + line,
    };
  };

  const address = () => {
    const plain = `https://e.test/${id("w")}`;
    if (shape.loose) return plain;
    return pick([
      plain,
      `https://e.test/?u=${encodeURI(project)}/x`,
      `https://e.test/a_(${project.replaceAll(" ", "+")}/x)`,
    ]);
  };
  const kept = () =>
    same(
      pick([
        () => `[${id("l")}](${address()})`,
        () => `[${id("l")}](src/${id("w")}.ts)`,
        () => `[${id("l")}](/${shape.loose ? "docs" : "home"}/${id("w")})`,
        () => `\`${id("k")} [a](file:///C:/k)\``,
        () => `\`\`a\` ${id("k")}\`\``,
        () => `${BACKSLASH}[${id("w")}${BACKSLASH}]`,
        () => `<b>${id("w")}</b>`,
        () => `<${address()}>`,
        address,
        () => `[0, ${id("w")}) in C:/Windows/System32/x.dll`,
        () => `/usr/bin/${id("w")} and D:${BACKSLASH}x${BACKSLASH}y.ts`,
      ])(),
    );
  const inText = () =>
    pick([
      () => ownPath(),
      () => ownPath(),
      () => row`\`${ownPath()}\``,
      () => row`\`${id("k")} ${ownPath()} src/${id("k")}.py --x\``,
      () => row`**${ownPath()}**`,
      () => row`“${ownPath()}”`,
      () => row`(${ownPath()})`,
      () => row`[${id("l")} ${ownPath()}](https://e.test/x)`,
      () => row`[${id("l")}](docs/${id("w")}.md "${ownPath()}")`,
      () => {
        const label = id("l");
        const link = `[${label}](C:/x/${id("d")}.ts)`;
        return row`${{ text: link, cleaned: label }}${ownPath()}`;
      },
      () => row`<b title="${ownPath()}">x</b>`,
      () => ({ text: `[](<${home}>)`, cleaned: "~" }),
    ])();
  const item = () =>
    pick([
      link,
      link,
      link,
      kept,
      ...(shape.linksOnly
        ? []
        : [bareUrl, () => row`${bareUrl()},${bareUrl()}`]),
      ...(shape.own ? [inText, inText, inText] : []),
    ])();

  const words = () =>
    times(4, () =>
      pick([
        (w: string) => w,
        (w: string) => `*${w}*`,
        (w: string) => `**${w}**`,
        (w: string) => `_${w}_`,
        (w: string) => `${w}'s`,
        (w: string) => `(${w})`,
        (w: string) => `${w} 5% x`,
        (w: string) => `${w}/${id("w")}`,
      ])(id("w")),
    ).join(" ");
  const sentence = () => {
    const before = [" ", " ", ", ", " and ", " “", "（", "在"];
    const after = [" ", " ", ". ", ", ", " for ", "—", "。", "” ", "’s "];
    const items = times(
      3,
      () => row`${pick(before)}${item()}${pick(after)}${words()}`,
    );
    return row`${words()}${joined(items)}`;
  };
  const block = () =>
    pick([
      sentence,
      sentence,
      () => row`- ${sentence()}\n- ${sentence()}`,
      () => row`1. ${sentence()}\n   - ${sentence()}`,
      () => row`> ${sentence()}\n> ${sentence()}`,
      () => row`## ${sentence()}`,
      () => row`| a | b |\n| --- | --- |\n| ${sentence()} | ${words()} |`,
      () => row`\`\`\`ts\n// ${id("k")} [x](file:///C:/k) ${project}\n\`\`\``,
    ])();
  const { text, cleaned } = joined([sentence(), ...times(2, block)], "\n\n");
  const crlf = (part: string) => part.replaceAll("\n", "\r\n");
  const given = (path: string) => (root ? back(path) : path);
  return {
    ...(maybe(0.15)
      ? { text: crlf(text), cleaned: crlf(cleaned) }
      : { text, cleaned }),
    // Folders that are in no text change nothing.
    own: shape.own
      ? { projects: [given(project)], checkouts: [given(checkout)], home }
      : pick([
          undefined,
          { projects: ["E:/work/other"], home: "/home/some one" },
        ]),
  };
}

/** A synchronous test has a time limit too, and a busy machine is slow. */
const TIMEOUT = 30_000;

const FENCED = /```ts[\s\S]*?(?:```|$)/g;
const BRACKETED = /[([]\.{0,3}[df]\d+q?(?:\(b\))?[)\]]/g;

/** `text` without one random character, or null when that broke a fence, which
 *  makes prose of code and code of prose, or left a name with a bracket that no
 *  longer closes, where the path really ends. */
function withoutOneCharacter(random: () => number, text: string) {
  const i = Math.floor(random() * text.length);
  const breaks = [FENCED, BRACKETED].some((part) =>
    [...text.matchAll(part)].some(
      (m) => i >= m.index && i < m.index + m[0].length,
    ),
  );
  return breaks ? null : text.slice(0, i) + text.slice(i + 1);
}

const CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const secretsIn = (text: string): string[] => text.match(/uu\d+q?/gi) ?? [];

/** The numbered words. A letter or digit in front means a deletion glued the word
 *  to a path or to another word, so it is not `alone`. */
const wordsOf = (text: string, alone = false) =>
  text.match(alone ? /(?<![a-z0-9])[wlkt]\d+q/g : /[wlkt]\d+q/g) ?? [];

/** Whether `part` is in `all`, in order. */
function isSubsequence(part: string[], all: string[]): boolean {
  let next = 0;
  for (const word of all) if (word === part[next]) next++;
  return next === part.length;
}

/** What cleaning did wrong to a damaged text, or null. The private names at
 *  `writing`, the end of a text that still grows, may show. */
function fault(text: string, cleaned: string, writing = ""): string | null {
  const allowed = secretsIn(writing);
  const prose = cleaned.replace(FENCED, "");
  // A lost backtick makes code of a link.
  const shown = writing ? prose : prose.replace(CODE, "");
  if (secretsIn(shown).some((name) => !allowed.includes(name)))
    return "a private name";
  if (!isSubsequence(wordsOf(text, true), wordsOf(cleaned)))
    return "lost words";
  if (!isSubsequence(wordsOf(cleaned), wordsOf(text))) return "changed words";
  return null;
}

/** The last two words of a text: a name with a space can end in the second. */
const written = (text: string) => /(?:\S+ )?\S*$/.exec(text)?.[0] || " ";

/** The shortest texts with a fault, so a failure names an input to start from. */
const shortest = (faults: unknown[][]) =>
  faults.sort((a, b) => String(a[1]).length - String(b[1]).length).slice(0, 3);

describe("random answers lose every local folder and nothing else", () => {
  it.each<[string, Shape]>([
    ["complete links and bare URLs", {}],
    ["paths in labels", { pathLabel: 0.6, space: 0.1 }],
    ["raw spaces", { space: 0.4, pathLabel: 0.2 }],
    ["missing closing parentheses", { unclosed: 0.4, space: 0.1 }],
    ["own folders", { own: "usual", space: 0.1, pathLabel: 0.2 }],
    ["an unusual home folder", { own: "unusual", space: 0.2, unclosed: 0.1 }],
  ])("%s", { timeout: TIMEOUT }, (name, shape) => {
    const random = randomFrom(name.length);
    const faults: unknown[][] = [];
    for (let i = 0; i < 1500; i++) {
      const { text, cleaned: expected, own } = answer(random, shape);
      const cleaned = withoutLocalFileLinks(text, own);
      if (cleaned !== expected) faults.push(["", text, cleaned, expected, own]);
      else if (withoutLocalFileLinks(cleaned, own) !== cleaned)
        faults.push(["a second cleaning", text, cleaned, "", own]);
    }
    expect(shortest(faults)).toEqual([]);
  });

  it("one character deleted", { timeout: TIMEOUT }, () => {
    const random = randomFrom(7);
    const faults: unknown[][] = [];
    for (let i = 0; i < 2500; i++) {
      const shape = { loose: true, linksOnly: true, space: 0.1 };
      const whole = answer(random, shape);
      const text = withoutOneCharacter(random, whole.text);
      if (text === null) continue;
      const cleaned = withoutLocalFileLinks(text);
      const why = fault(text, cleaned);
      if (why) faults.push([why, text, cleaned]);
    }
    expect(shortest(faults)).toEqual([]);
  });

  it.each<[string, Shape["own"]]>([
    ["", undefined],
    [" with own folders", "usual"],
    [" with an unusual home folder", "unusual"],
  ])("cut off at a random point%s", { timeout: TIMEOUT }, (_name, own) => {
    const random = randomFrom(8);
    const faults: unknown[][] = [];
    for (let i = 0; i < 2000; i++) {
      const whole = answer(random, { own, loose: true, space: 0.2 });
      const text = whole.text.slice(0, 1 + random() * whole.text.length);
      const cleaned = withoutLocalFileLinks(text, whole.own);
      const why = fault(text, cleaned, written(text));
      if (why) faults.push([why, text, cleaned, whole.own]);
    }
    expect(shortest(faults)).toEqual([]);
  });

  it("streamed character by character", { timeout: TIMEOUT }, () => {
    const random = randomFrom(9);
    const faults: unknown[][] = [];
    for (let i = 0; i < 40; i++) {
      const own = pick3(i);
      const whole = answer(random, { own, space: 0.2, pathLabel: 0.3 });
      const clean = createLocalLinkCleaner(whole.own);
      for (let end = 1; end <= whole.text.length; end++) {
        const text = whole.text.slice(0, end);
        if (clean(text) !== withoutLocalFileLinks(text, whole.own))
          faults.push(["another result", text, clean(text), whole.own]);
      }
    }
    expect(shortest(faults)).toEqual([]);
  });
});

const pick3 = (i: number) => ([undefined, "usual", "unusual"] as const)[i % 3];

describe("random paths into known folders and out of them", () => {
  const PROJECT = "D:/wt/feat";
  const own = {
    projects: [PROJECT],
    checkouts: ["D:/main/Shop"],
    home: "C:/Users/Jo",
  };
  const OWN = [PROJECT, ...own.checkouts, own.home];
  const NAMES = [
    "src",
    "my_x",
    "__tests__",
    "_work",
    "(auth)",
    "[id]",
    ".github",
    "@scope",
    "a-b",
    "v1.2",
  ];
  const FILES = ["a.ts", "b.test.ts", "_c.md", "README.md", ".env.local"];
  const tools = (seed: number) => {
    const random = randomFrom(seed);
    const pick = <T>(items: readonly T[]) =>
      items[Math.floor(random() * items.length)];
    const inside = (max: number) => [
      ...Array.from({ length: Math.floor(random() * max) }, () => pick(NAMES)),
      pick(FILES),
    ];
    return { random, pick, inside };
  };
  /** Whether a second cleaning or, for one text in 50, a stream ends in another. */
  const unstable = (text: string, cleaned: string, i: number) => {
    if (withoutLocalFileLinks(cleaned, own) !== cleaned) return true;
    if (i % 50) return false;
    const clean = createLocalLinkCleaner(own);
    let shown = "";
    for (let end = 1; end <= text.length; end++)
      shown = clean(text.slice(0, end));
    return shown !== cleaned;
  };

  it("a code label names its link's file", { timeout: TIMEOUT }, () => {
    const { random, pick, inside } = tools(843);
    const faults: unknown[][] = [];
    for (let i = 0; i < 2000; i++) {
      const base = pick([...OWN, PROJECT, "D:/wt/other", "/home/bob"]);
      const names = inside(4);
      const path = `${base}/${names.join("/")}`;
      const whole = path.split("/").slice(1);
      const count = 1 + Math.floor(random() * whole.length);
      const end = whole.slice(-count).join(pick(["/", "/", BACKSLASH]));
      const line = pick(["", ":5", "#L5-L8"]);
      const label = pick(["", "", "./"]) + end + pick(["", line]);
      const scheme =
        pick(["file://", "vscode://file"]) + (base[0] === "/" ? "" : "/");
      const target = pick([
        path + line,
        scheme + encodeURI(path) + line,
        `idea://open?project=${PROJECT}&file=${encodeURIComponent(path)}&line=5`,
      ]);
      const close = pick([")", ")", " and more", "", "#L"]);
      const text = `See [\`${label}\`](${target}${close === "#L" && line ? "" : close}`;
      const cleaned = withoutLocalFileLinks(text, own);
      const shown = /`([^`]*)`/.exec(cleaned)?.[1].replaceAll(BACKSLASH, "/");
      const file = shown?.replace(/^\.\//, "").replace(/(?::|#L)\d.*$/, "");
      const isTrue =
        base === PROJECT
          ? file === names.join("/")
          : /^(?:\.{3}|~)\//.test(file ?? "") &&
            file?.endsWith(names.at(-1) ?? "");
      if (!isTrue) faults.push(["another file", text, cleaned]);
      else if (unstable(text, cleaned, i))
        faults.push(["unstable", text, cleaned]);
    }
    expect(shortest(faults)).toEqual([]);
  });

  it("a label stays when its link is cut in the path", () => {
    const { random, pick, inside } = tools(844);
    const faults: unknown[][] = [];
    for (let i = 0; i < 2000; i++) {
      const names = inside(3);
      const path = `${pick([...OWN, "D:/wt/other"])}/${names.join("/")}`;
      const cut = path.slice(0, -1 - Math.floor(random() * 3));
      const text = `[\`${names.at(-1)}\`](${pick(["", "file:///"])}${cut}`;
      const cleaned = withoutLocalFileLinks(text, own);
      if (cleaned !== `\`${names.at(-1)}\``) faults.push(["", text, cleaned]);
    }
    expect(shortest(faults)).toEqual([]);
  });

  it("mixed separators hide no own folder", { timeout: TIMEOUT }, () => {
    const { random, pick, inside } = tools(845);
    const faults: unknown[][] = [];
    for (let i = 0; i < 2000; i++) {
      const base = pick(OWN);
      const at = pick([
        base,
        base,
        base.toLowerCase(),
        `/${base[0].toLowerCase()}${base.slice(2)}`,
        `//?/${base}`,
        back(base).replace(/\\(?=[^\\]*$)/, "/"),
      ]);
      const isCode = random() < 0.5;
      const names = inside(4);
      // In prose only a further backslash in front of a name tells a separator from
      // an escape.
      const [first, ...rest] = isCode ? names : [pick(NAMES), "src", ...names];
      const second = isCode ? pick(["/", BACKSLASH]) : BACKSLASH;
      const tail = rest.reduce(
        (all, name, n) => all + (n ? pick(["/", BACKSLASH]) : second) + name,
        first,
      );
      const mixed = at + BACKSLASH + tail;
      const text = isCode
        ? pick([
            `\`${mixed}\``,
            `\`rg x ${mixed}:5\``,
            `[\`${mixed}\`](${base})`,
          ])
        : pick([
            `See ${mixed}:5 now`,
            `"${mixed}"`,
            `**${mixed}**`,
            `[${mixed}](https://e.test)`,
            `[x](https://e.test "${mixed}")`,
          ]);
      const cleaned = withoutLocalFileLinks(text, own);
      if (/wt.feat|main.shop|users.jo/i.test(cleaned))
        faults.push(["an own folder", text, cleaned]);
      else if (!cleaned.includes(tail)) {
        // A name such as `src` alone, or one behind `/`, can be an escaped letter.
        if (!isCode || !cleaned.includes(names.at(-1) ?? ""))
          faults.push(["lost words", text, cleaned]);
      } else if (unstable(text, cleaned, i))
        faults.push(["unstable", text, cleaned]);
    }
    expect(shortest(faults)).toEqual([]);
  });
});
