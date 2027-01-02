import { _cacheMap, highlighter } from "@git-diff-view/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import hljs, { type HLJSApi } from "highlight.js";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { createDiffFile } from "@/features/diff/DiffSurface";
import { HIGHLIGHT_MAX_CHARS_HLJS } from "@/features/diff/highlight-budget";
import { fileTokens } from "@/features/diff/highlight-worker";
import type {
  FileTokens,
  FileWorkRequest,
} from "@/features/diff/highlight-worker-shared";
import { ensureBuiltinShikiLang } from "@/features/diff/shiki-highlighter";
import { ensureCustomLanguages } from "@/features/diff/syntax";
import { FILE_WORKER_MAX_CHARS } from "@/features/diff/use-worker-highlight";
import { displayLine, type LineRun } from "@/features/files/line-runs";
import {
  type FileColors,
  useFileColors,
} from "@/features/files/use-file-colors";
import type { FileText } from "@/features/files/viewed-file";
import { TabPanel } from "@/features/repository/TabPanel";
import { readRepoSyntax } from "@/lib/git/api";
import { type CustomLanguage, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoSyntax: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.setConfig({ testTimeout: 60_000 });

const engine = highlighter.getHighlighterEngine();

/** Every worker made, one for each file asked for. A test answers it itself, in
 *  any order, and an ended one too: what comes late must change nothing. */
const workers: FakeWorker[] = [];
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  sent: FileWorkRequest[] = [];
  ended = false;
  constructor() {
    workers.push(this);
  }
  postMessage(message: FileWorkRequest) {
    this.sent.push(message);
  }
  terminate() {
    this.ended = true;
  }
}

const requests = () => workers.flatMap((w) => w.sent);
const ended = () => workers.map((w) => w.ended);

/** Answers with the worker's own code. */
const answer = async (req: FileWorkRequest) =>
  reply(req, await fileTokens(req).catch(() => null));
async function reply(req: FileWorkRequest, result: FileTokens | null) {
  const worker = workers.find((w) => w.sent.includes(req));
  await act(async () =>
    worker?.onmessage?.({ data: { result } } as MessageEvent),
  );
}

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;

/** Lets the frame come, then the task after it. */
async function afterPaint() {
  await act(async () => {
    const due = [...frames.values()];
    frames.clear();
    for (const frame of due) frame(0);
    await new Promise((done) => setTimeout(done, 0));
  });
}

/** Lets the pass start after the paint and answers what it asks for. */
async function afterPass() {
  const before = requests().length;
  await afterPaint();
  for (const req of requests().slice(before)) await answer(req);
}

/** Lets the settings and the shared syntax file arrive. */
const arrivals = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });

beforeEach(() => {
  workers.length = 0;
  frames.clear();
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.set(nextFrame, frame);
    return nextFrame++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(readRepoSyntax).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fileOf(text: string): FileText {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return { text, lines, lossy: false, encoding: "utf-8", bom: false };
}

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const clientWrapper = (client = newClient()) => {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
};

interface Props {
  path: string;
  file: FileText;
}

function mount(path: string, file: FileText) {
  return renderHook(
    (props: Props) => useFileColors({ repoPath: "C:/repo", ...props }),
    { initialProps: { path, file }, wrapper: clientWrapper() },
  );
}

const joined = (runs: readonly LineRun[]) => runs.map((r) => r.text).join("");
const isPlain = (runs: readonly LineRun[]) =>
  runs.every((r) => !r.className && !r.color);

/** Every line's runs, after a check that they hold the drawn text exactly. */
function allRuns(colors: FileColors, file: FileText) {
  const runs = file.lines.map((_, i) => colors.runsFor(i));
  expect(runs.map(joined)).toEqual(file.lines.map((l) => displayLine(l).text));
  return runs;
}
const plainLines = (colors: FileColors, file: FileText) =>
  allRuns(colors, file).map(isPlain);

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

const RUST = fileOf("fn a() {}\nfn b() {}\nfn c() {}\n");

describe("the first render", () => {
  it("is plain, and highlight.js is asked for only after the paint", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const file = fileOf("const a = 1;\n/* b\nc */\n");
    const { result } = mount("a.ts", file);
    const first = result.current;
    expect(plainLines(first, file)).toEqual([true, true, true]);
    expect(requests()).toEqual([]);
    await afterPaint();
    expect(requests()).toEqual([
      {
        kind: "file",
        engine: "hljs",
        lang: "typescript",
        customLanguages: [],
        text: file.lines.join("\n"),
        cutLineStarts: [],
      },
    ]);
    // Never in the window: a crafted text can keep highlight.js for minutes.
    expect(highlight).not.toHaveBeenCalled();
    await answer(requests()[0]);
    expect(ended()).toEqual([true]);
    expect(result.current).not.toBe(first);
    expect(plainLines(result.current, file)).toEqual([false, false, false]);
    expect(result.current.runsFor(2)).toEqual([
      { text: "c */", className: "hljs-comment" },
    ]);
  });

  it("is plain, and the worker is asked only after the paint", async () => {
    const { result } = mount("a.rs", RUST);
    expect(plainLines(result.current, RUST)).toEqual([true, true, true]);
    await arrivals();
    expect(requests()).toEqual([]);
    await afterPaint();
    expect(requests()).toMatchObject([
      { engine: "shiki", lang: "rust", text: RUST.lines.join("\n") },
    ]);
    expect(plainLines(result.current, RUST)).toEqual([true, true, true]);
    await answer(requests()[0]);
    expect(plainLines(result.current, RUST)).toEqual([false, false, false]);
  });

  it("answers one very long line and 50,000 lines at once", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const long = fileOf("let a = 1; ".repeat(190_000));
    const many = fileOf("let a = 1;\n".repeat(50_000));
    expect(long.text.length).toBeGreaterThan(2_000_000);
    const one = mount("a.ts", long);
    const other = mount("b.ts", many);
    expect(plainLines(one.result.current, long)).toEqual([true]);
    expect(allRuns(other.result.current, many).every(isPlain)).toBe(true);
    expect(highlight).not.toHaveBeenCalled();
    await afterPass();
    // The pass leaves the long line out; the many lines don't fit the budget.
    expect(highlight.mock.calls.map(([, text]) => text.length)).toEqual([0]);
    expect(plainLines(one.result.current, long)).toEqual([false]);
    expect(highlight.mock.calls.map(([, text]) => text.length)).toEqual([
      0, 1_000,
    ]);
    expect(isPlain(other.result.current.runsFor(49_999))).toBe(false);
  });
});

describe("the runs it hands out", () => {
  it("are the same array for a row drawn again, in the same object", async () => {
    const { result, rerender } = mount("a.ts", fileOf("const a = 1;"));
    await afterPass();
    const colors = result.current;
    const runs = colors.runsFor(0);
    expect(colors.runsFor(0)).toBe(runs);
    rerender({ path: "a.ts", file: { ...fileOf("const a = 1;") } });
    // Another `lines` array is another object to draw from.
    expect(result.current).not.toBe(colors);
    expect(result.current.runsFor(0)).toEqual(runs);
  });

  it("stay the same object while nothing it draws from changed", async () => {
    const file = fileOf("const a = 1;");
    const { result, rerender } = mount("a.ts", file);
    await afterPass();
    const colors = result.current;
    rerender({ path: "a.ts", file: { ...file } });
    await arrivals();
    expect(result.current).toBe(colors);
  });

  it("are empty for an empty line and an index outside the file", async () => {
    const { result } = mount("a.ts", fileOf("const a = 1;\n\nb"));
    await afterPass();
    expect(result.current.runsFor(1)).toEqual([]);
    expect(result.current.runsFor(3)).toEqual([]);
    expect(result.current.runsFor(-1)).toEqual([]);
  });

  it("keep at most 2,000 lines, each still right after that", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const file = fileOf("const a = 1;\n".repeat(50_000));
    const { result } = mount("a.ts", file);
    await afterPaint();
    const first = result.current.runsFor(0);
    for (let i = 1; i < 2_000; i++) result.current.runsFor(i);
    expect(result.current.runsFor(0)).toBe(first);
    expect(highlight).toHaveBeenCalledTimes(2_000);
    result.current.runsFor(2_000);
    expect(result.current.runsFor(0)).not.toBe(first);
    expect(result.current.runsFor(0)).toEqual(first);
  });
});

describe("a file without a pass", () => {
  it.each(["a.constructor", "constructor", "a.__proto__", "__proto__"])(
    "named %s stays plain and doesn't throw",
    async (name) => {
      const file = fileOf("const a = 1;");
      const { result } = mount(`src/${name}`, file);
      await arrivals();
      // No language, so no pass is even waiting for the paint.
      expect(frames.size).toBe(0);
      await afterPaint();
      expect(plainLines(result.current, file)).toEqual([true]);
      expect(requests()).toEqual([]);
    },
  );

  it.each([
    ["no language", "LICENSE", {}, 0],
    ["a language nobody knows", "a.zzz", { zzz: "no-such-language" }, 0],
    ["plain text", "a.zzz", { zzz: "plaintext" }, 1],
  ])("for %s stays plain", async (_name, path, syntaxMap, asked) => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap,
    });
    const file = fileOf("const a = 1;");
    const { result } = mount(path, file);
    await arrivals();
    await afterPass();
    expect(plainLines(result.current, file)).toEqual([true]);
    expect(requests()).toHaveLength(asked);
  });

  it.each([
    ["no lines", ""],
    ["one empty line", "\n"],
  ])("with %s has no runs", async (_name, text) => {
    const file = fileOf(text);
    const { result } = mount("a.ts", file);
    await afterPaint();
    expect(result.current.runsFor(0)).toEqual([]);
  });

  it("asks nobody about an empty file", async () => {
    mount("a.rs", fileOf(""));
    await afterPaint();
    expect(requests()).toEqual([]);
  });
});

describe("the user's languages", () => {
  const code = fileOf("some magic here");

  it("a personal extension map picks the language", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap: { foo: "rust" },
    });
    mount("a.foo", RUST);
    await arrivals();
    await afterPaint();
    expect(requests().map((r) => r.lang)).toEqual(["rust"]);
  });

  it("the repository's shared file alone picks it too", async () => {
    vi.mocked(readRepoSyntax).mockResolvedValue(
      JSON.stringify({ syntaxMap: { foo: "toml" }, customLanguages: [] }),
    );
    mount("a.foo", RUST);
    await arrivals();
    await afterPaint();
    expect(readRepoSyntax).toHaveBeenCalledWith("C:/repo");
    expect(requests().map((r) => r.lang)).toEqual(["toml"]);
  });

  it("the personal map wins over the shared one", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap: { foo: "rust" },
    });
    vi.mocked(readRepoSyntax).mockResolvedValue(
      JSON.stringify({ syntaxMap: { foo: "toml" }, customLanguages: [] }),
    );
    mount("a.foo", RUST);
    await arrivals();
    await afterPaint();
    expect(requests().map((r) => r.lang)).toEqual(["rust"]);
  });

  it("a keyword-only language is colored by highlight.js", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap: { spl: "spells" },
      customLanguages: [customLanguage({ keywords: "magic" })],
    });
    const { result } = mount("a.spl", code);
    await arrivals();
    await afterPass();
    expect(requests()).toMatchObject([
      {
        engine: "hljs",
        lang: "spells",
        customLanguages: [{ id: "spells", keywords: "magic" }],
      },
    ]);
    expect(result.current.runsFor(0)).toEqual([
      { text: "some " },
      { text: "magic", className: "hljs-keyword" },
      { text: " here" },
    ]);
  });

  it("a TextMate grammar goes to the worker with the request", async () => {
    const tmGrammar = {
      scopeName: "source.runes",
      patterns: [{ match: "magic", name: "keyword.control.runes" }],
    };
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap: { run: "runes" },
      customLanguages: [customLanguage({ id: "runes", tmGrammar })],
    });
    const { result } = mount("a.run", code);
    await arrivals();
    await afterPaint();
    expect(requests()).toMatchObject([
      { engine: "shiki", lang: "runes", customLanguages: [{ tmGrammar }] },
    ]);
    await answer(requests()[0]);
    const runs = result.current.runsFor(0);
    expect(joined(runs)).toBe("some magic here");
    expect(runs.find((r) => r.text === "magic")?.color).toMatch(/^var\(--gd/);
  });

  it("go along where the file can embed them", async () => {
    const css = customLanguage({ id: "css", keywords: "magic" });
    const runes = customLanguage({ id: "runes", tmGrammar: {} });
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      customLanguages: [runes, css],
    });
    mount("a.html", code);
    mount("a.rs", code);
    await arrivals();
    await afterPaint();
    expect(requests()).toHaveLength(2);
    const sent = requests().map((r) => [r.engine, r.customLanguages]);
    expect(Object.fromEntries(sent)).toEqual({ hljs: [css], shiki: [] });
  });

  /** The repository's settings, held back until the returned call. */
  const lateRepoSyntax = () => {
    let arrive: (syntax: string) => void = () => undefined;
    vi.mocked(readRepoSyntax).mockReturnValue(
      new Promise((resolve) => {
        arrive = resolve;
      }),
    );
    return async (syntax: object) => {
      arrive(JSON.stringify(syntax));
      await arrivals();
    };
  };

  it("that come with the repository's settings color the file again", async () => {
    const arrive = lateRepoSyntax();
    const html = fileOf("<style>\nmagic color\n</style>\n");
    const { result } = mount("a.html", html);
    await arrivals();
    await afterPass();
    const before = allRuns(result.current, html);
    expect(isPlain(before[0])).toBe(false);
    await arrive({
      customLanguages: [customLanguage({ id: "css", keywords: "magic" })],
    });
    // Meanwhile it keeps the colors it has.
    expect(allRuns(result.current, html)).toEqual(before);
    await afterPass();
    expect(requests().map((r) => r.customLanguages.map((c) => c.id))).toEqual([
      [],
      ["css"],
    ]);
    expect(result.current.runsFor(1)[0]).toEqual({
      text: "magic",
      className: "hljs-keyword",
    });
  });

  it.each([
    ["a.html", false],
    ["a.rs", true],
  ])(
    "ask nothing again for %s when the ones it is sent are the same",
    async (path, withKeywords) => {
      vi.mocked(loadSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        customLanguages: [customLanguage({ id: "css", keywords: "magic" })],
      });
      const arrive = lateRepoSyntax();
      const { result } = mount(path, code);
      await arrivals();
      await afterPass();
      expect(requests()).toHaveLength(1);
      const colors = result.current;
      const patterns = [{ match: "magic", name: "keyword" }];
      const runes = customLanguage({
        id: "runes",
        tmGrammar: { scopeName: "source.runes", patterns },
      });
      const late = customLanguage({ id: "late", keywords: "b" });
      await arrive({
        syntaxMap: { zzz: "runes" },
        customLanguages: withKeywords ? [runes, late] : [runes],
      });
      await afterPass();
      expect(requests()).toHaveLength(1);
      expect(result.current).toBe(colors);
    },
  );

  const magic = (id: string, name?: string) =>
    customLanguage(
      name
        ? {
            id,
            tmGrammar: {
              scopeName: `source.${id}`,
              patterns: [{ match: "magic", name }],
            },
          }
        : { id, keywords: "magic" },
    );
  /** Opens a file with these languages in the repository's settings; the call it returns reads
   *  the settings again. */
  const withRepoLanguages = async (
    path: string,
    customLanguages: CustomLanguage[],
  ) => {
    const client = new QueryClient();
    const syntaxMap = { run: "runes" };
    const answers = (languages: CustomLanguage[]) =>
      vi
        .mocked(readRepoSyntax)
        .mockResolvedValue(
          JSON.stringify({ syntaxMap, customLanguages: languages }),
        );
    answers(customLanguages);
    const { result } = renderHook(
      () => useFileColors({ repoPath: "C:/repo", path, file: code }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await arrivals();
    await afterPass();
    expect(plainLines(result.current, code)).toEqual([false]);
    expect(requests()).toHaveLength(1);
    return {
      result,
      readAgain: async (languages: CustomLanguage[]) => {
        answers(languages);
        await act(() => client.refetchQueries());
        await arrivals();
      },
    };
  };

  it.each([
    ["a.css", [magic("other", "keyword"), magic("css")]],
    ["a.run", [magic("css"), magic("runes", "keyword")]],
  ])(
    "ask nothing again for %s when only their places changed",
    async (path, languages) => {
      const { result, readAgain } = await withRepoLanguages(path, languages);
      const colors = result.current;
      await readAgain(languages.slice(1));
      expect(plainLines(result.current, code)).toEqual([false]);
      await afterPass();
      expect(requests()).toHaveLength(1);
      expect(result.current).toBe(colors);
    },
  );

  it.each([
    ["another grammar", magic("runes", "keyword")],
    ["a grammar in place of keywords", magic("runes")],
  ])("ask again for %s, the colors kept", async (_, first) => {
    const { result, readAgain } = await withRepoLanguages("a.run", [first]);
    const before = allRuns(result.current, code);
    await readAgain([magic("runes", "comment.line")]);
    await afterPaint();
    expect(allRuns(result.current, code)).toEqual(before);
    expect(requests()).toHaveLength(2);
    // As in the app, where each worker loads its script afresh: one knows a grammar by its id.
    vi.resetModules();
    const script = await import("@/features/diff/highlight-worker");
    await reply(requests()[1], await script.fileTokens(requests()[1]));
    expect(
      result.current.runsFor(0).find((r) => r.text === "magic")?.color,
    ).toBe("var(--gd-syn-comment)");
  });

  it("may give one id two grammars, each for its own repository", async () => {
    type Script = typeof import("@/features/diff/highlight-worker");
    // As in the app, each worker loads the script afresh and knows only what it
    // was asked itself.
    const scripts = new Map<FakeWorker, Script>();
    const magic = async (name: string) => {
      const tmGrammar = {
        scopeName: "source.twice",
        patterns: [{ match: "magic", name }],
      };
      vi.mocked(loadSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        syntaxMap: { run: "twice" },
        customLanguages: [customLanguage({ id: "twice", tmGrammar })],
      });
      const { result } = mount("a.run", code);
      await arrivals();
      await afterPaint();
      const worker = workers[workers.length - 1];
      const req = worker.sent[worker.sent.length - 1];
      let script = scripts.get(worker);
      if (!script) {
        vi.resetModules();
        script = await import("@/features/diff/highlight-worker");
        scripts.set(worker, script);
      }
      await reply(req, await script.fileTokens(req));
      return result.current.runsFor(0).find((r) => r.text === "magic")?.color;
    };
    expect(await magic("keyword.control.twice")).toBe("var(--gd-syn-keyword)");
    expect(await magic("comment.line.twice")).toBe("var(--gd-syn-comment)");
  });

  it("that arrive late start a new pass and drop the one under way", async () => {
    let arrive: (settings: typeof DEFAULT_SETTINGS) => void = () => undefined;
    vi.mocked(loadSettings).mockReturnValue(
      new Promise((resolve) => {
        arrive = resolve;
      }),
    );
    const { result } = mount("a.rs", RUST);
    await afterPaint();
    const [early] = requests();
    expect(early.lang).toBe("rust");
    arrive({ ...DEFAULT_SETTINGS, syntaxMap: { rs: "toml" } });
    await arrivals();
    expect(ended()).toEqual([true]);
    await afterPaint();
    expect(requests().map((r) => r.lang)).toEqual(["rust", "toml"]);
    await answer(early);
    expect(plainLines(result.current, RUST)).toEqual([true, true, true]);
  });
});

describe("an id that a custom language took", () => {
  const magic = (id: string) =>
    customLanguage({ id, name: id, keywords: "magic" });
  beforeEach(() => ensureCustomLanguages([]));
  afterEach(() => ensureCustomLanguages([]));

  it("is the built-in's again in a repository without that language", async () => {
    vi.stubGlobal("Worker", undefined);
    vi.mocked(readRepoSyntax).mockImplementation(async (repo) =>
      repo === "C:/a"
        ? JSON.stringify({ customLanguages: [magic("css")] })
        : null,
    );
    const file = fileOf("magic {}\na { color: red }\n".repeat(20_000));
    expect(file.text.length).toBeGreaterThan(HIGHLIGHT_MAX_CHARS_HLJS);
    const wrapper = clientWrapper();
    const seen: unknown[] = [];
    for (const repoPath of ["C:/b", "C:/a", "C:/b", "C:/a"]) {
      const { result, unmount } = renderHook(
        () => useFileColors({ repoPath, path: "x.css", file }),
        { wrapper },
      );
      await arrivals();
      await afterPaint();
      const [magicRun] = result.current.runsFor(0);
      seen.push([
        magicRun.className ?? "plain",
        // CSS's own colors on the next line: a pass has come, so plain is its word.
        !isPlain(result.current.runsFor(1)),
      ]);
      unmount();
    }
    const inB = ["plain", true];
    const inA = ["hljs-keyword", false];
    expect(seen).toEqual([inB, inA, inB, inA]);
  });

  it.each([
    ["the worker's tokens", FakeWorker],
    ["no worker", undefined],
  ])(
    "leaves an open file plain when its language is removed, with %s",
    async (_name, worker) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubGlobal("Worker", worker);
      const syntaxMap = { spl: "spells" };
      vi.mocked(loadSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        syntaxMap,
        customLanguages: [magic("spells")],
      });
      const client = newClient();
      const file = fileOf("magic\nmagic");
      const { result } = renderHook(
        () => useFileColors({ repoPath: "C:/repo", path: "a.spl", file }),
        { wrapper: clientWrapper(client) },
      );
      await arrivals();
      await afterPass();
      // The second line is drawn only after the removal.
      expect(isPlain(result.current.runsFor(0))).toBe(false);
      vi.mocked(loadSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        syntaxMap,
      });
      await act(() => client.invalidateQueries());
      await arrivals();
      await afterPass();
      expect(plainLines(result.current, file)).toEqual([true, true]);
      // No pass waits for another paint.
      expect(frames.size).toBe(0);
    },
  );

  it("is the built-in's again in diffs, for a text already drawn too", () => {
    // The worker's module, imported here, turned the library's color cache off.
    _cacheMap.setMaxLength(50);
    onTestFinished(() => _cacheMap.setMaxLength(0));
    const firstLine = (added: string, customLanguages: CustomLanguage[]) => {
      const file = createDiffFile(
        "x.css",
        `--- a/x.css\n+++ b/x.css\n@@ -1 +1,2 @@\n magic { color: red }\n+${added} {}\n`,
        { syntaxMap: {}, customLanguages },
      );
      file?.buildUnifiedDiffLines();
      return JSON.stringify(file?.getNewSyntaxLine(1)).includes("hljs-keyword");
    };
    const list = [magic("css")];
    expect({
      inTheList: firstLine("one", list),
      sameText: firstLine("one", []),
      otherText: firstLine("two", []),
      sameTextBack: firstLine("two", list),
    }).toEqual({
      inTheList: true,
      sameText: false,
      otherText: false,
      sameTextBack: true,
    });
    expect(_cacheMap.size).toBeGreaterThan(0);
  });

  it("means again what it did, an alias and a patched grammar too", () => {
    const text =
      '<style>\nmagic { color: red }\n</style>\nconst magic = <T>(a: T) => "b";\n';
    const own = ["css", "html", "typescript", "xml"];
    const paint = (id: string) => JSON.stringify(engine.highlight(id, text));
    const before = own.map(paint);
    const listed = engine.listLanguages();
    const list = ["css", "html", "spells", "typescript"].map(magic);
    // Twice: a second switch gives back the same.
    for (let round = 0; round < 2; round++) {
      ensureCustomLanguages(list);
      expect(own.filter((id, i) => paint(id) !== before[i])).toEqual(own);
      expect(engine.listLanguages()).toContain("spells");
      expect(paint("spells")).toContain("hljs-keyword");
      ensureCustomLanguages([]);
      expect(own.filter((id, i) => paint(id) !== before[i])).toEqual([]);
      expect(engine.listLanguages()).toEqual(listed);
      expect(engine.registered("spells")).toBe(false);
    }
  });

  it("leaves every alias with the language that had it", () => {
    let api: HLJSApi | undefined;
    engine.register("probe", (given) => {
      api = given;
      return { name: "probe", contains: [] };
    });
    api?.unregisterLanguage("probe");
    const ids = hljs.listLanguages();
    const aliases = [
      ...new Set(ids.flatMap((id) => hljs.getLanguage(id)?.aliases ?? [])),
    ];
    const owners = () =>
      aliases.map((alias) => `${alias}: ${api?.getLanguage(alias)?.name}`);
    const before = owners();
    expect(before).toEqual(
      expect.arrayContaining(["ml: SML (Standard ML)", "ls: LiveScript"]),
    );
    // One at a time: given back all together, each alias is claimed in the first
    // order again and ends where it was.
    const moved = engine.listLanguages().flatMap((id) => {
      const had = owners();
      ensureCustomLanguages([magic(id)]);
      ensureCustomLanguages([]);
      const has = owners();
      return has.filter((o, i) => o !== had[i]).map((o) => `${id}, ${o}`);
    });
    expect(moved).toEqual([]);
    expect(owners()).toEqual(before);
  });

  it("isn't a built-in of the pickers, whenever their list is first made", async () => {
    vi.resetModules();
    const syntax = await import("@/features/diff/syntax");
    onTestFinished(() => syntax.ensureCustomLanguages([]));
    syntax.ensureCustomLanguages([magic("spells")]);
    expect(engine.registered("spells")).toBe(true);
    const supported = syntax.supportedLanguages();
    expect(supported).toContain("css");
    expect(supported).not.toContain("spells");
  });
});

describe("the ceilings", () => {
  const LINE = "let a = 1; ";
  /** Lines of about 99 characters, `length` with the breaks between them. */
  const sized = (length: number) => {
    const text = `${LINE.repeat(9)}\n`.repeat(length / 100 + 1);
    return fileOf(`${text.slice(0, length - 1)};`);
  };

  it("color a highlight.js file whole at its budget, line by line past it", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const at = sized(HIGHLIGHT_MAX_CHARS_HLJS);
    const over = sized(HIGHLIGHT_MAX_CHARS_HLJS + 1);
    mount("a.ts", at);
    await afterPaint();
    expect(requests().map((r) => r.text === at.text)).toEqual([true]);
    expect(at.text.length).toBe(HIGHLIGHT_MAX_CHARS_HLJS);

    const { result } = mount("b.ts", over);
    await afterPaint();
    expect(requests()).toHaveLength(1);
    expect(highlight).not.toHaveBeenCalled();
    expect(isPlain(result.current.runsFor(5))).toBe(false);
    expect(highlight.mock.calls.map(([, text]) => text)).toEqual([
      over.lines[5],
    ]);
  });

  it("send a Shiki file at its ceiling, and color line by line past it", async () => {
    mount("a.rs", sized(FILE_WORKER_MAX_CHARS));
    await afterPaint();
    expect(requests().map((r) => r.text.length)).toEqual([
      FILE_WORKER_MAX_CHARS,
    ]);

    const { result } = mount("b.rs", sized(FILE_WORKER_MAX_CHARS + 1));
    await afterPaint();
    expect(requests()).toHaveLength(1);
    expect(result.current.runsFor(5)[0]).toEqual({
      text: "let",
      className: "hljs-keyword",
    });
  });

  it("send a Shiki line whole up to 10,000 characters, a longer one as drawn", async () => {
    const pair = "\u{1f600}";
    const long = `// ${"word ".repeat(799)}w${pair}${"x".repeat(6_000)}`;
    expect(long.indexOf(pair)).toBe(3_999);
    expect(long.length).toBe(10_001);
    const whole = "y".repeat(10_000);
    mount("a.rs", fileOf(`${long}\n${whole}\n${long}\nfn a() {}\n`));
    await afterPaint();
    const { text, cutLineStarts } = requests()[0];
    const drawn = long.slice(0, 3_999);
    expect(text).toBe([drawn, whole, drawn, "fn a() {}"].join("\n"));
    // The worker finds the cut lines by these: 3,999 and 10,000 characters, each
    // with its line break, come before the second.
    expect(cutLineStarts).toEqual([0, 14_001]);
  });

  it.each([
    ["highlight.js", "a.ts", HIGHLIGHT_MAX_CHARS_HLJS, 0],
    ["Shiki", "a.rs", FILE_WORKER_MAX_CHARS, 4_000],
  ])(
    "send %s the long lines whole only while the whole text fits",
    async (_name, path, budget, kept) => {
      const long = "x".repeat(4_999);
      const filler = Array<string>(budget / 1_000 - 10).fill("y".repeat(999));
      // No break follows the last line, so one more character fits on it.
      filler.push(`${filler.pop()}y`);
      const lines = [long, long, ...filler];
      expect(lines.join("\n").length).toBe(budget);
      mount(path, fileOf(lines.join("\n")));
      await afterPaint();
      mount(path, fileOf(`${lines.join("\n")}x`));
      await afterPaint();
      const [at, over] = requests();
      expect(at.text === lines.join("\n")).toBe(true);
      expect(at.cutLineStarts).toEqual([]);
      const cut = long.slice(0, kept);
      expect(over.text === [cut, cut, ...filler].join("\n") + "x").toBe(true);
      expect(over.cutLineStarts).toEqual([0, kept + 1]);
    },
  );

  it("send Shiki long lines whole up to 100,000 characters in one file", async () => {
    // A line that is drawn whole doesn't count.
    const drawn = "y".repeat(4_000);
    const long = Array<string>(20).fill("x".repeat(5_000));
    const at = [drawn, ...long].join("\n");
    mount("a.rs", fileOf(at));
    await afterPaint();
    mount("a.rs", fileOf(`${at}x`));
    await afterPaint();
    mount("a.ts", fileOf(`${at}x`));
    await afterPaint();
    const [whole, cut, hljs] = requests();
    expect(whole.text === at).toBe(true);
    expect(whole.cutLineStarts).toEqual([]);
    const kept = [drawn, ...long.map((l) => l.slice(0, 4_000))];
    expect(cut.text === kept.join("\n")).toBe(true);
    expect(cut.cutLineStarts).toEqual(long.map((_, i) => (i + 1) * 4_001));
    expect(hljs.text === `${at}x`).toBe(true);
  });

  it("count a highlight.js line too long to be drawn whole as an empty one", async () => {
    const long = `"${"x".repeat(5_000)}",\n`;
    const file = fileOf(`/* a\n*/ [\n${long.repeat(200)}/* b\nc */\n`);
    const { result } = mount("a.ts", file);
    await afterPass();
    // Only the whole-file pass knows that this line is in a comment.
    expect(result.current.runsFor(file.lines.length - 1)).toEqual([
      { text: "c */", className: "hljs-comment" },
    ]);
  });

  it("color the first 1,000 characters of a line on its own", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const pair = "\u{1f600}";
    const line = `/*${" word".repeat(199)}ab${pair}${" more".repeat(500)}`;
    expect(line.indexOf(pair)).toBe(999);
    const file = fileOf(`${line}\n${"let a = 1;\n".repeat(50_000)}`);
    const { result } = mount("a.ts", file);
    await afterPaint();
    expect(result.current.runsFor(0)).toEqual([
      { text: line.slice(0, 999), className: "hljs-comment" },
      { text: line.slice(999) },
    ]);
    expect(highlight.mock.calls[0][1].length).toBe(999);
  });
});

describe("a line too long to be drawn whole", () => {
  const LONG = "QUJD".repeat(1_500);
  const runsWith = async (path: string, lines: string[]) => {
    const file = fileOf(`${lines.join("\n")}\n`);
    const { result } = mount(path, file);
    await afterPass();
    return allRuns(result.current, file);
  };

  it.each([
    [
      "between others in JSON",
      "a.json",
      ["{", '  "a": 1,'],
      (s: string) => `  "image": "${s}",`,
      ['  "after": "b",', '  "n": 1,', '  "z": true', "}"],
    ],
    [
      "between others in Python",
      "a.py",
      ["a = 1"],
      (s: string) => `img = "${s}"`,
      ['b = "x"', "def f(): return 2", 'c = "y"'],
    ],
    [
      "at the start of a file",
      "a.js",
      [],
      (s: string) => `const img = "${s}";`,
      ['const b = "x";', "function f() { return 2; }"],
    ],
    [
      "at the end of a file",
      "a.js",
      ['const b = "x";', "function f() { return 2; }"],
      (s: string) => `const img = "${s}";`,
      [],
    ],
  ])(
    "is colored to where it is cut, and no other line with it, %s",
    async (...row) => {
      const [, path, before, line, after] = row;
      const cut = await runsWith(path, [...before, line(LONG), ...after]);
      const short = await runsWith(path, [...before, line("QUJD"), ...after]);
      const [own] = cut.splice(before.length, 1);
      short.splice(before.length, 1);
      expect(cut).toEqual(short);
      expect(cut.some(isPlain)).toBe(false);

      expect(own.at(-1)?.className).toBe("hljs-string");
    },
  );

  const styleOf = ({ text: _, ...style }: LineRun) => style;
  const WORDS = "word ".repeat(1_200);
  const code = "let d = 1;";

  describe.each(["a.js", "a.rs"])("in %s", (path) => {
    it.each([
      [
        "a comment around it",
        ["/* a"],
        (s: string) => s,
        ["b", `c */ ${code}`],
      ],
      [
        "a comment that ends on it",
        ["/* a"],
        (s: string) => `b */ // ${s}`,
        [code],
      ],
      [
        "a comment that starts on it",
        [code],
        (s: string) => `/* ${s}`,
        ["b", `c */ ${code}`],
      ],
      [
        "a comment's end and code on it",
        ["/* a"],
        (s: string) => `b */ let i = "${s}`,
        ['";', code],
      ],
    ])("reads %s as in a short line", async (_name, before, line, after) => {
      const cut = await runsWith(path, [...before, line(WORDS), ...after]);
      const short = await runsWith(path, [...before, line("word "), ...after]);
      const [own] = cut.splice(before.length, 1);
      const [shortOwn] = short.splice(before.length, 1);
      expect(cut).toEqual(short);
      expect(own.map(styleOf)).toEqual(shortOwn.map(styleOf));
    });
  });

  it.each([
    ["counts", "a.rs", 10_000, true],
    ["doesn't count", "a.rs", 10_001, false],
    ["counts", "a.js", 10_001, true],
  ])(
    "what it opens %s for the next lines, in %s with %i characters",
    async (_name, path, length, counts) => {
      const line = `/* ${"word ".repeat(length)}`.slice(0, length);
      const [own, next, last] = await runsWith(path, [
        line,
        code,
        `c */ ${code}`,
      ]);
      expect(own).toHaveLength(1);
      const comment = styleOf(own[0]);
      expect(JSON.stringify(comment)).toContain("comment");
      expect(next.length === 1 && styleOf(next[0])).toEqual(
        counts ? comment : false,
      );
      expect(joined(last)).toBe(`c */ ${code}`);
    },
  );

  it("can be 300,000 characters of minified code", async () => {
    const minified = "var a=function(b){return b+1};".repeat(10_000);
    const [own, next] = await runsWith("a.js", [minified, code]);
    const [{ text, cutLineStarts }] = requests();
    expect(text === `${minified}\n${code}`).toBe(true);
    expect(cutLineStarts).toEqual([]);
    // Up to the 4,000th character, in the middle of a word.
    expect(own.slice(-3)).toEqual([
      { text: "var", className: "hljs-keyword" },
      { text: " a=" },
      { text: "func", className: "hljs-keyword" },
    ]);
    expect(own.slice(0, 2)).toEqual([
      { text: "var", className: "hljs-keyword" },
      { text: " a=" },
    ]);
    expect(next).toEqual((await runsWith("a.js", [code]))[0]);
  });
});

describe("an answer that comes late", () => {
  const other = fileOf("fn x() {}\n");

  it.each([
    ["text", { path: "a.rs", file: other }],
    ["path", { path: "b.rs", file: RUST }],
    ["language", { path: "a.toml", file: RUST }],
  ])("is dropped after another %s", async (_name, next) => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    const [first] = requests();
    rerender(next);
    expect(ended()).toEqual([true]);
    await afterPaint();
    const [, second] = requests();
    await answer(first);
    expect(plainLines(result.current, next.file).every(Boolean)).toBe(true);
    await answer(second);
    expect(plainLines(result.current, next.file).some(Boolean)).toBe(false);
  });

  it("is dropped after an unmount", async () => {
    const { unmount } = mount("a.rs", RUST);
    await afterPaint();
    unmount();
    expect(ended()).toEqual([true]);
  });

  it("isn't asked for when the file goes before the paint", async () => {
    const { rerender, unmount } = mount("a.rs", RUST);
    rerender({ path: "a.rs", file: other });
    unmount();
    await afterPaint();
    expect(requests()).toEqual([]);
  });

  it("finds its own file among two open at once", async () => {
    const one = mount("a.rs", RUST);
    const two = mount("b.rs", other);
    await afterPaint();
    const [first, second] = requests();
    await answer(second);
    expect(plainLines(one.result.current, RUST)).toEqual([true, true, true]);
    expect(plainLines(two.result.current, other)).toEqual([false]);
    await answer(first);
    expect(plainLines(one.result.current, RUST)).toEqual([false, false, false]);
  });

  it("is asked for again when a hidden tab shows, unless it is there", async () => {
    const wrapper = clientWrapper();
    let colors: FileColors | undefined;
    function Probe() {
      colors = useFileColors({
        repoPath: "C:/repo",
        path: "a.rs",
        file: RUST,
      });
      return null;
    }
    const tab = (active: boolean) => (
      <TabPanel active={active}>
        <Probe />
      </TabPanel>
    );
    const { rerender } = render(tab(true), { wrapper });
    await afterPaint();
    rerender(tab(false));
    expect(ended()).toEqual([true]);
    rerender(tab(true));
    await afterPaint();
    expect(requests()).toHaveLength(2);
    await answer(requests()[1]);
    expect(colors && plainLines(colors, RUST)).toEqual([false, false, false]);

    rerender(tab(false));
    rerender(tab(true));
    await afterPaint();
    expect(requests()).toHaveLength(2);
    expect(colors && plainLines(colors, RUST)).toEqual([false, false, false]);
  });
});

describe("a file read again", () => {
  it("keeps the colors of the lines that didn't change", async () => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    await answer(requests()[0]);
    const before = allRuns(result.current, RUST);

    const inserted = fileOf(
      "fn a() {}\nfn new() {}\nfn also() {}\nfn b() {}\nfn c() {}\n",
    );
    rerender({ path: "a.rs", file: inserted });
    expect(plainLines(result.current, inserted)).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    expect(result.current.runsFor(0)).toEqual(before[0]);
    expect(result.current.runsFor(3)).toEqual(before[1]);
    expect(result.current.runsFor(4)).toEqual(before[2]);

    await afterPaint();
    await answer(requests()[1]);
    expect(plainLines(result.current, inserted).some(Boolean)).toBe(false);

    // Same length, so only the text can tell that the line is another.
    const changed = fileOf(inserted.text.replace("fn b()", "xx b()"));
    rerender({ path: "a.rs", file: changed });
    expect(plainLines(result.current, changed)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
  });

  it("asks nothing when its text is the same", async () => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    await answer(requests()[0]);
    rerender({ path: "a.rs", file: fileOf(RUST.text) });
    expect(plainLines(result.current, RUST)).toEqual([false, false, false]);
    await afterPaint();
    expect(requests()).toHaveLength(1);
  });

  it("stays colored when it is colored line by line", async () => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    await reply(requests()[0], null);
    expect(plainLines(result.current, RUST)).toEqual([false, false, false]);

    const changed = fileOf("fn other() {}\nfn more() {}\n");
    rerender({ path: "a.rs", file: changed });
    expect(plainLines(result.current, changed)).toEqual([false, false]);
    await afterPaint();
    expect(requests()).toHaveLength(2);
  });

  it("keeps nothing of another path", async () => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    await answer(requests()[0]);
    const other = fileOf("fn a() {}\nfn z() {}\n");
    rerender({ path: "b.rs", file: other });
    expect(plainLines(result.current, other)).toEqual([true, true]);
  });
});

describe("without the worker's answer, lines are colored alone", () => {
  const file = fileOf("fn a() {}\n/* b\nc */\n");
  const alone = (colors: FileColors) => {
    allRuns(colors, file);
    expect(colors.runsFor(0)[0]).toEqual({
      text: "fn",
      className: "hljs-keyword",
    });
    // On its own, the comment's second line is no comment.
    expect(colors.runsFor(2)[0].className).not.toBe("hljs-comment");
  };

  it("when it says null", async () => {
    const { result } = mount("a.rs", file);
    await afterPaint();
    await reply(requests()[0], null);
    alone(result.current);
  });

  it("when it refuses the grammar, and plain if highlight.js has none", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap: { bad: "broken-grammar" },
      customLanguages: [
        customLanguage({ id: "broken-grammar", tmGrammar: { patterns: 3 } }),
      ],
    });
    const { result } = mount("a.bad", file);
    await arrivals();
    await afterPaint();
    await answer(requests()[0]);
    expect(plainLines(result.current, file)).toEqual([true, true, true]);
  });

  it("when it crashes with the request open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = mount("a.rs", file);
    await afterPaint();
    expect(plainLines(result.current, file)).toEqual([true, true, true]);
    await act(async () => workers[0].onerror?.(new Error("gone")));
    alone(result.current);
    expect(ended()).toEqual([true]);
  });

  it.each([
    ["Shiki", "a.rs"],
    ["highlight.js", "a.ts"],
  ])("when %s never answers, after 30 seconds", async (_name, path) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = mount(path, file);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const pass = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
    await act(async () => {
      for (const frame of frames.values()) frame(0);
    });
    await pass(0);
    await pass(29_999);
    expect(ended()).toEqual([false]);
    expect(plainLines(result.current, file)).toEqual([true, true, true]);
    await pass(1);
    expect(ended()).toEqual([true]);
    const alone = allRuns(result.current, file);
    expect(isPlain(alone[1])).toBe(false);
    // On its own, the comment's second line is no comment.
    expect(alone[2][0].className).not.toBe("hljs-comment");
    // What comes after that changes nothing.
    await answer(requests()[0]);
    expect(allRuns(result.current, file)).toEqual(alone);
  });

  it("when there is no Worker at all", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("Worker", undefined);
    const { result } = mount("a.rs", file);
    await afterPaint();
    alone(result.current);
  });

  it("when highlight.js throws on the whole file", async () => {
    vi.spyOn(engine, "highlight").mockImplementationOnce(() => {
      throw new Error("no");
    });
    const ts = fileOf("let a;\n");
    const { result } = mount("a.ts", ts);
    await afterPass();
    expect(plainLines(result.current, ts)).toEqual([false]);
  });

  it("and a throw on one line leaves that one plain", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const { result } = mount("a.rs", file);
    await afterPaint();
    await reply(requests()[0], null);
    highlight.mockImplementationOnce(() => {
      throw new Error("no");
    });
    expect(result.current.runsFor(0)).toEqual([{ text: "fn a() {}" }]);
    expect(isPlain(result.current.runsFor(1))).toBe(false);
  });
});

describe("the colors are those of a diff", () => {
  it.each([
    [
      "a.ts",
      'import { a } from "./a";\n\n/** Doc\n * more */\nexport class B extends C {\n  run(x: number) {\n    return `${x} is ${a(x)}`;\n  }\n}\n',
    ],
    [
      "a.rs",
      "use std::fmt;\n\n/* one\n two */\npub fn run<'a>(x: &'a str) -> u32 {\n    println!(\"{}\", 'c');\n    7\n}\n",
    ],
    [
      "a.php",
      '<?php\nclass Foo extends Bar {\n  public function run($a) {\n    return "x $a" . 1; // done\n  }\n}\n',
    ],
  ])("in %s", async (path, text) => {
    await ensureBuiltinShikiLang("rust");
    const file = fileOf(text);
    const patch = `@@ -0,0 +1,${file.lines.length} @@\n${file.lines.map((l) => `+${l}\n`).join("")}`;
    const diff = createDiffFile(path, patch, undefined, { old: "", new: text });

    const { result } = mount(path, file);
    await afterPaint();
    for (const req of requests()) await answer(req);

    const perCharacter = (parts: { text: string; style: string }[]) =>
      parts.flatMap((p) => [...p.text].map((c) => `${c} ${p.style}`));
    const seen = new Set<string>();
    for (const [i, line] of file.lines.entries()) {
      if (line === "") continue;
      const nodes = diff?.getNewSyntaxLine(i + 1)?.nodeList ?? [];
      const inDiff = perCharacter(
        nodes.map(({ node, wrapper }) => ({
          text: node.value.replace("\n", ""),
          style:
            wrapper?.properties?.style?.replace(/^color:([^;]*).*$/, "$1") ??
            wrapper?.properties?.className?.join(" ") ??
            "",
        })),
      );
      const inViewer = perCharacter(
        result.current.runsFor(i).map((r) => ({
          text: r.text,
          style: r.color ?? r.className ?? "",
        })),
      );
      for (const [at, character] of inViewer.entries()) {
        const drawn = inDiff[at];
        // A class's title carries one class more here, for the same color.
        if (character === `${drawn} class_`) seen.add("a class title");
        else expect(`${i}:${at} ${character}`).toBe(`${i}:${at} ${drawn}`);
        if (!character.endsWith(" ")) seen.add("a color");
      }
      expect(inViewer.length).toBe(inDiff.length);
    }
    expect([...seen].sort()).toEqual(
      path === "a.php" ? ["a class title", "a color"] : ["a color"],
    );
  });
});
