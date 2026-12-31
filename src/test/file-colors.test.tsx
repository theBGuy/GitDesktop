import { highlighter } from "@git-diff-view/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiffFile } from "@/features/diff/DiffSurface";
import { HIGHLIGHT_MAX_CHARS_HLJS } from "@/features/diff/highlight-budget";
import { fileTokens } from "@/features/diff/highlight-worker";
import type { FileWorkRequest } from "@/features/diff/highlight-worker-shared";
import { ensureBuiltinShikiLang } from "@/features/diff/shiki-highlighter";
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

type Message = FileWorkRequest | { kind: "cancelFile"; id: number };

/** Every message to the worker, which a test answers itself, in any order. */
const sent: Message[] = [];
/** Every worker made: a case with modules of its own makes one more. */
const workers: FakeWorker[] = [];
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  constructor() {
    workers.push(this);
  }
  postMessage(message: Message) {
    sent.push(message);
  }
}

const requests = () => sent.filter((m) => m.kind === "file");
const cancelled = () =>
  sent.filter((m) => m.kind === "cancelFile").map((m) => m.id);

/** Answers with the worker's own code. */
async function answer(req: FileWorkRequest) {
  const result = await fileTokens(req, () => true);
  await reply(req.id, result);
}
async function reply(id: number, result: unknown) {
  const e = { data: { kind: "file", id, result } } as MessageEvent;
  await act(async () => {
    for (const worker of workers) worker.onmessage?.(e);
  });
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

/** Lets the settings and the shared syntax file arrive. */
const arrivals = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 20));
  });

beforeEach(() => {
  sent.length = 0;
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

const clientWrapper = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
};

interface Props {
  path: string;
  file: FileText;
}

function mount(path: string, file: FileText, hook = useFileColors) {
  return renderHook((props: Props) => hook({ repoPath: "C:/repo", ...props }), {
    initialProps: { path, file },
    wrapper: clientWrapper(),
  });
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
  it("is plain, and highlight.js runs only after the paint", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const file = fileOf("const a = 1;\n/* b\nc */\n");
    const { result } = mount("a.ts", file);
    const first = result.current;
    expect(plainLines(first, file)).toEqual([true, true, true]);
    expect(highlight).not.toHaveBeenCalled();
    await afterPaint();
    expect(highlight).toHaveBeenCalledTimes(1);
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
    expect(sent).toEqual([]);
    await afterPaint();
    expect(requests()).toMatchObject([
      { lang: "rust", text: RUST.lines.join("\n"), tmGrammar: null },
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
    await afterPaint();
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
    await afterPaint();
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
    await afterPaint();
    const colors = result.current;
    rerender({ path: "a.ts", file: { ...file } });
    await arrivals();
    expect(result.current).toBe(colors);
  });

  it("are empty for an empty line and an index outside the file", async () => {
    const { result } = mount("a.ts", fileOf("const a = 1;\n\nb"));
    await afterPaint();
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
      expect(sent).toEqual([]);
    },
  );

  it.each([
    ["no language", "LICENSE", {}],
    ["a language nobody knows", "a.zzz", { zzz: "no-such-language" }],
    ["plain text", "a.zzz", { zzz: "plaintext" }],
  ])("for %s stays plain", async (_name, path, syntaxMap) => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      syntaxMap,
    });
    const file = fileOf("const a = 1;");
    const { result } = mount(path, file);
    await arrivals();
    await afterPaint();
    expect(plainLines(result.current, file)).toEqual([true]);
    expect(sent).toEqual([]);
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
    expect(sent).toEqual([]);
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
    await afterPaint();
    expect(sent).toEqual([]);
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
    expect(requests()).toMatchObject([{ lang: "runes", tmGrammar }]);
    await answer(requests()[0]);
    const runs = result.current.runsFor(0);
    expect(joined(runs)).toBe("some magic here");
    expect(runs.find((r) => r.text === "magic")?.color).toMatch(/^var\(--gd/);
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
    expect(cancelled()).toEqual([early.id]);
    await afterPaint();
    expect(requests().map((r) => r.lang)).toEqual(["rust", "toml"]);
    await answer(early);
    expect(plainLines(result.current, RUST)).toEqual([true, true, true]);
  });
});

describe("the ceilings", () => {
  const LINE = "let a = 1; ";
  /** `count` lines of 99 characters: 100 each with the line break. */
  const sized = (count: number, extra = "") =>
    fileOf(
      Array.from({ length: count }, () => LINE.repeat(9)).join("\n") + extra,
    );

  it("color a highlight.js file whole at its budget, line by line past it", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const at = sized(HIGHLIGHT_MAX_CHARS_HLJS / 100);
    const over = sized(HIGHLIGHT_MAX_CHARS_HLJS / 100, "x");
    mount("a.ts", at);
    await afterPaint();
    expect(highlight.mock.calls.map(([, text]) => text)).toEqual([at.text]);

    highlight.mockClear();
    const { result } = mount("b.ts", over);
    await afterPaint();
    expect(highlight).not.toHaveBeenCalled();
    expect(isPlain(result.current.runsFor(5))).toBe(false);
    expect(highlight.mock.calls.map(([, text]) => text)).toEqual([
      over.lines[5],
    ]);
  });

  it("send a Shiki file at its ceiling, and color line by line past it", async () => {
    mount("a.rs", sized(FILE_WORKER_MAX_CHARS / 100));
    await afterPaint();
    expect(requests()).toHaveLength(1);

    const { result } = mount("b.rs", sized(FILE_WORKER_MAX_CHARS / 100, "x"));
    await afterPaint();
    expect(requests()).toHaveLength(1);
    expect(result.current.runsFor(5)[0]).toEqual({
      text: "let",
      className: "hljs-keyword",
    });
  });

  it("send only what is drawn of a long line", async () => {
    const pair = "\u{1f600}";
    const line = `// ${"word ".repeat(799)}w${pair} the rest`;
    expect(line.indexOf(pair)).toBe(3_999);
    const other = "x".repeat(4_001);
    mount("a.rs", fileOf(`${line}\nfn a() {}\n${other}\n`));
    await afterPaint();
    const { text, cutLineStarts } = requests()[0];
    expect(text).toBe(
      `${line.slice(0, 3_999)}\nfn a() {}\n${other.slice(0, 4_000)}`,
    );
    // The worker finds the cut lines by these: 3,999 and 9 characters, each
    // with its line break, come before the second.
    expect(cutLineStarts).toEqual([0, 4_010]);
  });

  it("count a highlight.js line too long to be drawn whole as an empty one", async () => {
    const long = `"${"x".repeat(5_000)}",\n`;
    const file = fileOf(`/* a\n*/ [\n${long.repeat(200)}/* b\nc */\n`);
    const { result } = mount("a.ts", file);
    await afterPaint();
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
    await afterPaint();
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
  ])("colors its start and no other line, %s", async (...row) => {
    const [, path, before, line, after] = row;
    const cut = await runsWith(path, [...before, line(LONG), ...after]);
    const short = await runsWith(path, [...before, line("QUJD"), ...after]);
    const [own] = cut.splice(before.length, 1);
    short.splice(before.length, 1);
    expect(cut).toEqual(short);
    expect(cut.some(isPlain)).toBe(false);

    const drawn = displayLine(line(LONG)).text;
    expect(isPlain(own)).toBe(false);
    expect(own.at(-1)).toEqual({ text: drawn.slice(1_000) });
  });

  it("leaves a comment around it open", async () => {
    const runs = await runsWith("a.js", ["/* a", LONG, "b", "c */ let d;"]);
    expect(runs[2]).toEqual([{ text: "b", className: "hljs-comment" }]);
    expect(runs[3][0]).toEqual({ text: "c */", className: "hljs-comment" });
    expect(runs[3]).toContainEqual({ text: "let", className: "hljs-keyword" });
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
    expect(cancelled()).toEqual([first.id]);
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
    const [first] = requests();
    unmount();
    expect(cancelled()).toEqual([first.id]);
  });

  it("isn't asked for when the file goes before the paint", async () => {
    const { rerender, unmount } = mount("a.rs", RUST);
    rerender({ path: "a.rs", file: other });
    unmount();
    await afterPaint();
    expect(sent).toEqual([]);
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
    expect(cancelled()).toEqual([requests()[0].id]);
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
    expect(sent).toHaveLength(1);
  });

  it("stays colored when it is colored line by line", async () => {
    const { result, rerender } = mount("a.rs", RUST);
    await afterPaint();
    await reply(requests()[0].id, null);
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

  /** The hook with a worker of its own, which one crash ends for good. */
  async function freshHook() {
    vi.resetModules();
    return (await import("@/features/files/use-file-colors")).useFileColors;
  }

  it("when it says null", async () => {
    const { result } = mount("a.rs", file);
    await afterPaint();
    await reply(requests()[0].id, null);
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
    const { result } = mount("a.rs", file, await freshHook());
    await afterPaint();
    expect(plainLines(result.current, file)).toEqual([true, true, true]);
    await act(async () => workers.at(-1)?.onerror?.(new Error("gone")));
    alone(result.current);
  });

  it("when there is no Worker at all", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("Worker", undefined);
    const { result } = mount("a.rs", file, await freshHook());
    await afterPaint();
    alone(result.current);
  });

  it("when highlight.js throws on the whole file", async () => {
    vi.spyOn(engine, "highlight").mockImplementationOnce(() => {
      throw new Error("no");
    });
    const ts = fileOf("let a;\n");
    const { result } = mount("a.ts", ts);
    await afterPaint();
    expect(plainLines(result.current, ts)).toEqual([false]);
  });

  it("and a throw on one line leaves that one plain", async () => {
    const highlight = vi.spyOn(engine, "highlight");
    const { result } = mount("a.rs", file);
    await afterPaint();
    await reply(requests()[0].id, null);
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
