import { _cacheMap } from "@git-diff-view/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { drawnRows } from "@/features/agent/panel/lines";
import {
  type CutLine,
  DIFF_LINE_CAP,
  DIFF_MAX_LINE_CHARS,
  shortenLongLines,
} from "@/features/diff/cap-diff";
import {
  createDiffFile,
  GitDiffView,
  type LineWidget,
} from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import {
  LINE_COMPOSER_KEEP_ID,
  useKeptDraft,
} from "@/features/diff/editor-keep";
import {
  HIGHLIGHT_MAX_CHARS_HLJS,
  HIGHLIGHT_MAX_CHARS_SHIKI,
} from "@/features/diff/highlight-budget";
import { handle } from "@/features/diff/highlight-worker";
import type {
  HighlightWorkRequest,
  HighlightWorkResponse,
} from "@/features/diff/highlight-worker-shared";
import {
  ensureBuiltinShikiLang,
  SYNTAX_LINE_CAP,
  shikiDiffHighlighter,
} from "@/features/diff/shiki-highlighter";
import {
  gitApplyPartial,
  gitApplyPatch,
  gitBlobSizes,
  gitDiffFile,
  gitFileBase64,
  gitStatus,
} from "@/lib/git/api";
import type { RepoStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitApplyPartial: vi.fn(async () => undefined),
  gitApplyPatch: vi.fn(async () => undefined),
  gitBlobSizes: vi.fn(),
  gitDiffFile: vi.fn(),
  gitFileBase64: vi.fn(),
  gitStatus: vi.fn(),
}));

/** The real worker's work, on this thread. */
const asked: HighlightWorkRequest[] = [];
class InlineWorker {
  onmessage: ((e: { data: HighlightWorkResponse }) => void) | null = null;
  postMessage(req: HighlightWorkRequest) {
    asked.push(req);
    void handle(req).then((result) =>
      this.onmessage?.({ data: { id: req.id, result } }),
    );
  }
}

beforeAll(() => {
  // Loading the worker's module turned it off for the whole thread. In the app
  // that is the worker's own thread, and the window keeps its cache.
  _cacheMap.setMaxLength(50);
  stubCanvas();
  vi.stubGlobal("Worker", InlineWorker);
});
afterAll(() => vi.unstubAllGlobals());

let client: QueryClient;
beforeEach(() => {
  asked.length = 0;
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitFileBase64).mockResolvedValue(null);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
});
const wrap = (node: ReactNode) => (
  <QueryClientProvider client={client}>{node}</QueryClientProvider>
);

const DATA = "QUJD".repeat(1500);

/** A hunk at line `start` that changes its first line, above `body`. Each test
 *  names its own, since the library keeps the colors of a text it has seen. */
function patch(path: string, name: string, body: string[], start = 1) {
  const count = body.length + 1;
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${start},${count} +${start},${count} @@`,
    `-${name}1`,
    `+${name}2`,
    ...body.map((line) => ` ${line}`),
    "",
  ].join("\n");
}
const json = (name: string, start?: number) =>
  patch(
    "x.json",
    `"${name}": `,
    [`"image": "${DATA}",`, '"after": "b"'],
    start,
  );
const rust = (name: string, more: string[] = []) =>
  patch("x.rs", `// ${name} `, [
    `let i = "${DATA}";`,
    "let after = 1;",
    ...more,
  ]);

function build(path: string, text: string, withRests = true) {
  const short = shortenLongLines(text, DIFF_MAX_LINE_CHARS);
  const file = createDiffFile(
    path,
    short.text,
    undefined,
    undefined,
    undefined,
    withRests ? short.cutLines : [],
  );
  if (file === null) throw new Error("no build");
  return file;
}

type Built = ReturnType<typeof build>;
/** A side's line `n` as [class or style, token]. */
function colorsOf(file: Built, side: "old" | "new", n: number) {
  const line =
    side === "old" ? file.getOldSyntaxLine(n) : file.getNewSyntaxLine(n);
  return line.nodeList
    .filter(({ node }) => node.value.trim() !== "")
    .map(({ node, wrapper }) => [
      wrapper?.properties?.className?.join(" ") ?? wrapper?.properties?.style,
      node.value.trim(),
    ]);
}
const AFTER_JSON = ["hljs-attr", '"after"'];
const AFTER_RUST = ["color:var(--gd-syn-keyword)", "let"];

describe("createDiffFile with a line the diff cut", () => {
  it.each([
    ["the shared highlight.js", 1],
    ["the hunk-scoped one", SYNTAX_LINE_CAP + 10],
  ])("colors the line after it on both sides through %s", (name, start) => {
    const file = build("x.json", json(name, start));
    for (const side of ["old", "new"] as const)
      expect(colorsOf(file, side, start + 2)[0]).toEqual(AFTER_JSON);
    // The control: without the rests the string runs on.
    const cut = build("x.json", json(`${name}, cut`, start), false);
    expect(colorsOf(cut, "new", start + 2)[0]).not.toEqual(AFTER_JSON);
  });

  it("colors the line after it through Shiki", async () => {
    expect(await ensureBuiltinShikiLang("rust")).toBe(true);
    const file = build("x.rs", rust("shiki"));
    for (const side of ["old", "new"] as const)
      expect(colorsOf(file, side, 3)[0]).toEqual(AFTER_RUST);
    const cut = build("x.rs", rust("shiki, cut"), false);
    expect(colorsOf(cut, "new", 3)[0]).not.toEqual(AFTER_RUST);
  });

  it("leaves the rests out where they would pass the color budget", async () => {
    // Just under the budget of each engine, over it with the rest.
    const body = (chars: number, after: string) => [
      ...Array.from({ length: chars / 1000 }, () => "1, ".repeat(333)),
      `/* ${"lorem, ".repeat(2400)}*/`,
      after,
    ];
    const js = patch("x.js", "a = ", body(390_000, "let after = 1;"));
    const file = build("x.js", js);
    // Colored by the same engine as ever, and as the drawn text alone.
    expect(file._getHighlighterName()).toBe("lowlight");
    expect(colorsOf(file, "new", 393)[0]?.[0]).toBe("hljs-comment");

    expect(await ensureBuiltinShikiLang("rust")).toBe(true);
    const rs = patch("x.rs", "// a ", body(140_000, "let after = 1;"));
    const shiki = build("x.rs", rs);
    expect(shiki._getHighlighterName()).toBe("shiki");
    expect(colorsOf(shiki, "new", 143)[0]?.[0]).toContain("--gd-syn-comment");
  }, 20_000);

  it.each([
    ["x.js", HIGHLIGHT_MAX_CHARS_HLJS, "hljs-keyword", "hljs-comment"],
    ["x.rs", HIGHLIGHT_MAX_CHARS_SHIKI, "--gd-syn-keyword", "--gd-syn-comment"],
  ])(
    "counts for %s what the engine reads, up to its budget of %i",
    async (path, budget, keyword, comment) => {
      await ensureBuiltinShikiLang("rust");
      const ends = `/* ${"lorem, ".repeat(700)}*/`;
      const atCap = `//${"x".repeat(DIFF_MAX_LINE_CHARS - 3)}`;
      const PADS = 150;
      // Without its rest, the last cut line leaves its comment open.
      const sized = (name: string, chars: number) =>
        patch(path, `// ${name} `, [
          ends,
          atCap,
          ends,
          ends,
          "let after = 1;",
          ...Array.from({ length: PADS }, (_, i) => {
            const length = Math.floor((chars + i) / PADS);
            return `//${"y".repeat(length)}`;
          }),
        ]);
      const cost = (text: string) => {
        const short = shortenLongLines(text, DIFF_MAX_LINE_CHARS);
        expect(short.cutLines.map(({ rest }) => rest !== "")).toEqual([
          true,
          false,
          true,
          true,
        ]);
        const rests = short.cutLines.map(({ rest }) => rest).join("");
        return short.text.length + rests.length;
      };
      const room = budget - cost(sized("fits", 0));
      for (const [name, over, color] of [
        ["fits", 0, keyword],
        ["over", 1, comment],
      ] as const) {
        const text = sized(name, room + over);
        expect(cost(text)).toBe(budget + over);
        expect(colorsOf(build(path, text), "new", 6)[0]?.[0]).toContain(color);
      }
    },
    20_000,
  );

  /** A diff of `lines`, each with its own marker, in `path`. */
  const diffOf = (path: string, lines: string[], start = 1) => {
    const count = (marker: string) =>
      lines.filter((line) => line[0] === marker || line[0] === " ").length;
    return [
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${start},${count("-")} +${start},${count("+")} @@`,
      ...lines,
      "",
    ].join("\n");
  };
  /** As long as a line is drawn, with a comment that ends at the cut. */
  const TO_CUT = `/*${"x".repeat(DIFF_MAX_LINE_CHARS - 5)}*/`;

  it.each([
    ["x.js", 1, ["hljs-keyword", "let"], "hljs-comment"],
    ["x.js", SYNTAX_LINE_CAP + 10, ["hljs-keyword", "let"], "hljs-comment"],
    ["x.rs", 1, AFTER_RUST, "color:var(--gd-syn-comment);font-style:italic"],
  ])(
    "colors %s at line %i by its own side, whatever was open before",
    async (path, start, keyword, comment) => {
      await ensureBuiltinShikiLang("rust");
      // Two diffs, each with the other's drawn sides and the same two rests.
      const open = (before: string, after: string) => {
        const lines = [
          `-// ${before}`,
          `-${TO_CUT} // end`,
          `+// ${after}`,
          `+${TO_CUT} /*`,
          " let after = 1;",
          " // */",
        ];
        const file = build(path, diffOf(path, lines, start));
        return [
          colorsOf(file, "old", start + 2)[0],
          colorsOf(file, "new", start + 2)[0]?.[0],
        ];
      };
      for (const [before, after] of [
        ["A", "B"],
        ["B", "A"],
        ["A", "B"],
      ])
        expect(open(before, after)).toEqual([keyword, comment]);
    },
  );

  it("colors a diff over the budget without the rests of one before it", () => {
    const open = (big: boolean) =>
      build(
        "x.js",
        diffOf("x.js", [
          `-${TO_CUT}${big ? " // end" : " /*"}`,
          "-let after = 1;",
          "-// */",
          ...Array.from({ length: 50 }, () => `-//${"a".repeat(3990)}`),
          ...Array.from(
            { length: 53 },
            () => `+//${big ? "b".repeat(3990) : " b"}`,
          ),
        ]),
      );
    expect(colorsOf(open(false), "old", 2)[0]?.[0]).toBe("hljs-comment");
    const big = open(true);
    // Left to the view's own pass, which skips a text that has colors.
    expect(big._getHighlighterName()).toBe("");
    big.initSyntax();
    expect(colorsOf(big, "old", 2)[0]).toEqual(["hljs-keyword", "let"]);
  });

  it("keeps a long delimiter that the next lines repeat", () => {
    const tag = `EOF${"0123456789abcdef".repeat(4)}`;
    const quoted = "A".repeat(DIFF_MAX_LINE_CHARS - 13);
    const file = build(
      "x.sh",
      diffOf("x.sh", [
        `+printf %s "${quoted}"; cat <<${tag}`,
        "+xxx",
        `+${tag}`,
        '+echo "done"',
      ]),
    );
    expect(colorsOf(file, "new", 4)[0]).toEqual(["hljs-built_in", "echo"]);
  });

  it("never draws one diff with another's text", () => {
    const nul = String.fromCharCode(0);
    const texts = [
      ["one", "", "tail"],
      ["two", "", "tail"],
      // The same characters, split elsewhere between the text and the rest.
      ["nul", `${nul}b`, "a"],
      ["nul", "", `b${nul}a`],
    ].map(([name, end, rest]) =>
      // No line feed at the end, as a capped diff has none.
      diffOf("x.js", [`+${TO_CUT}${rest}`, `+${name}();${end}`]).trimEnd(),
    );
    const sides = texts.map((text) => build("x.js", text)._newFileContent);
    expect(new Set(sides).size).toBe(4);
    for (const [i, text] of texts.entries())
      expect(build("x.js", text).getNewFileContent()).toBe(sides[i]);
  });

  it("colors a diff that is opened again only once", () => {
    const text = json("again");
    const first = build("x.json", text).getNewSyntaxLine(3);
    expect(build("x.json", text).getNewSyntaxLine(3)).toBe(first);
  });

  it("follows an edit past the cut that leaves the drawn text alone", () => {
    const text = (tail: string) =>
      patch("x.js", "edited = ", [
        `/* ${"lorem, ".repeat(700)}${tail}`,
        "let after = 1;",
      ]);
    const first = (tail: string) =>
      colorsOf(build("x.js", text(tail)), "new", 3)[0];
    expect(first("")).toEqual(["hljs-comment", "let after = 1;"]);
    expect(first("*/")).toEqual(["hljs-keyword", "let"]);
    expect(first("")).toEqual(["hljs-comment", "let after = 1;"]);
  });
});

describe("the highlight worker with a cut line", () => {
  it("answers each side by its drawn text, colored with the rests", async () => {
    const short = shortenLongLines(rust("worker"), DIFF_MAX_LINE_CHARS);
    const req: HighlightWorkRequest = {
      id: 1,
      filePath: "x.rs",
      lang: "rust",
      hunkText: short.text,
      cutLines: short.cutLines,
      content: null,
      tmGrammar: null,
    };
    const answer = await handle(req);
    const file = build("x.rs", rust("worker"));
    expect(answer?.sides.map(({ raw }) => raw)).toEqual([
      file._oldFileContent,
      file._newFileContent,
    ]);
    for (const { ast } of answer?.sides ?? []) {
      const at = ast.children.findIndex(
        (node) => "children" in node && textOf(node) === "after",
      );
      expect(at).toBeGreaterThan(0);
      expect(JSON.stringify(ast.children.slice(at - 3, at))).toContain(
        "--gd-syn-keyword",
      );
    }
  });
});

const textOf = (node: object): string => {
  if ("value" in node) return String(node.value);
  return "children" in node && Array.isArray(node.children)
    ? node.children.map(textOf).join("")
    : "";
};

describe("a diff that only the worker colors", () => {
  it("takes its answer over the colors of an earlier diff that reads alike", async () => {
    expect(await ensureBuiltinShikiLang("rust")).toBe(true);
    // Past the line cap no pass runs before the worker's answer.
    const at = 20_000;
    const open = `/* ${"ab ".repeat(1400)}`.slice(0, DIFF_MAX_LINE_CHARS - 1);
    const text = (first: string, pad: number) => {
      const of = (marker: string, lines: string[]) =>
        lines.map((line) => marker + line);
      const rows = Array.from({ length: 40 }, (_, i) => `let b${i} = ${i};`);
      return [
        "--- a/x.rs",
        "+++ b/x.rs",
        `@@ -${at},2 +${at},40 @@`,
        ...of("-", [first, "let after = 1;"]),
        ...of(
          "+",
          rows.map((row) => `${row} // ${"y".repeat(pad)}`),
        ),
        "",
      ].join("\n");
    };
    // The same old side as drawn: one ends its comment past the cut, one never.
    const long = text(`${open}*/`, 3800);
    const short = shortenLongLines(long, DIFF_MAX_LINE_CHARS);
    const answer = await handle({
      id: 1,
      filePath: "x.rs",
      lang: "rust",
      hunkText: short.text,
      cutLines: short.cutLines,
      content: null,
      tmGrammar: null,
    });
    // The worker has a cache of its own.
    _cacheMap.clear();
    const first = build("x.rs", text(open, 10));
    expect(colorsOf(first, "old", at + 1)[0]?.[0]).toContain("comment");
    const file = build("x.rs", long);
    expect(file._oldFileContent).toBe(first._oldFileContent);
    file.initSyntax({
      registerHighlighter: {
        ...shikiDiffHighlighter(),
        getAST: (raw) => {
          const side = answer?.sides.find((one) => one.raw === raw);
          if (!side) throw new Error("not a side of the answer");
          return side.ast;
        },
      },
    });
    expect(colorsOf(file, "old", at + 1)[0]).toEqual(AFTER_RUST);
  });
});

/** The Changes pane over `path`, whose diff read answers `text`. */
function changes(path: string, text: string) {
  readsAs(path, text);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: 7, newSize: 7 });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [{ path, staged: null, unstaged: "modified" }],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path, staged: false, untracked: false },
  });
  return render(wrap(<DiffViewer repoPath="/repo" />));
}
const readsAs = (path: string, text: string) =>
  vi.mocked(gitDiffFile).mockResolvedValue({
    filePath: path,
    text,
    isBinary: false,
    isTruncated: false,
  });

describe("a pane that shows a cut line", () => {
  /** The colored tokens the pane draws for `text`. */
  const tokens = (container: HTMLElement, text: string) =>
    [...container.querySelectorAll<HTMLElement>("span")].filter(
      (el) => el.children.length === 0 && el.textContent === text,
    );

  /** A comment that `tail`, past the cut, can end. */
  const edited = (name: string, tail: string) =>
    patch("x.js", `${name} = `, [
      `/* ${"lorem, ".repeat(700)}${tail}`,
      "let after = 1;",
    ]);

  it("hands the rests to the diff pane's build", async () => {
    const { container } = render(
      wrap(<GitDiffView filePath="x.json" text={json("pane")} />),
    );
    await waitFor(() =>
      expect(tokens(container, '"after"')[0]).toHaveClass("hljs-attr"),
    );
  });

  it("keeps the colors through a change of theme and back", async () => {
    await ensureBuiltinShikiLang("rust");
    const { container } = render(
      wrap(<GitDiffView filePath="x.rs" text={rust("theme")} />),
    );
    const view = () =>
      container.querySelector('[data-component="git-diff-view"]');
    const isColored = () => {
      const lets = tokens(container, "let");
      expect(lets).toHaveLength(2);
      for (const el of lets)
        expect(el.getAttribute("style")).toContain("--gd-syn-keyword");
    };
    await waitFor(isColored);
    for (const theme of ["dark", "light"]) {
      act(() => {
        document.documentElement.classList.toggle("dark", theme === "dark");
      });
      await waitFor(() => expect(view()).toHaveAttribute("data-theme", theme));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      isColored();
    }
  });

  it("hands the rests to the Changes pane's build", async () => {
    const { container } = changes("x.json", json("changes"));
    await waitFor(() =>
      expect(tokens(container, '"after"')[0]).toHaveClass("hljs-attr"),
    );
  });

  it("redraws the Changes pane only when what colors it changed", async () => {
    // A change inside a long word past the cut leaves the shortened rest alone.
    const word = (middle: string) =>
      `${"a".repeat(150)}${middle}${"b".repeat(150)}`;
    const text = (middle: string, end: string) =>
      edited("changesPane", `${word(middle)}${end}`);
    const { container } = changes("x.js", text("one", "*/"));
    await waitFor(() =>
      expect(tokens(container, "let")[0]).toHaveClass("hljs-keyword"),
    );
    const row = tokens(container, "let")[0];
    readsAs("x.js", text("two", "*/"));
    await act(() => client.invalidateQueries());
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(tokens(container, "let")[0]).toBe(row);

    readsAs("x.js", text("two", ""));
    await act(() => client.invalidateQueries());
    await waitFor(() =>
      expect(tokens(container, "let after = 1;")[0]).toHaveClass(
        "hljs-comment",
      ),
    );
  });

  it("redraws the diff pane after an edit past the cut", async () => {
    const pane = (tail: string) =>
      wrap(<GitDiffView filePath="x.js" text={edited("diffPane", tail)} />);
    const { container, rerender } = render(pane(""));
    await waitFor(() =>
      expect(tokens(container, "let after = 1;")[0]).toHaveClass(
        "hljs-comment",
      ),
    );
    rerender(pane("*/"));
    await waitFor(() =>
      expect(tokens(container, "let")[0]).toHaveClass("hljs-keyword"),
    );
  });

  it("keeps the rows when the same diff is read again", async () => {
    const pane = () =>
      wrap(
        <GitDiffView
          filePath="x.js"
          text={edited("sameDiff", "*/").split("").join("")}
        />,
      );
    const { container, rerender } = render(pane());
    await waitFor(() =>
      expect(tokens(container, "let")[0]).toHaveClass("hljs-keyword"),
    );
    const row = tokens(container, "let")[0];
    rerender(pane());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(tokens(container, "let")[0]).toBe(row);
  });

  it("hands the rests to the worker, and draws its colors", async () => {
    // Past the main thread's budget for Shiki.
    const more = Array.from({ length: 150 }, () => `// ${"x".repeat(1000)}`);
    const { container } = render(
      wrap(<GitDiffView filePath="x.rs" text={rust("pane", more)} />),
    );
    await waitFor(
      () => {
        // The line after the cut one, which is a string without the rest.
        const lets = tokens(container, "let");
        expect(lets).toHaveLength(2);
        expect(lets[1].getAttribute("style")).toContain("--gd-syn-keyword");
      },
      { timeout: 10_000 },
    );
    const rests = asked[0].cutLines.map(({ rest }: CutLine) => rest !== "");
    expect(rests).toEqual([true]);
  }, 20_000);
});

describe("a change past the cut", () => {
  /** A line that goes on with `end` past the cut, and what is drawn of it. */
  const long = (end: string) => `data = "${"ab ".repeat(1400)}${end}`;
  const near = (end: string) => `${long("").slice(-200)}${end}`;
  const changed = (path: string, was: string, now: string, first = "f();") =>
    [
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,4 +1,4 @@",
      ` ${first}`,
      " let before = 1;",
      `-${was}`,
      `+${now}`,
      " let after = 1;",
      "",
    ].join("\n");
  /** The lines the pane draws, in order. */
  const rows = (container: HTMLElement) =>
    [
      ...container.querySelectorAll(
        ".diff-line-content-raw, .diff-line-syntax-raw",
      ),
    ].map((el) => el.textContent?.replace(/[\r\n]+$/, ""));
  const NOTE =
    "2 long lines shortened for performance, shown from near the change";

  it.each([
    [
      "the diff pane",
      (path: string, text: string) =>
        render(wrap(<GitDiffView filePath={path} text={text} />)),
    ],
    ["the Changes pane", changes],
  ])("is drawn in %s, when nothing else changed", async (name, open) => {
    const path = `${name.replaceAll(" ", "-")}.js`;
    const { container } = open(path, changed(path, long('old"'), long('new"')));
    await waitFor(() =>
      expect(rows(container)).toEqual([
        "f();",
        "let before = 1;",
        near('old"'),
        near('new"'),
        "let after = 1;",
      ]),
    );
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it("leaves the note alone where no line is drawn from near a change", async () => {
    const text = changed("x.js", "let a = 1;", long('new"'));
    render(wrap(<GitDiffView filePath="x.js" text={text} />));
    expect(
      await screen.findByText("1 long line shortened for performance"),
    ).toBeInTheDocument();
  });

  it.each([
    [0, 0, 0, NOTE],
    [0, DIFF_LINE_CAP, 8, "2 long lines shortened, shown from near the change"],
    [
      1,
      0,
      0,
      "3 long lines shortened for performance, 2 of them shown from near the change",
    ],
    [
      1,
      DIFF_LINE_CAP,
      9,
      "3 long lines shortened, 2 of them shown from near the change",
    ],
  ])(
    "is named in the note, with %i other long lines and %i short ones, %i hidden",
    async (others, more, hidden, note) => {
      const text = changed("x.js", long('old"'), long('new"'))
        .replace("@@ -1,4 +1,4 @@", `@@ -1,4 +1,${4 + others + more} @@`)
        .concat(`+${long("other")}\n`.repeat(others))
        .concat("+f();\n".repeat(more));
      render(wrap(<GitDiffView filePath="x.js" text={text} />));
      expect(await screen.findByText(note)).toBeInTheDocument();
      const button = screen.queryByRole("button", { name: "Show full diff" });
      expect(button?.parentElement?.firstChild?.textContent).toBe(
        hidden > 0 ? `${hidden} more lines hidden for performance` : undefined,
      );
    },
  );

  it("stages the whole lines, as a hunk and one by one", async () => {
    const text = changed("x.js", long('old" + 1'), long('new" + 1'));
    const { container } = changes("x.js", text);
    await waitFor(() => expect(rows(container)).toContain(near('new" + 1')));
    fireEvent.click(screen.getByRole("button", { name: /^Stage hunk/ }));
    await waitFor(() => expect(gitApplyPatch).toHaveBeenCalledTimes(1));
    const [, patched, cached, reverse] = vi.mocked(gitApplyPatch).mock.calls[0];
    expect([cached, reverse]).toEqual([true, false]);
    expect(patched.split("\n")).toEqual(
      expect.arrayContaining([`-${long('old" + 1')}`, `+${long('new" + 1')}`]),
    );

    const gutter = container
      .querySelector('span[data-line-new-num="3"]')
      ?.closest(".diff-line-num");
    if (!gutter) throw new Error("no line number");
    await waitFor(() => {
      fireEvent.mouseDown(gutter, { button: 0, buttons: 1 });
      fireEvent.mouseUp(document);
      expect(screen.getByTitle("1 line selected")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));
    await waitFor(() =>
      expect(gitApplyPartial).toHaveBeenCalledWith(
        "/repo",
        text,
        [{ side: "new", line: 3 }],
        true,
        false,
      ),
    );
  });

  it("drops a line selection when the lines move", async () => {
    const text = (was: string) => changed("x.js", long(was), long("new, 2"));
    const { container } = changes("x.js", text("old, 2"));
    await waitFor(() => expect(rows(container)).toContain(near("new, 2")));
    const gutter = container.querySelector('span[data-line-new-num="3"]');
    fireEvent.mouseDown(gutter as Element, { button: 0, buttons: 1 });
    fireEvent.mouseUp(document);
    expect(await screen.findByTitle("1 line selected")).toBeInTheDocument();
    readsAs("x.js", text("new, 1"));
    await act(() => client.invalidateQueries());
    // The new line's text is the same, but its change is further on.
    await waitFor(() =>
      expect(rows(container)).toContain(`${near("new, 2").slice(5)}`),
    );
    expect(screen.queryByTitle("1 line selected")).toBeNull();
  });

  function Composer({ onClose }: { onClose: () => void }) {
    const { text, setText, forget } = useKeptDraft(LINE_COMPOSER_KEEP_ID);
    return (
      <>
        <textarea
          aria-label="Comment"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="button"
          onClick={() => {
            forget();
            onClose();
          }}
        >
          Close comment
        </button>
      </>
    );
  }
  const lineWidget: LineWidget = {
    enabled: true,
    render: ({ onClose }) => <Composer onClose={onClose} />,
  };

  it("keeps an open comment on its line, or the rows until it closes", async () => {
    const onRowsHeld = vi.fn();
    const pane = (was: string, first?: string) =>
      wrap(
        <GitDiffView
          filePath="x.js"
          text={changed("x.js", long(was), long("new, 2"), first)}
          lineWidget={lineWidget}
          onRowsHeld={onRowsHeld}
          forceUnified
          forgePatch={{ source: null, scope: "one" }}
        />,
      );
    const { container, rerender } = render(pane("old, 2"));
    const line = () =>
      container.querySelector('span[data-line-new-num="3"]')?.closest("tr");
    await waitFor(() => expect(line()).toBeTruthy());
    fireEvent.mouseOver(line()?.querySelector(".diff-line-num") as Element);
    fireEvent.mouseDown(line()?.querySelector(".diff-add-widget") as Element);
    fireEvent.change(await screen.findByLabelText("Comment"), {
      target: { value: "kept" },
    });

    // Another line changes: new rows, the comment back on its line.
    rerender(pane("old, 2", "g();"));
    await waitFor(() => expect(rows(container)).toContain("g();"));
    expect(screen.getByLabelText("Comment")).toHaveValue("kept");

    // The old line changes, and with it the place both are drawn from.
    expect(onRowsHeld).not.toHaveBeenCalledWith(true);
    rerender(pane("new, 1", "g();"));
    await waitFor(() => expect(onRowsHeld).toHaveBeenLastCalledWith(true));
    expect(rows(container)).toContain(near("old, 2"));
    expect(screen.getByLabelText("Comment")).toHaveValue("kept");
    fireEvent.click(screen.getByRole("button", { name: "Close comment" }));
    await waitFor(() =>
      expect(rows(container)).toContain(near("new, 1").slice(5)),
    );
    expect(rows(container)).toContain(near("new, 2").slice(5));
  });
});

describe("the changed lines of a diff drawn from its hunks alone", () => {
  const long = (end: string) => `data = "${"ab ".repeat(1400)}${end}`;
  /** Two rows, the second the first one's end. */
  const [row, end] = [long(""), long("").slice(-200)];
  const AT = 2998;
  const textOf = (path: string, body: string[]) => {
    const count = (side: string) =>
      body.filter((line) => line[0] === side || line[0] === " ").length;
    return [
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${AT},${count("-")} +${AT},${count("+")} @@`,
      ...body,
      "",
    ].join("\n");
  };
  /** The changed lines on screen, as a sign and a line number. */
  const changed = (container: HTMLElement) =>
    drawnRows(container)
      .flatMap((row) => [
        row.old?.kind === "removed" ? `-${row.old.line}` : [],
        row.new?.kind === "added" ? `+${row.new.line}` : [],
      ])
      .flat()
      .sort();
  const inLayout = (diffViewMode: "unified" | "split") => {
    const settings = { ...DEFAULT_SETTINGS, diffViewMode };
    vi.mocked(loadSettings).mockResolvedValue(settings);
    client.setQueryData(settingsKeys.settings, settings);
  };

  describe.each(["unified", "split"] as const)("in the %s layout", (layout) => {
    it.each([
      ["a blank line added at the end", [" a", " b", "+"], ["+3000"]],
      ["a blank line removed at the end", [" a", " b", "-"], ["-3000"]],
      ["a blank line added beside one", [" a", " ", "+"], ["+3000"]],
      [
        "a context line between two with its start",
        [`-${row}1`, ` ${row}2`, `+${row}3`],
        ["+2999", "-2998"],
      ],
    ])("draws %s", async (name, body, want) => {
      inLayout(layout);
      const path = `${name.replaceAll(/\W/g, "-")}.txt`;
      const { container } = render(
        wrap(<GitDiffView filePath={path} text={textOf(path, body)} />),
      );
      await waitFor(() => expect(changed(container)).toEqual(want));
      const split = container.querySelector("td[data-side]") !== null;
      expect(split).toBe(layout === "split");
    });

    it("shows which of two rows moved, with a blank line beside them", async () => {
      inLayout(layout);
      const body = [`-${row}1`, `-${end}2`, `+${end}1`, `+${row}2`, "+"];
      const text = textOf("swap.txt", body);
      const { container } = render(
        wrap(<GitDiffView filePath="swap.txt" text={text} />),
      );
      await waitFor(() =>
        expect(changed(container)).toEqual([
          "+2998",
          "+2999",
          "+3000",
          "-2998",
          "-2999",
        ]),
      );
      const textsOf = (side: "old" | "new") =>
        drawnRows(container).flatMap((drawn) => drawn[side]?.text ?? []);
      // The long row from its beginning: first on the old side, second on the new.
      const start = row.slice(0, DIFF_MAX_LINE_CHARS - 1);
      expect(textsOf("old")).toEqual([start, `${end}2`]);
      expect(textsOf("new")).toEqual([`${end}1`, start, ""]);
    });

    it("draws nothing where no line changed", async () => {
      inLayout(layout);
      // An empty build looks like one still under way, so a diff that mounts after
      // it says when both are done.
      const { container } = render(
        wrap(
          <>
            <GitDiffView
              filePath="x.txt"
              text={textOf("x.txt", [" a", " b"])}
            />
            <GitDiffView
              filePath="y.txt"
              text={textOf("y.txt", [" a", " b", "+"])}
            />
          </>,
        ),
      );
      await waitFor(() => expect(changed(container)).toEqual(["+3000"]));
      const views = container.querySelectorAll<HTMLElement>(
        '[data-component="git-diff-view"]',
      );
      expect(views).toHaveLength(2);
      expect(drawnRows(views[0])).toEqual([]);
    });

    it("opens a comment on the added line's own side and number", async () => {
      inLayout(layout);
      const { container } = render(
        wrap(
          <GitDiffView
            filePath="comment.txt"
            text={textOf("comment.txt", [" a", " b", "+"])}
            lineWidget={{
              enabled: true,
              render: ({ side, line }) => <p>{`Comment on ${side} ${line}`}</p>,
            }}
          />,
        ),
      );
      await waitFor(() => expect(changed(container)).toEqual(["+3000"]));
      const number = container.querySelector(
        layout === "split"
          ? 'td[data-side="new"] [data-line-num="3000"]'
          : '[data-line-new-num="3000"]',
      );
      fireEvent.mouseOver(number?.closest("td") as Element);
      fireEvent.mouseDown(
        number?.closest("tr")?.querySelector(".diff-add-widget") as Element,
      );
      expect(await screen.findByText("Comment on new 3000")).toBeVisible();
    });
  });

  it("stages a blank line added at the end by its number", async () => {
    const text = textOf("stage.txt", [" a", " b", "+"]);
    const { container } = changes("stage.txt", text);
    await waitFor(() => expect(changed(container)).toEqual(["+3000"]));
    const number = container.querySelector('[data-line-new-num="3000"]');
    fireEvent.mouseDown(number as Element, { button: 0, buttons: 1 });
    fireEvent.mouseUp(document);
    expect(await screen.findByTitle("1 line selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));
    await waitFor(() =>
      expect(gitApplyPartial).toHaveBeenCalledWith(
        "/repo",
        text,
        [{ side: "new", line: 3000 }],
        true,
        false,
      ),
    );
  });
});
