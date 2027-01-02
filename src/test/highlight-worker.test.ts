import { readFileSync } from "node:fs";
import { highlighter } from "@git-diff-view/core";
import hljs from "highlight.js/lib/core";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FileTokens,
  FileWorkRequest,
  HighlightWorkRequest,
} from "@/features/diff/highlight-worker-shared";
import { installPatchedJsGrammars } from "@/features/diff/hljs-ts-no-jsx";
import {
  displayLine,
  hljsTokens,
  type LineRun,
  runsOf,
} from "@/features/files/line-runs";
import type { CustomLanguage } from "@/lib/settings/api";

// Each case gets modules of its own: a worker starts with no grammar loaded,
// and which grammars are loaded is what some of these cases are about.
async function freshWorker() {
  vi.resetModules();
  const worker = await import("@/features/diff/highlight-worker");
  const shiki = await import("@/features/diff/shiki-highlighter");
  return { ...worker, ...shiki };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const request = (
  lang: string,
  text: string,
  over: Partial<FileWorkRequest> = {},
): FileWorkRequest => ({
  kind: "file",
  engine: "shiki",
  lang,
  customLanguages: [],
  text,
  cutLineStarts: [],
  ...over,
});

const customLanguage = (over: Partial<CustomLanguage>): CustomLanguage => ({
  id: "spells",
  name: "Spells",
  keywords: "",
  lineComment: "",
  blockCommentStart: "",
  blockCommentEnd: "",
  stringDelimiters: "",
  caseInsensitive: false,
  ...over,
});

/** The request for a file's lines, those past the display cap cut. */
function requestFor(lang: string, lines: readonly string[]): FileWorkRequest {
  const cutLineStarts: number[] = [];
  let at = 0;
  const drawn = lines.map((line) => {
    const { text, hidden } = displayLine(line);
    if (hidden > 0) cutLineStarts.push(at);
    at += text.length + 1;
    return text;
  });
  return request(lang, drawn.join("\n"), { cutLineStarts });
}

const runsByLine = (text: string, tokens: FileTokens | null) => {
  if (!tokens) throw new Error("no tokens");
  return text.split("\n").map((line, i) => runsOf(line, tokens, i));
};

const joined = (runs: readonly LineRun[]) => runs.map((r) => r.text).join("");

/** A TextMate grammar that colors the word `magic` as a keyword. */
const magicGrammar = {
  scopeName: "source.magic",
  patterns: [{ match: "\\bmagic\\b", name: "keyword.control.magic" }],
};

describe("a whole file's tokens", () => {
  it.each([
    ["src/features/repository/BranchSwitcher.tsx", "tsx"],
    ["src-tauri/src/github/pr.rs", "rust"],
  ])(
    "of %s join to its lines and equal one unbroken pass",
    async (file, lang) => {
      const { fileTokens, shikiLineTokens } = await freshWorker();
      const text = readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((line) => displayLine(line).text)
        .join("\n");
      const runs = runsByLine(text, await fileTokens(request(lang, text)));
      const wrong = text
        .split("\n")
        .filter((line, i) => joined(runs[i]) !== line);
      expect(wrong).toEqual([]);

      const colors = (parts: { length: number; color?: string }[]) =>
        parts.map((p) => `${p.color} `.repeat(p.length)).join("");
      const whole = shikiLineTokens(text, lang).lines;
      expect(whole.length).toBe(runs.length);
      const different = whole.filter(
        (line, i) =>
          colors(
            line.map((t) => ({ length: t.content.length, color: t.color })),
          ) !== colors(runs[i].map((r) => ({ length: r.text.length, ...r }))),
      );
      expect(different).toEqual([]);
    },
    120_000,
  );

  it("keeps a construct open from one chunk to the next", async () => {
    const { fileTokens } = await freshWorker();
    const text = `/*\n${"inside the comment\n".repeat(8_000)}*/ fn main() {}`;
    const runs = runsByLine(text, await fileTokens(request("rust", text)));
    const styles = new Set(
      runs.slice(1, -1).map((line) => JSON.stringify(line)),
    );
    expect([...styles]).toEqual([
      JSON.stringify([
        {
          text: "inside the comment",
          color: "var(--gd-syn-comment)",
          italic: true,
        },
      ]),
    ]);
    expect(runs.at(-1)?.at(-1)?.color).not.toBe("var(--gd-syn-comment)");
  });

  it.each([
    ["", [[]]],
    ["\n", [[], []]],
    ["\n\n", [[], [], []]],
  ])("counts the lines of %j", async (text, expected) => {
    const { fileTokens } = await freshWorker();
    const tokens = await fileTokens(request("rust", text));
    expect(runsByLine(text, tokens)).toEqual(expected);
    expect(tokens?.lineStarts.length).toBe(expected.length + 1);
  });

  const LONG = "QUJD".repeat(1_500);
  // 11 characters with the line break: the first chunk ends after 5,819 of them.
  const filler = (count: number) => Array<string>(count).fill("let a = 1;");
  const rest = ['let b = "x";', "fn f() -> i32 { 2 }"];

  it.each([
    ["between others", ["let a = 1;", 0, ...rest]],
    ["at the start", [0, ...rest]],
    ["at the end", [...rest, 0]],
    ["beside another", ["let a = 1;", 0, 1, ...rest]],
    ["in a comment", ["/* a", 0, "b", "c */ let d = 1;"]],
    ["up to a chunk's end", [...filler(5_455), 0, ...rest]],
    ["just past a chunk's end", [...filler(5_819), 0, ...rest]],
  ])("color no other line for a cut one %s", async (_name, rows) => {
    const { fileTokens } = await freshWorker();
    // A number stands for a line with the value in it, long or short.
    const colored = async (value: string) => {
      const own = [`let i = "${value}";`, `/* ${value} */`];
      const lines = rows.map((r) => (typeof r === "number" ? own[r] : r));
      const req = requestFor("rust", lines);
      const tokens = await fileTokens(req);
      const runs = runsByLine(req.text, tokens);
      expect(runs.map(joined).join("\n")).toBe(req.text);
      expect(tokens?.lineStarts.length).toBe(lines.length + 1);
      return { runs, cuts: req.cutLineStarts.length };
    };
    const isOwn = (row: string | number) => typeof row === "number";
    const cut = await colored(LONG);
    const short = await colored("QUJD");
    expect(cut.cuts).toBe(rows.filter(isOwn).length);
    expect(short.cuts).toBe(0);
    const wrong = cut.runs.filter(
      (line, i) =>
        !isOwn(rows[i]) &&
        JSON.stringify(line) !== JSON.stringify(short.runs[i]),
    );
    expect(wrong).toEqual([]);
    // The cut line itself starts from what comes before it.
    const first = rows.indexOf(0);
    expect(cut.runs[first][0].color).toBe(short.runs[first][0].color);
  });

  it("color a cut line in a comment as the comment", async () => {
    const { fileTokens } = await freshWorker();
    const req = requestFor("rust", ["/* a", LONG, "b */"]);
    const runs = runsByLine(req.text, await fileTokens(req));
    expect(runs[1]).toEqual([
      {
        text: LONG.slice(0, 4_000),
        color: "var(--gd-syn-comment)",
        italic: true,
      },
    ]);
  });

  it("gives a line all the time it needs", async () => {
    const { fileTokens } = await freshWorker();
    const req = request("tsx", 'const a = <p id="b">{c}</p>;');
    const expected = await fileTokens(req);
    // A second passes each time Shiki looks at the clock.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      now += 1_000;
      return now;
    });
    expect(await fileTokens(req)).toEqual(expected);
    clock.mockRestore();
    expect(expected?.ends.length).toBeGreaterThan(5);
  });

  it("colors with a custom TextMate grammar", async () => {
    const { fileTokens } = await freshWorker();
    const text = "some magic here";
    const [runs] = runsByLine(
      text,
      await fileTokens(
        request("spells", text, {
          customLanguages: [customLanguage({ tmGrammar: magicGrammar })],
        }),
      ),
    );
    expect(runs.find((r) => r.text === "magic")?.color).toMatch(/^var\(--gd/);
    expect(joined(runs)).toBe(text);
  });

  it("answers null for a language it has no grammar for", async () => {
    const { fileTokens } = await freshWorker();
    expect(await fileTokens(request("nonsense", "a"))).toBeNull();
    expect(await fileTokens(request("constructor", "a"))).toBeNull();
    // A grammar Shiki refuses.
    expect(
      await fileTokens(
        request("broken", "a", {
          customLanguages: [
            customLanguage({ id: "broken", tmGrammar: { patterns: 3 } }),
          ],
        }),
      ),
    ).toBeNull();
    for (const lang of ["nonsense", "constructor"])
      expect(
        await fileTokens(request(lang, "a", { engine: "hljs" })),
      ).toBeNull();
  });

  it("colors with highlight.js as the window does", async () => {
    const spells = customLanguage({
      id: "keywordspells",
      keywords: "magic",
      lineComment: "%",
      stringDelimiters: "'",
    });
    const css = customLanguage({ id: "css", keywords: "magic" });
    // The stock grammar takes the generic for a tag, which the later text closes.
    const generic =
      "const id = <T>(a: T) => a;\nconst end = '</T>';\nlet b = 1;";
    const stock = hljs.newInstance();
    stock.registerLanguage("typescript", typescript);
    stock.registerLanguage("xml", xml);
    expect(
      stock.highlight(generic, { language: "typescript" }).value,
    ).toContain("hljs-tag");
    const cases: [lang: string, text: string, custom: CustomLanguage[]][] = [
      ["typescript", generic, []],
      ["markdown", "---\ntitle: a # b\n---\n# Title\nsnake_case_word", []],
      ["keywordspells", "magic 'a magic' 7 % magic", [spells]],
      // A language of the user's inside another: their own CSS in HTML.
      ["xml", "<style>\nmagic color\n</style>", [spells, css]],
    ];
    // The worker first: its engine is this thread's too, and patching that one
    // here would hide a worker that doesn't.
    const inWorker: (FileTokens | null)[] = [];
    for (const [lang, text, customLanguages] of cases) {
      const { fileTokens } = await freshWorker();
      inWorker.push(
        await fileTokens(
          request(lang, text, { engine: "hljs", customLanguages }),
        ),
      );
    }
    const engine = highlighter.getHighlighterEngine();
    installPatchedJsGrammars(engine);
    const { ensureCustomLanguages } = await import("@/features/diff/syntax");
    ensureCustomLanguages([spells, css]);
    for (const [i, [lang, text]] of cases.entries()) {
      const inWindow = hljsTokens(engine.highlight(lang, text));
      expect(inWorker[i], lang).toEqual(inWindow);
      expect(inWindow.palette.length, lang).toBeGreaterThan(1);
    }
    const [ts, front, own, embedded] = inWorker;
    expect(runsByLine(generic, ts)[2][0]).toEqual({
      text: "let",
      className: "hljs-keyword",
    });
    expect(runsByLine(cases[1][1], front)[1][0]).toEqual({
      text: "title:",
      className: "hljs-attr",
    });
    const magic = { text: "magic", className: "hljs-keyword" };
    expect(runsByLine(cases[2][1], own)[0][0]).toEqual(magic);
    expect(runsByLine(cases[3][1], embedded)[1][0]).toEqual(magic);
  });

  it("takes the first 16 different string marks of a custom language", async () => {
    const { fileTokens } = await freshWorker();
    const marks = [..."!#$%&*+/:;<=>?@^~"];
    expect(marks).toHaveLength(17);
    const text = "^in the 16th^ ~in the 17th~";
    const tokens = await fileTokens(
      request("manymarks", text, {
        engine: "hljs",
        customLanguages: [
          // Blanks and repeated marks in between.
          customLanguage({
            id: "manymarks",
            stringDelimiters: marks.join(" !\t"),
          }),
        ],
      }),
    );
    const [runs] = runsByLine(text, tokens);
    expect(
      runs.filter((r) => r.className === "hljs-string").map((r) => r.text),
    ).toEqual(["^in the 16th^"]);
  });

  it("keeps a comment's color above code nested deeper than the stack", async () => {
    const { fileTokens } = await freshWorker();
    const text = `/* one\ntwo */\n${"`${".repeat(20_000)}`;
    const runs = runsByLine(
      text,
      await fileTokens(request("javascript", text, { engine: "hljs" })),
    );
    expect(runs.slice(0, 2)).toEqual([
      [{ text: "/* one", className: "hljs-comment" }],
      [{ text: "two */", className: "hljs-comment" }],
    ]);
  });

  it.each([
    ["hljs", "typescript"],
    ["shiki", "tsx"],
  ] as const)(
    "keeps a string open across a file's many empty lines, in %s",
    async (engine, lang) => {
      const { fileTokens } = await freshWorker();
      const lines = ["const a = `one"];
      for (let i = 0; i < 40; i++) lines.push("", "", `word ${i}`);
      lines.push("end`;", "const b = 1;");
      const text = lines.join("\n");
      const runs = runsByLine(
        text,
        await fileTokens(request(lang, text, { engine })),
      );
      const [style] = runs[lines.length - 2];
      for (let i = 3; i < 120; i += 3)
        expect(runs[i]).toEqual([{ ...style, text: lines[i] }]);
      expect(runs.at(-1)?.[0].text).toBe("const");
      expect(style.className ?? style.color).toMatch(/string/);
    },
  );
});

describe("a diff's request", () => {
  const diffRequest: HighlightWorkRequest = {
    id: 7,
    filePath: "a.rs",
    lang: "rust",
    hunkText: "@@ -1,2 +1,2 @@\n fn main() {\n-    1\n+    2\n",
    cutLines: [],
    content: { old: "fn main() {\n    1\n}\n", new: "fn main() {\n    2\n}\n" },
    tmGrammar: null,
  };

  it("answers each side's text and tree", async () => {
    const { handle, shikiDiffHighlighter } = await freshWorker();
    const answer = await handle(diffRequest);
    const highlighter = shikiDiffHighlighter();
    const expected = ["old", "new"].map((side) => {
      const raw = diffRequest.content?.[side as "old" | "new"] ?? "";
      const ast = highlighter.getAST(raw, "a.rs", "rust");
      // The diff library numbers the tree it was handed in place.
      highlighter.processAST(ast);
      return { raw, ast };
    });
    expect(answer).toEqual({ sides: expected });
    expect(answer?.sides[0].ast.children.length).toBeGreaterThan(3);
  });

  describe("and a file's, in the worker's own handler", () => {
    interface Posted {
      message: { id?: number; result: unknown };
      transfer?: ArrayBuffer[];
    }

    /** What the handler posts for `data`. */
    async function replyTo(data: unknown): Promise<Posted> {
      const posted: Posted[] = [];
      const scope = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        postMessage: (
          message: Posted["message"],
          options?: { transfer: ArrayBuffer[] },
        ) => {
          posted.push({ message, transfer: options?.transfer });
        },
      };
      vi.stubGlobal("self", scope);
      vi.stubGlobal("document", undefined);
      await freshWorker();
      vi.stubGlobal("document", window.document);
      scope.onmessage?.({ data });
      await vi.waitFor(() => expect(posted).toHaveLength(1), 30_000);
      return posted[0];
    }

    it("replies to a diff with its id", async () => {
      const { message } = await replyTo(diffRequest);
      expect(message.id).toBe(7);
      expect(message.result).toMatchObject({ sides: [{}, {}] });
    }, 40_000);

    it("hands over a file's three buffers", async () => {
      const { message, transfer } = await replyTo(
        request("rust", "fn main() {}"),
      );
      const tokens = message.result as FileTokens;
      expect(transfer).toEqual([
        tokens.lineStarts.buffer,
        tokens.ends.buffer,
        tokens.styles.buffer,
      ]);
    }, 40_000);

    it.each(["shiki", "hljs"] as const)(
      "replies null when %s can't color a file",
      async (engine) => {
        const { message } = await replyTo(request("nonsense", "a", { engine }));
        expect(message).toEqual({ result: null });
      },
      40_000,
    );
  });
});
