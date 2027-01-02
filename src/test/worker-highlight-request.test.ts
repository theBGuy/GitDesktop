import { act, renderHook } from "@testing-library/react";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { type CutLine, shortenLongLines } from "@/features/diff/cap-diff";
import {
  djb2,
  type FileTokens,
  type HighlightWorkRequest,
  type WorkerAsts,
} from "@/features/diff/highlight-worker-shared";
import { useWorkerHighlight } from "@/features/diff/use-worker-highlight";

// The hook's module keeps ONE worker for the process, so every test reads the
// requests this stand-in collected.
const posted: HighlightWorkRequest[] = [];
class WorkerHandlers {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
}
let worker: FakeWorker;
class FakeWorker extends WorkerHandlers {
  constructor() {
    super();
    worker = this;
  }
  postMessage(req: HighlightWorkRequest) {
    posted.push(req);
  }
}
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.stubGlobal("Worker", FakeWorker);
  posted.length = 0;
});

type Content = { old: string | null; new: string | null } | null;
const args = (
  text: string,
  content: Content = null,
  cutLines: readonly CutLine[] = [],
) => ({
  enabled: true,
  filePath: "a.tsx",
  text,
  cutLines,
  lang: "tsx",
  content,
  tmGrammar: null,
});

const mount = (text: string, content: Content = null) =>
  renderHook((props: ReturnType<typeof args>) => useWorkerHighlight(props), {
    initialProps: args(text, content),
  });

/** An answer that differs from another by its side's text. */
const astsOf = (raw: string): WorkerAsts => ({
  sides: [{ raw, ast: { type: "root", children: [] } }],
});

/** Answers the nth request with a side text of its own. */
const answer = (n: number): WorkerAsts => {
  const result = astsOf(`answer ${posted[n].id}`);
  act(() =>
    worker.onmessage?.({
      data: { id: posted[n].id, result },
    } as MessageEvent),
  );
  return result;
};

const line = (name: string) => `export const ${name} = 1;\n`;
const patch = (name: string) =>
  `--- /dev/null\n+++ b/a.tsx\n@@ -0,0 +1,1 @@\n+${line(name)}`;

describe("the highlight worker's request", () => {
  it("carries the patch with each blank context row's space restored", () => {
    // A CRLF patch whose blank context row lost its space arrives as "\r" alone,
    // which the worker's diff parser refuses.
    const text = "@@ -1,3 +1,3 @@\r\n a\r\n\r\n-b\r\n+c\r\n";
    const { rerender } = mount(text);
    expect(posted.map((r) => r.hunkText)).toEqual([
      "@@ -1,3 +1,3 @@\r\n a\r\n \r\n-b\r\n+c\r\n",
    ]);
    // The same text on a later render posts nothing more.
    rerender(args(text));
    expect(posted).toHaveLength(1);
  });

  it("sends a patch with nothing to restore as it came", () => {
    const text = "@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
    mount(text);
    expect(posted).toHaveLength(1);
    expect(posted[0].hunkText).toBe(text);
  });

  it("holds these fields and no others", () => {
    renderHook(() => useWorkerHighlight(args("@@ -1 +1 @@\n-x\n+y\n")));
    expect(Object.keys(posted[0])).toEqual([
      "id",
      "filePath",
      "lang",
      "hunkText",
      "cutLines",
      "content",
      "tmGrammar",
    ]);
  });
});

describe("the highlight worker's request with cut lines", () => {
  const cut = (rest: string) =>
    shortenLongLines(`@@ -0,0 +1 @@\n+/* ${"a b ".repeat(1200)}${rest}`, 4000);

  it("carries them, and asks again when only what was cut changes", () => {
    const first = cut("*/");
    const second = cut("x");
    expect(second.text).toBe(first.text);
    const { result, rerender } = mount(first.text);
    rerender(args(first.text, null, first.cutLines));
    const own = answer(1);
    expect(result.current).toBe(own);
    // An equal list in another array asks for nothing.
    rerender(args(first.text, null, cut("*/").cutLines));
    expect(result.current).toBe(own);
    rerender(args(second.text, null, second.cutLines));
    expect(result.current).toBeNull();
    expect(posted.map((r) => r.cutLines)).toEqual([
      [],
      first.cutLines,
      second.cutLines,
    ]);
  });

  it("leaves them out where they would pass the longest text it takes", () => {
    const text = "x".repeat(1_499_990);
    // Two cut lines, the first drawn from near its change, around one that is as
    // long as they are drawn.
    const lines = (length: number) =>
      [
        [2, 1],
        [0, 0],
        [0, length - 3],
      ].map(([head, rest]) => ({
        marker: "+",
        head: "h".repeat(head),
        kept: "k",
        rest: "r".repeat(rest),
      }));
    const { rerender } = mount("");
    posted.length = 0;
    rerender(args(text, null, lines(11)));
    rerender(args(text, null, lines(10)));
    expect(posted.map((r) => r.cutLines)).toEqual([[], lines(10)]);
  });
});

describe("the highlight worker's answer", () => {
  it("counts for its own patch, not for another with the same hash", () => {
    expect(patch("aB")).toHaveLength(patch("ba").length);
    expect(djb2(patch("aB"))).toBe(djb2(patch("ba")));
    const { result, rerender } = mount(patch("aB"));
    const first = answer(0);
    expect(result.current).toEqual(first);
    rerender(args(patch("ba")));
    expect(result.current).toBeNull();
    expect(posted.map((r) => r.hunkText)).toEqual([patch("aB"), patch("ba")]);
    const second = answer(1);
    expect(result.current).toEqual(second);
  });

  it.each([
    ["old", { old: line("aB"), new: "x" }, { old: line("ba"), new: "x" }],
    ["new", { old: "x", new: line("aB") }, { old: "x", new: line("ba") }],
  ])(
    "counts for its own %s file, not for another with the same hash",
    (_side, before, after) => {
      expect(djb2(line("aB"))).toBe(djb2(line("ba")));
      const { result, rerender } = mount(patch("a"), before);
      const first = answer(0);
      expect(result.current).toEqual(first);
      rerender(args(patch("a"), after));
      expect(result.current).toBeNull();
      expect(posted.map((r) => r.content)).toEqual([before, after]);
    },
  );

  it("stays for an equal text in another string and asks for nothing", () => {
    const { result, rerender } = mount(patch("a"));
    const first = answer(0);
    rerender(args(patch("a").split("").join("")));
    expect(result.current).toEqual(first);
    expect(posted).toHaveLength(1);
  });

  it("is dropped when it comes after the patch has changed", () => {
    const { result, rerender } = mount(patch("a"));
    rerender(args(patch("b")));
    const second = answer(1);
    expect(result.current).toEqual(second);
    answer(0);
    expect(result.current).toEqual(second);
  });
});

describe("a whole-file request beside a diff's", () => {
  const patch = "@@ -1 +1 @@\n-x\n+y\n";
  const asts = astsOf("the diff's answer");
  const file = {
    engine: "shiki" as const,
    lang: "rust",
    customLanguages: [],
    text: "fn a() {}",
    cutLineStarts: [0],
  };
  const tokens: FileTokens = {
    lineStarts: new Uint32Array([0, 0]),
    ends: new Uint16Array(),
    styles: new Uint16Array(),
    palette: [],
  };

  const made: OwnWorker[] = [];
  class OwnWorker extends WorkerHandlers {
    sent: { id?: number }[] = [];
    ended = false;
    constructor() {
      super();
      made.push(this);
    }
    postMessage(message: { id?: number }) {
      this.sent.push(message);
    }
    terminate() {
      this.ended = true;
    }
    reply(data: object) {
      act(() => this.onmessage?.({ data } as MessageEvent));
    }
    crash() {
      act(() => this.onerror?.(new Error("gone")));
    }
  }

  /** Modules of their own, as a crash ends the diffs' worker for the whole
   *  module. A diff and then a file are asked for. */
  async function both() {
    made.length = 0;
    vi.stubGlobal("Worker", OwnWorker);
    vi.resetModules();
    const { useWorkerHighlight, requestFileTokens } = await import(
      "@/features/diff/use-worker-highlight"
    );
    const settle = vi.fn();
    const diff = renderHook(() => useWorkerHighlight(args(patch)));
    const ask = (to = settle) => requestFileTokens(file, to);
    const cancel = ask();
    const [forDiffs, forFile] = made;
    const answerDiff = () =>
      forDiffs.reply({ id: forDiffs.sent[0].id, result: asts });
    return { diff, settle, ask, cancel, forDiffs, forFile, answerDiff };
  }

  it("has a worker of its own, which ends with its answer", async () => {
    const { diff, settle, forDiffs, forFile, answerDiff } = await both();
    expect(made).toHaveLength(2);
    expect(forDiffs.sent).toHaveLength(1);
    expect(forFile.sent).toEqual([{ kind: "file", ...file }]);

    // The diff's is answered while the file is still being colored.
    answerDiff();
    expect(diff.result.current).toEqual(asts);
    expect(forFile.ended).toBe(false);
    expect(settle).not.toHaveBeenCalled();

    forFile.reply({ result: tokens });
    forFile.reply({ result: tokens });
    expect(settle.mock.calls).toEqual([[tokens]]);
    expect([forDiffs.ended, forFile.ended]).toEqual([false, true]);
  });

  it("ends its worker when it is cancelled, and settles nothing", async () => {
    const { diff, settle, cancel, forDiffs, forFile, answerDiff } =
      await both();
    cancel();
    expect([forDiffs.ended, forFile.ended]).toEqual([false, true]);
    cancel();
    forFile.reply({ result: tokens });
    forFile.crash();
    expect(settle).not.toHaveBeenCalled();
    answerDiff();
    expect(diff.result.current).toEqual(asts);
  });

  it("settles with null in a crash, which is its own alone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { diff, settle, ask, forFile, answerDiff } = await both();
    forFile.crash();
    expect(settle.mock.calls).toEqual([[null]]);
    expect(forFile.ended).toBe(true);
    answerDiff();
    expect(diff.result.current).toEqual(asts);

    const later = vi.fn();
    ask(later);
    made[2].reply({ result: tokens });
    expect(later.mock.calls).toEqual([[tokens]]);
  });

  it("goes on when the diffs' worker crashes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { settle, ask, forDiffs, forFile } = await both();
    forDiffs.crash();
    expect(settle).not.toHaveBeenCalled();
    forFile.reply({ result: tokens });
    ask();
    made[2].reply({ result: tokens });
    expect(settle.mock.calls).toEqual([[tokens], [tokens]]);
  });

  it("settles with null at once where no worker can be made", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ask } = await both();
    vi.stubGlobal("Worker", undefined);
    const later = vi.fn();
    const cancel = ask(later);
    expect(later.mock.calls).toEqual([[null]]);
    cancel();
  });

  it("settles with null once when the request can't be sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { ask } = await both();
    const waiting = vi.getTimerCount();
    const refusal = new Error("not cloneable");
    const post = vi.spyOn(OwnWorker.prototype, "postMessage");
    onTestFinished(() => post.mockRestore());
    post.mockImplementation(() => {
      throw refusal;
    });
    const later = vi.fn();
    const cancel = ask(later);
    expect(later.mock.calls).toEqual([[null]]);
    expect(made[2].ended).toBe(true);
    expect(vi.getTimerCount()).toBe(waiting);
    expect(warn.mock.calls.at(-1)?.[1]).toBe(refusal);
    cancel();
    made[2].crash();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("leaves no timer behind once it is answered or cancelled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { ask, cancel, forFile } = await both();
    const waiting = vi.getTimerCount();
    forFile.reply({ result: tokens });
    expect(vi.getTimerCount()).toBe(waiting - 1);
    cancel();
    const again = ask();
    expect(vi.getTimerCount()).toBe(waiting);
    again();
    expect(vi.getTimerCount()).toBe(waiting - 1);
  });
});
